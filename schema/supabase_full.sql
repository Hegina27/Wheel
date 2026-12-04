-- Wheels of Wins: Complete Supabase Schema (No DATABASE_URL required)
-- Paste and Run this entire script in your Supabase Project SQL Editor (vqbeomcxzjhpclekaahh)

CREATE TABLE IF NOT EXISTS public.players (
    id SERIAL PRIMARY KEY,
    player_code TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL CHECK (char_length(trim(name)) BETWEEN 1 AND 40),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.game_sessions (
    id SERIAL PRIMARY KEY,
    session_code TEXT NOT NULL UNIQUE,
    player_id INTEGER NOT NULL REFERENCES public.players(id) ON DELETE CASCADE,
    device_id TEXT NOT NULL DEFAULT 'esp32-devkit-1',
    status TEXT NOT NULL DEFAULT 'ready' CHECK (status IN ('ready', 'active', 'completed')),
    duration_seconds INTEGER NOT NULL DEFAULT 60,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    started_at TIMESTAMPTZ,
    ends_at TIMESTAMPTZ,
    completed_at TIMESTAMPTZ,
    total_score INTEGER NOT NULL DEFAULT 0,
    total_hits INTEGER NOT NULL DEFAULT 0,
    total_misses INTEGER NOT NULL DEFAULT 0,
    accuracy NUMERIC
);

CREATE INDEX IF NOT EXISTS idx_sessions_player ON public.game_sessions (player_id);
CREATE INDEX IF NOT EXISTS idx_sessions_status_end ON public.game_sessions (status, ends_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_one_active_per_device
    ON public.game_sessions (device_id)
    WHERE (status = 'active'::text);

CREATE TABLE IF NOT EXISTS public.hits (
    id BIGSERIAL PRIMARY KEY,
    session_id INTEGER NOT NULL REFERENCES public.game_sessions(id) ON DELETE CASCADE,
    event_id TEXT NOT NULL,
    event_type TEXT NOT NULL DEFAULT 'hit' CHECK (event_type IN ('hit', 'miss')),
    target_id SMALLINT,
    points INTEGER NOT NULL DEFAULT 0,
    sensor_peak SMALLINT,
    device_ms BIGINT,
    offset_ms INTEGER NOT NULL DEFAULT 0,
    received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (session_id, event_id)
);

CREATE INDEX IF NOT EXISTS idx_hits_session_time ON public.hits (session_id, offset_ms);

CREATE TABLE IF NOT EXISTS public.esp32_device (
    id TEXT PRIMARY KEY,
    fsr_values JSONB NOT NULL DEFAULT '[0,0,0,0,0]'::jsonb,
    active_zone INTEGER NOT NULL DEFAULT 0,
    hit_seq BIGINT NOT NULL DEFAULT 0,
    hit_queue JSONB NOT NULL DEFAULT '[]'::jsonb,
    esp32_uptime_ms BIGINT NOT NULL DEFAULT 0,
    motor_running BOOLEAN NOT NULL DEFAULT false,
    motor_pwm INTEGER NOT NULL DEFAULT 150,
    motor_reverse BOOLEAN NOT NULL DEFAULT false,
    buzzer_trigger BOOLEAN NOT NULL DEFAULT false,
    oled_message TEXT NOT NULL DEFAULT 'READY',
    session_code TEXT,
    session_ends_at TIMESTAMPTZ,
    last_seen_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.esp32_device ADD COLUMN IF NOT EXISTS hit_seq BIGINT NOT NULL DEFAULT 0;
ALTER TABLE public.esp32_device ADD COLUMN IF NOT EXISTS hit_queue JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE public.esp32_device ADD COLUMN IF NOT EXISTS esp32_uptime_ms BIGINT NOT NULL DEFAULT 0;
ALTER TABLE public.esp32_device ADD COLUMN IF NOT EXISTS motor_reverse BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE public.esp32_device ADD COLUMN IF NOT EXISTS session_code TEXT;
ALTER TABLE public.esp32_device ADD COLUMN IF NOT EXISTS session_ends_at TIMESTAMPTZ;
ALTER TABLE public.esp32_device ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ;
ALTER TABLE public.esp32_device ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

INSERT INTO public.esp32_device (id)
VALUES ('esp32-devkit-1'), ('esp32-devkit-2'), ('board-1')
ON CONFLICT (id) DO NOTHING;

-- Permissions & Row Level Security for Supabase REST HTTP access
GRANT USAGE ON SCHEMA public TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.players, public.game_sessions, public.hits, public.esp32_device TO anon, authenticated;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO anon, authenticated;

ALTER TABLE public.players ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.game_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.esp32_device ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "players_rest_all" ON public.players;
CREATE POLICY "players_rest_all" ON public.players FOR ALL TO anon, authenticated USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "sessions_rest_all" ON public.game_sessions;
CREATE POLICY "sessions_rest_all" ON public.game_sessions FOR ALL TO anon, authenticated USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "hits_rest_all" ON public.hits;
CREATE POLICY "hits_rest_all" ON public.hits FOR ALL TO anon, authenticated USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "esp32_device_anon_select" ON public.esp32_device;
CREATE POLICY "esp32_device_anon_select" ON public.esp32_device FOR SELECT TO anon, authenticated USING (true);

DROP POLICY IF EXISTS "esp32_device_anon_update" ON public.esp32_device;
CREATE POLICY "esp32_device_anon_update" ON public.esp32_device FOR UPDATE TO anon, authenticated USING (true) WITH CHECK (true);

-- Atomic Trigger: bridges ESP32 FSR hits directly to game_sessions, hits, and +10% motor PWM speed
CREATE OR REPLACE FUNCTION public.trg_esp32_device_sync()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_session RECORD;
    v_points INTEGER;
    v_peak INTEGER;
    v_event_id TEXT;
    v_inserted BIGINT;
    v_new_hits INTEGER;
    v_new_score INTEGER;
    v_new_pwm INTEGER;
    v_is_device_heartbeat BOOLEAN;
    v_is_hit_edge BOOLEAN;
BEGIN
    NEW.updated_at := clock_timestamp();

    v_is_device_heartbeat := (
        NEW.esp32_uptime_ms IS DISTINCT FROM OLD.esp32_uptime_ms
        OR NEW.hit_seq IS DISTINCT FROM OLD.hit_seq
        OR (NEW.active_zone BETWEEN 1 AND 5 AND OLD.active_zone IS DISTINCT FROM NEW.active_zone)
    );

    IF v_is_device_heartbeat THEN
        NEW.last_seen_at := clock_timestamp();
    END IF;

    IF NEW.session_ends_at IS NOT NULL AND NEW.session_ends_at <= now() THEN
        NEW.motor_running := false;
        NEW.motor_pwm := 0;
        NEW.session_code := NULL;
        NEW.session_ends_at := NULL;
        IF NEW.oled_message LIKE 'GO!%' OR NEW.oled_message LIKE 'PTS:%' THEN
            NEW.oled_message := 'TIME UP!';
        END IF;
    END IF;

    v_is_hit_edge := (
        NEW.active_zone BETWEEN 1 AND 5
        AND (
            NEW.hit_seq IS DISTINCT FROM OLD.hit_seq
            OR OLD.active_zone IS DISTINCT FROM NEW.active_zone
        )
    );

    IF v_is_hit_edge THEN
        BEGIN
            v_peak := (NEW.fsr_values ->> (NEW.active_zone - 1))::integer;
        EXCEPTION WHEN OTHERS THEN
            v_peak := 400;
        END;
        v_peak := LEAST(4095, GREATEST(0, COALESCE(v_peak, 400)));

        IF to_regclass('public.game_sessions') IS NOT NULL THEN
            SELECT id, session_code, started_at, ends_at, total_score, total_hits
            INTO v_session
            FROM public.game_sessions
            WHERE device_id = NEW.id
              AND status = 'active'
              AND ends_at > now()
            ORDER BY started_at DESC
            LIMIT 1
            FOR UPDATE;

            IF FOUND THEN
                v_points := CASE NEW.active_zone
                    WHEN 1 THEN 10
                    WHEN 2 THEN 20
                    WHEN 3 THEN 30
                    WHEN 4 THEN 40
                    WHEN 5 THEN 50
                    ELSE 0
                END;

                v_event_id := 'sb_' || COALESCE(NEW.hit_seq, 0)::text || '_' ||
                              floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint::text ||
                              '_' || NEW.active_zone::text;

                INSERT INTO public.hits (
                    session_id, event_id, event_type, target_id, points,
                    sensor_peak, device_ms, offset_ms, received_at
                )
                VALUES (
                    v_session.id,
                    v_event_id,
                    'hit',
                    NEW.active_zone,
                    v_points,
                    v_peak,
                    NULL,
                    GREATEST(0, floor(extract(epoch FROM (now() - v_session.started_at)) * 1000)::integer),
                    now()
                )
                ON CONFLICT (session_id, event_id) DO NOTHING
                RETURNING id INTO v_inserted;

                IF v_inserted IS NOT NULL THEN
                    v_new_hits := COALESCE(v_session.total_hits, 0) + 1;
                    v_new_score := COALESCE(v_session.total_score, 0) + v_points;

                    UPDATE public.game_sessions
                    SET total_score = v_new_score,
                        total_hits = v_new_hits
                    WHERE id = v_session.id;

                    v_new_pwm := LEAST(255, 150 + (v_new_hits * 15));

                    -- Mirror game motor/OLED state to Board 2 (esp32-devkit-2) while updating current row cleanly
                    IF NEW.id = 'esp32-devkit-1' THEN
                        UPDATE public.esp32_device
                        SET motor_running = true,
                            motor_pwm = v_new_pwm,
                            buzzer_trigger = true,
                            session_code = v_session.session_code,
                            session_ends_at = v_session.ends_at,
                            oled_message = 'PTS:' || v_new_score::text || ' +' || (v_new_hits * 10)::text || '%'
                        WHERE id = 'esp32-devkit-2';
                    ELSE
                        NEW.motor_running := true;
                        NEW.motor_pwm := v_new_pwm;
                        NEW.buzzer_trigger := true;
                        NEW.session_code := v_session.session_code;
                        NEW.session_ends_at := v_session.ends_at;
                        NEW.oled_message := 'PTS:' || v_new_score::text || ' +' || (v_new_hits * 10)::text || '%';
                    END IF;
                END IF;
            END IF;
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_esp32_device_sync ON public.esp32_device;
CREATE TRIGGER trg_esp32_device_sync
    BEFORE UPDATE ON public.esp32_device
    FOR EACH ROW
    EXECUTE FUNCTION public.trg_esp32_device_sync();

NOTIFY pgrst, 'reload schema';
