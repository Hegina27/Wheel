'use strict';

const crypto = require('crypto');
const { tx, query, hasPostgres } = require('./db');
const supabase = require('./supabase');
const config = require('./config');
const bus = require('./events');

const {
    HttpError,
    pointsForTarget,
    calcAccuracy,
    calcSpeedMultiplier,
    validateHitEvent,
    checkSessionAcceptsHit,
    nextTotals,
    summarize
} = require('./rules');

const UNIQUE_VIOLATION = '23505';
const ESP32_ONLINE_WINDOW_MS = 6000;
const FSR_DEFAULT_HIT_THRESHOLD = 400;
const timers = new Map();

const makeCode = (prefix, bytes) =>
    prefix + crypto.randomBytes(bytes).toString('hex').toUpperCase();

const msOf = (d) => (d ? new Date(d).getTime() : 0);
const iso = (d) => (d ? new Date(d).toISOString() : null);

/** Uses Supabase PostgREST HTTPS when DATABASE_URL is omitted and SUPABASE_URL/KEY are set. */
const useRest = () => !hasPostgres() && supabase.isConfigured();

function handleStorageError(err) {
    if (supabase.isMissingTableError(err)) {
        throw new HttpError(
            503,
            'setup_required',
            'Supabase tables not initialized. Run schema/supabase_full.sql in Supabase SQL Editor.'
        );
    }
    throw err;
}

function normalizeSessionDates(row) {
    if (!row) return null;
    return {
        ...row,
        created_at: row.created_at ? new Date(row.created_at) : null,
        started_at: row.started_at ? new Date(row.started_at) : null,
        ends_at: row.ends_at ? new Date(row.ends_at) : null,
        completed_at: row.completed_at ? new Date(row.completed_at) : null
    };
}

function tierForScore(score) {
    if (score >= 200) return 'S-TIER';
    if (score >= 140) return 'A-TIER';
    if (score >= 80) return 'B-TIER';
    return 'C-TIER';
}

/* ------------------------------------------------------------------
   PLAYERS & STATS
------------------------------------------------------------------ */

async function createPlayer(rawName) {
    const name = typeof rawName === 'string'
        ? rawName.trim().replace(/\s+/g, ' ')
        : '';

    if (name.length < 1 || name.length > 40) {
        throw new HttpError(400, 'invalid_name', 'Name must be 1 to 40 characters.');
    }

    for (let attempt = 0; attempt < 5; attempt++) {
        const playerCode = makeCode('P-', 4);

        try {
            if (useRest()) {
                const rows = await supabase.insert('players', { player_code: playerCode, name });
                return { id: rows[0].id, playerCode, name };
            }

            const r = await query(
                'INSERT INTO players (player_code, name) VALUES ($1, $2) RETURNING id',
                [playerCode, name]
            );
            return { id: r.rows[0].id, playerCode, name };
        } catch (e) {
            if (e.code === UNIQUE_VIOLATION) continue;
            handleStorageError(e);
        }
    }

    throw new HttpError(500, 'code_generation_failed', 'Could not create a unique player ID.');
}

async function getPlayerByCode(playerCode) {
    if (useRest()) {
        try {
            const rows = await supabase.select(
                'players',
                `player_code=eq.${encodeURIComponent(playerCode)}&select=id,player_code,name&limit=1`
            );
            return rows[0] || null;
        } catch (e) {
            handleStorageError(e);
        }
    }

    const r = await query(
        'SELECT id, player_code, name FROM players WHERE player_code = $1',
        [playerCode]
    );
    return r.rows[0] || null;
}

async function getPlayerStats(playerCode) {
    if (useRest()) {
        const player = await getPlayerByCode(playerCode);
        if (!player) return null;

        let sessions = [];
        try {
            sessions = await supabase.select(
                'game_sessions',
                `player_id=eq.${player.id}&status=eq.completed&select=total_score,total_hits,total_misses,completed_at&order=completed_at.desc`
            );
        } catch (e) {
            handleStorageError(e);
        }

        const gamesPlayed = sessions.length;
        let totalScore = 0;
        let highestScore = 0;
        let totalHits = 0;
        let totalMisses = 0;

        for (const s of sessions) {
            const sc = s.total_score || 0;
            totalScore += sc;
            if (sc > highestScore) highestScore = sc;
            totalHits += s.total_hits || 0;
            totalMisses += s.total_misses || 0;
        }

        const averageScore = gamesPlayed > 0
            ? Math.round((totalScore / gamesPlayed) * 10) / 10
            : 0;
        const attempts = totalHits + totalMisses;
        const accuracy = attempts > 0
            ? Math.round((totalHits / attempts) * 1000) / 10
            : null;

        return {
            stats: {
                playerCode: player.player_code,
                name: player.name,
                gamesPlayed,
                totalScore,
                highestScore,
                averageScore,
                totalHits,
                accuracy
            },
            recentSessions: sessions.slice(0, 5)
        };
    }

    const result = await query(
        `SELECT
            p.player_code,
            p.name,
            COUNT(s.id)::int AS games_played,
            COALESCE(SUM(s.total_score), 0)::int AS total_score,
            COALESCE(MAX(s.total_score), 0)::int AS highest_score,
            COALESCE(ROUND(AVG(s.total_score)::numeric, 1), 0) AS average_score,
            COALESCE(SUM(s.total_hits), 0)::int AS total_hits,
            CASE
                WHEN COALESCE(SUM(COALESCE(s.total_hits, 0) + COALESCE(s.total_misses, 0)), 0) > 0
                THEN ROUND((SUM(COALESCE(s.total_hits, 0))::numeric / SUM(COALESCE(s.total_hits, 0) + COALESCE(s.total_misses, 0))) * 100, 1)
                ELSE NULL
            END AS accuracy
        FROM players p
        LEFT JOIN game_sessions s ON s.player_id = p.id AND s.status = 'completed'
        WHERE p.player_code = $1
        GROUP BY p.id, p.player_code, p.name`,
        [playerCode]
    );

    if (result.rows.length === 0) return null;

    const row = result.rows[0];
    const recentRes = await query(
        `SELECT total_score, total_hits, completed_at
         FROM game_sessions
         WHERE player_id = (SELECT id FROM players WHERE player_code = $1)
           AND status = 'completed'
         ORDER BY completed_at DESC
         LIMIT 5`,
        [playerCode]
    );

    return {
        stats: {
            playerCode: row.player_code,
            name: row.name,
            gamesPlayed: row.games_played,
            totalScore: row.total_score,
            highestScore: row.highest_score,
            averageScore: Number(row.average_score),
            totalHits: row.total_hits,
            accuracy: row.accuracy === null ? null : Number(row.accuracy)
        },
        recentSessions: recentRes.rows
    };
}

/* ------------------------------------------------------------------
   GAME SESSIONS
------------------------------------------------------------------ */

async function createSession(playerId, deviceId) {
    for (let attempt = 0; attempt < 5; attempt++) {
        const code = makeCode('S-', 5);
        const targetDevice = deviceId || config.defaultDeviceId;

        try {
            if (useRest()) {
                await supabase.insert('game_sessions', {
                    session_code: code,
                    player_id: playerId,
                    device_id: targetDevice,
                    duration_seconds: config.gameDurationSeconds
                });
                return getState(code);
            }

            await query(
                `INSERT INTO game_sessions
                    (session_code, player_id, device_id, duration_seconds)
                 VALUES ($1, $2, $3, $4)`,
                [code, playerId, targetDevice, config.gameDurationSeconds]
            );
            return getState(code);
        } catch (e) {
            if (e.code === UNIQUE_VIOLATION) continue;
            handleStorageError(e);
        }
    }

    throw new HttpError(500, 'code_generation_failed', 'Could not create a unique session ID.');
}

function toState(row, lastHit, now) {
    let remainingMs = 0;

    if (row.status === 'active') {
        remainingMs = Math.max(0, msOf(row.ends_at) - now);
    } else if (row.status === 'ready') {
        remainingMs = row.duration_seconds * 1000;
    }

    const speedMultiplier = calcSpeedMultiplier(row.total_hits);
    const speedBonusPercent = Math.round((speedMultiplier - 1.0) * 100);

    return {
        sessionCode: row.session_code,
        playerCode: row.player_code,
        playerName: row.player_name,
        deviceId: row.device_id,
        status: row.status,
        durationSeconds: row.duration_seconds,
        startedAt: iso(row.started_at),
        endsAt: iso(row.ends_at),
        completedAt: iso(row.completed_at),
        remainingMs,
        serverTime: now,
        totalScore: row.total_score,
        totalHits: row.total_hits,
        totalMisses: row.total_misses,
        accuracy: row.accuracy === null || row.accuracy === undefined ? null : Number(row.accuracy),
        speedMultiplier,
        speedBonusPercent,
        lastHit
    };
}

async function fetchSessionWithPlayer(code) {
    if (useRest()) {
        try {
            const rows = await supabase.select(
                'game_sessions',
                `session_code=eq.${encodeURIComponent(code)}&select=*,players(name,player_code)&limit=1`
            );
            if (!rows.length) return null;
            const r = rows[0];
            return normalizeSessionDates({
                ...r,
                player_name: r.players ? r.players.name : '',
                player_code: r.players ? r.players.player_code : ''
            });
        } catch (e) {
            handleStorageError(e);
        }
    }

    const r = await query(
        `SELECT s.*, p.name AS player_name, p.player_code
         FROM game_sessions s
         JOIN players p ON p.id = s.player_id
         WHERE s.session_code = $1`,
        [code]
    );
    return r.rows[0] || null;
}

async function fetchLastHit(sessionId) {
    if (useRest()) {
        const rows = await supabase.select(
            'hits',
            `session_id=eq.${sessionId}&event_type=eq.hit&select=target_id,points,offset_ms&order=id.desc&limit=1`
        );
        return rows[0] || null;
    }

    const h = await query(
        `SELECT target_id, points, offset_ms
         FROM hits
         WHERE session_id = $1 AND event_type = 'hit'
         ORDER BY id DESC
         LIMIT 1`,
        [sessionId]
    );
    return h.rows[0] || null;
}

async function getState(code, opts) {
    let row = await fetchSessionWithPlayer(code);
    if (!row) return null;

    if (row.status === 'active' && !(opts && opts.skipExternalSync)) {
        const synced = await syncExternalSupabaseHits(row.device_id);
        if (synced && synced.scoredCount > 0) {
            const updated = await fetchSessionWithPlayer(code);
            if (updated) row = updated;
        }
    }

    if (row.status === 'active' && row.ends_at && Date.now() >= msOf(row.ends_at)) {
        await finalizeSession(code);
        const refreshed = await fetchSessionWithPlayer(code);
        if (refreshed) row = refreshed;
    }

    const h = await fetchLastHit(row.id);
    const lastHit = h ? { targetId: h.target_id, points: h.points, offsetMs: h.offset_ms } : null;

    return toState(row, lastHit, Date.now());
}

async function startSession(code) {
    await finalizeExpired();

    let durationMs = 0;

    if (useRest()) {
        const existing = await fetchSessionWithPlayer(code);
        if (!existing) {
            throw new HttpError(404, 'unknown_session', 'Session not found.');
        }
        if (existing.status !== 'ready') {
            throw new HttpError(409, 'session_not_ready', 'This session was already started.');
        }

        const now = Date.now();
        durationMs = existing.duration_seconds * 1000;

        try {
            const updated = await supabase.update(
                'game_sessions',
                `session_code=eq.${encodeURIComponent(code)}&status=eq.ready`,
                {
                    status: 'active',
                    started_at: new Date(now).toISOString(),
                    ends_at: new Date(now + durationMs).toISOString()
                }
            );
            if (!updated.length) {
                throw new HttpError(409, 'session_not_ready', 'This session was already started.');
            }
        } catch (e) {
            if (e instanceof HttpError) throw e;
            if (e.code === UNIQUE_VIOLATION) {
                throw new HttpError(409, 'board_busy', 'The board is in use by another player.');
            }
            handleStorageError(e);
        }
    } else {
        durationMs = await tx(async (db) => {
            const r = await db.query('SELECT * FROM game_sessions WHERE session_code = $1 FOR UPDATE', [code]);
            const s = r.rows[0];

            if (!s) throw new HttpError(404, 'unknown_session', 'Session not found.');
            if (s.status !== 'ready') throw new HttpError(409, 'session_not_ready', 'This session was already started.');

            const now = Date.now();
            const ms = s.duration_seconds * 1000;

            try {
                await db.query(
                    `UPDATE game_sessions
                     SET status = 'active', started_at = $1, ends_at = $2
                     WHERE id = $3`,
                    [new Date(now), new Date(now + ms), s.id]
                );
            } catch (e) {
                if (e.code === UNIQUE_VIOLATION) {
                    throw new HttpError(409, 'board_busy', 'The board is in use by another player.');
                }
                throw e;
            }
            return ms;
        });
    }

    scheduleFinalize(code, durationMs);

    const state = await getState(code, { skipExternalSync: true });
    if (state) {
        if (!useRest()) {
            await lockSupabaseHitBaseline(state.deviceId);
        }
        const motorTarget = config.motorDeviceId || state.deviceId;
        await syncEsp32Device(motorTarget, {
            motorRunning: true,
            motorPwm: 150,
            motorReverse: false,
            buzzerTrigger: true,
            oledMessage: 'GO! ' + state.sessionCode,
            sessionCode: state.sessionCode,
            sessionEndsAt: state.endsAt
        });
        await syncEsp32Device(state.deviceId, {
            activeZone: 0,
            hitQueue: [],
            sessionCode: state.sessionCode,
            sessionEndsAt: state.endsAt
        });
    }
    bus.emit('state:' + code, state);

    return state;
}

function scheduleFinalize(code, ms) {
    clearTimeout(timers.get(code));

    const t = setTimeout(() => {
        timers.delete(code);
        finalizeSession(code).catch((err) => {
            console.error('finalize failed for', code, err);
        });
    }, Math.max(0, ms) + 25);

    if (t && typeof t.unref === 'function') t.unref();
    timers.set(code, t);
}

/* ------------------------------------------------------------------
   SESSION FINALIZATION
------------------------------------------------------------------ */

async function finalizeSession(code) {
    let result;

    if (useRest()) {
        const s = await fetchSessionWithPlayer(code);
        if (!s || s.status !== 'active') {
            result = { closed: false };
        } else {
            const now = Date.now();
            const endMs = msOf(s.ends_at);
            if (now < endMs) {
                result = { closed: false, retryIn: endMs - now };
            } else {
                const accuracy = calcAccuracy(s.total_hits, s.total_misses, config.missDetection);
                const updated = await supabase.update(
                    'game_sessions',
                    `session_code=eq.${encodeURIComponent(code)}&status=eq.active`,
                    {
                        status: 'completed',
                        completed_at: new Date(now).toISOString(),
                        accuracy
                    }
                );
                result = { closed: updated.length > 0 };
            }
        }
    } else {
        result = await tx(async (db) => {
            const r = await db.query('SELECT * FROM game_sessions WHERE session_code = $1 FOR UPDATE', [code]);
            const s = r.rows[0];
            if (!s || s.status !== 'active') return { closed: false };

            const now = Date.now();
            if (now < s.ends_at.getTime()) {
                return { closed: false, retryIn: s.ends_at.getTime() - now };
            }

            const accuracy = calcAccuracy(s.total_hits, s.total_misses, config.missDetection);
            await db.query(
                `UPDATE game_sessions
                 SET status = 'completed', completed_at = $1, accuracy = $2
                 WHERE id = $3`,
                [new Date(now), accuracy, s.id]
            );
            return { closed: true };
        });
    }

    if (result.retryIn) {
        scheduleFinalize(code, result.retryIn);
    }

    if (result.closed) {
        clearTimeout(timers.get(code));
        timers.delete(code);
    }

    const state = await getState(code, { skipExternalSync: true });

    if (result.closed && state) {
        const motorTarget = config.motorDeviceId || state.deviceId;
        await syncEsp32Device(motorTarget, {
            motorRunning: false,
            motorPwm: 0,
            buzzerTrigger: true,
            oledMessage: 'FINAL: ' + state.totalScore,
            sessionCode: null,
            sessionEndsAt: null
        });
        await syncEsp32Device(state.deviceId, {
            activeZone: 0,
            sessionCode: null,
            sessionEndsAt: null
        });
        bus.emit('state:' + code, state);
    }

    return state;
}

async function finalizeExpired() {
    if (useRest()) {
        try {
            const rows = await supabase.select(
                'game_sessions',
                `status=eq.active&ends_at=lte.${encodeURIComponent(new Date().toISOString())}&select=session_code`
            );
            for (const row of rows) {
                await finalizeSession(row.session_code).catch((err) => console.error('finalize failed', err));
            }
        } catch (e) {
            if (!supabase.isMissingTableError(e)) throw e;
        }
        return;
    }

    const r = await query(
        `SELECT session_code FROM game_sessions WHERE status = 'active' AND ends_at <= $1`,
        [new Date()]
    );
    for (const row of r.rows) {
        await finalizeSession(row.session_code).catch((err) => console.error('finalize failed', err));
    }
}

async function recover() {
    await finalizeExpired();

    if (useRest()) {
        try {
            const rows = await supabase.select('game_sessions', 'status=eq.active&select=session_code,ends_at');
            rows.forEach((row) => scheduleFinalize(row.session_code, msOf(row.ends_at) - Date.now()));
        } catch (e) {
            if (!supabase.isMissingTableError(e)) throw e;
        }
        return;
    }

    const r = await query(`SELECT session_code, ends_at FROM game_sessions WHERE status = 'active'`);
    r.rows.forEach((row) => scheduleFinalize(row.session_code, row.ends_at.getTime() - Date.now()));
}

/* ------------------------------------------------------------------
   HIT RECORDING
------------------------------------------------------------------ */

async function recordHit(body, deviceId) {
    const evt = validateHitEvent(body, {
        targets: config.scoring.targets,
        missDetection: config.missDetection
    });

    let outcome;

    if (useRest()) {
        const s = await fetchSessionWithPlayer(evt.sessionCode);
        const now = Date.now();
        const gate = checkSessionAcceptsHit(s, deviceId, now);

        if (!gate.ok) {
            outcome = { rejected: gate };
        } else {
            const points = evt.type === 'hit'
                ? pointsForTarget(evt.targetId, config.scoring.targets)
                : config.scoring.miss;

            const inserted = await supabase.insert(
                'hits',
                {
                    session_id: s.id,
                    event_id: evt.eventId,
                    event_type: evt.type,
                    target_id: evt.targetId,
                    points,
                    sensor_peak: evt.peak,
                    device_ms: evt.deviceMs,
                    offset_ms: gate.offsetMs,
                    received_at: new Date(now).toISOString()
                },
                { onConflict: 'session_id,event_id', ignoreDuplicates: true }
            );

            if (!inserted.length) {
                outcome = { duplicate: true };
            } else {
                const t = nextTotals(s, evt.type, points, config.missDetection);
                await supabase.update(
                    'game_sessions',
                    `id=eq.${s.id}`,
                    {
                        total_score: t.score,
                        total_hits: t.hits,
                        total_misses: t.misses,
                        accuracy: t.accuracy
                    }
                );
                outcome = { points };
            }
        }
    } else {
        outcome = await tx(async (db) => {
            const r = await db.query('SELECT * FROM game_sessions WHERE session_code = $1 FOR UPDATE', [evt.sessionCode]);
            const s = r.rows[0];
            const now = Date.now();
            const gate = checkSessionAcceptsHit(s, deviceId, now);

            if (!gate.ok) return { rejected: gate };

            const points = evt.type === 'hit'
                ? pointsForTarget(evt.targetId, config.scoring.targets)
                : config.scoring.miss;

            const ins = await db.query(
                `INSERT INTO hits
                    (session_id, event_id, event_type, target_id, points,
                     sensor_peak, device_ms, offset_ms, received_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
                 ON CONFLICT (session_id, event_id) DO NOTHING
                 RETURNING id`,
                [s.id, evt.eventId, evt.type, evt.targetId, points, evt.peak, evt.deviceMs, gate.offsetMs, new Date(now)]
            );

            if (ins.rowCount === 0) return { duplicate: true };

            const t = nextTotals(s, evt.type, points, config.missDetection);
            await db.query(
                `UPDATE game_sessions
                 SET total_score = $1, total_hits = $2, total_misses = $3, accuracy = $4
                 WHERE id = $5`,
                [t.score, t.hits, t.misses, t.accuracy, s.id]
            );
            return { points };
        });
    }

    if (outcome.rejected) {
        if (outcome.rejected.reason === 'session_expired') {
            await finalizeSession(evt.sessionCode).catch(() => {});
        }
        throw new HttpError(
            outcome.rejected.status,
            outcome.rejected.reason,
            'Event rejected: ' + outcome.rejected.reason
        );
    }

    const state = await getState(evt.sessionCode, { skipExternalSync: true });

    if (!outcome.duplicate && state) {
        const pwm = Math.min(255, 150 + (state.totalHits * 15));
        const motorTarget = config.motorDeviceId || state.deviceId;
        await syncEsp32Device(motorTarget, {
            motorRunning: true,
            motorPwm: pwm,
            buzzerTrigger: true,
            oledMessage: 'PTS:' + state.totalScore + ' +' + state.speedBonusPercent + '%'
        });
        bus.emit('state:' + evt.sessionCode, state);
    }

    return {
        accepted: true,
        duplicate: !!outcome.duplicate,
        points: outcome.points || 0,
        state
    };
}

/* ------------------------------------------------------------------
   ESP32 DEVICE & SUPABASE REST HTTP BRIDGE
------------------------------------------------------------------ */

const HARDWARE_COL_MAP = {
    motorRunning: 'motor_running',
    motorPwm: 'motor_pwm',
    motorReverse: 'motor_reverse',
    buzzerTrigger: 'buzzer_trigger',
    oledMessage: 'oled_message',
    activeZone: 'active_zone',
    sessionCode: 'session_code',
    sessionEndsAt: 'session_ends_at',
    hitQueue: 'hit_queue'
};

async function fetchRemoteEsp32(deviceId, selectExpr = '*') {
    if (!supabase.isConfigured()) return null;
    return supabase.selectById('esp32_device', deviceId, selectExpr);
}

/** Records the current remote hit_seq in local PG when using split-DB mode. */
async function lockSupabaseHitBaseline(deviceId) {
    if (!hasPostgres() || !supabase.isConfigured()) return;
    const id = deviceId || config.defaultDeviceId;

    try {
        const remote = await fetchRemoteEsp32(id, 'hit_seq');
        const seq = Number(remote && remote.hit_seq) || 0;
        await query(
            `INSERT INTO esp32_device (id, hit_seq)
             VALUES ($1, $2)
             ON CONFLICT (id) DO UPDATE SET hit_seq = $2`,
            [id, seq]
        );
    } catch (err) {
        console.error('Supabase baseline lock failed:', err.message);
    }
}

function extractZoneAndPeak(row) {
    const fsr = Array.isArray(row.fsr_values) ? row.fsr_values : [];
    const active = Number(row.active_zone) || 0;
    if (active >= 1 && active <= 5) {
        const raw = Number(fsr[active - 1]);
        const peak = Number.isFinite(raw) ? Math.min(4095, Math.max(0, Math.round(raw))) : 400;
        return { zone: active, peak };
    }

    let bestZone = 0;
    let bestVal = 0;
    for (let i = 0; i < 5; i++) {
        const v = Number(fsr[i]) || 0;
        if (v >= FSR_DEFAULT_HIT_THRESHOLD && v > bestVal) {
            bestVal = v;
            bestZone = i + 1;
        }
    }
    return bestZone > 0 ? { zone: bestZone, peak: Math.min(4095, Math.round(bestVal)) } : null;
}

/**
 * In single-project REST mode, if ESP32 fell back to active_zone=0 or queued hits exist in hit_queue,
 * records unseen hits into game_sessions & hits. In split-DB mode, drains hits into DATABASE_URL.
 */
async function syncExternalSupabaseHits(deviceId, prefetchedRow) {
    const id = deviceId || config.defaultDeviceId;
    if (!supabase.isConfigured()) return { remoteRow: null, scoredCount: 0 };

    let remote = prefetchedRow || null;
    if (!remote) {
        try {
            remote = await fetchRemoteEsp32(id, '*');
        } catch (err) {
            console.error('Supabase telemetry fetch failed:', err.message);
            return { remoteRow: null, scoredCount: 0 };
        }
    }
    if (!remote) return { remoteRow: null, scoredCount: 0 };

    if (useRest()) {
        // Unified Supabase mode: check expired motor shutoff & fallback queued/active hits if needed
        let activeSessions = [];
        try {
            activeSessions = await supabase.select(
                'game_sessions',
                `device_id=eq.${encodeURIComponent(id)}&status=eq.active&ends_at=gt.${encodeURIComponent(new Date().toISOString())}&select=*&order=started_at.desc&limit=1`
            );
        } catch (err) {
            if (!supabase.isMissingTableError(err)) {
                console.error('Supabase active session lookup failed:', err.message);
            }
            return { remoteRow: remote, scoredCount: 0 };
        }

        if (!activeSessions.length) {
            if (remote.motor_running && remote.session_ends_at && Date.parse(remote.session_ends_at) <= Date.now()) {
                await syncEsp32Device(id, {
                    motorRunning: false,
                    motorPwm: 0,
                    oledMessage: 'TIME UP!',
                    sessionCode: null,
                    sessionEndsAt: null
                });
                remote.motor_running = false;
                remote.motor_pwm = 0;
            }
            return { remoteRow: remote, scoredCount: 0 };
        }

        const s = normalizeSessionDates(activeSessions[0]);
        let scoredCount = 0;

        if (Array.isArray(remote.hit_queue) && remote.hit_queue.length > 0) {
            for (const item of remote.hit_queue) {
                const seq = Number(item && item.seq) || 0;
                const zone = Number(item && item.zone) || 0;
                if (seq <= 0 || zone < 1 || zone > 5) continue;
                try {
                    const r = await recordHit({
                        sessionCode: s.session_code,
                        eventId: `sb_${s.session_code}_${seq}`,
                        type: 'hit',
                        targetId: zone,
                        peak: Math.min(4095, Math.max(0, Math.round(Number(item.peak) || 400)))
                    }, id);
                    if (!r.duplicate) scoredCount += 1;
                } catch {}
            }
            if (scoredCount > 0) {
                await syncEsp32Device(id, { hitQueue: [] });
            }
        }
        return { remoteRow: remote, scoredCount };
    }

    // Split-DB mode (DATABASE_URL PG + external SUPABASE_URL REST)
    let activeRes;
    try {
        activeRes = await query(
            `SELECT id, session_code, started_at, ends_at, total_score, total_hits
             FROM game_sessions
             WHERE device_id = $1 AND status = 'active' AND ends_at > now()
             ORDER BY started_at DESC
             LIMIT 1`,
            [id]
        );
    } catch (err) {
        console.error('Active session lookup failed during Supabase sync:', err.message);
        return { remoteRow: remote, scoredCount: 0 };
    }

    if (!activeRes.rows.length) {
        if (remote.motor_running && remote.session_ends_at && new Date(remote.session_ends_at).getTime() <= Date.now()) {
            await syncEsp32Device(id, {
                motorRunning: false,
                motorPwm: 0,
                oledMessage: 'TIME UP!',
                sessionCode: null,
                sessionEndsAt: null
            });
            remote.motor_running = false;
            remote.motor_pwm = 0;
        }
        return { remoteRow: remote, scoredCount: 0 };
    }

    const baseRes = await query('SELECT hit_seq FROM esp32_device WHERE id = $1', [id]);
    const baselineSeq = baseRes.rows.length ? (Number(baseRes.rows[0].hit_seq) || 0) : 0;

    const candidates = [];
    if (Array.isArray(remote.hit_queue) && remote.hit_queue.length > 0) {
        for (const item of remote.hit_queue) {
            const seq = Number(item && item.seq) || 0;
            const zone = Number(item && item.zone) || 0;
            const peak = Number(item && item.peak) || 400;
            if (seq > 0 && seq !== baselineSeq && zone >= 1 && zone <= 5) {
                candidates.push({ seq, zone, peak: Math.min(4095, Math.max(0, Math.round(peak))) });
            }
        }
    } else {
        const remoteSeq = Number(remote.hit_seq) || 0;
        if (remoteSeq > 0 && remoteSeq !== baselineSeq) {
            const inferred = extractZoneAndPeak(remote);
            if (inferred) candidates.push({ seq: remoteSeq, zone: inferred.zone, peak: inferred.peak });
        }
    }

    if (!candidates.length) return { remoteRow: remote, scoredCount: 0 };

    const outcome = await tx(async (db) => {
        const r = await db.query(
            'SELECT * FROM game_sessions WHERE id = $1 AND status = $2 FOR UPDATE',
            [activeRes.rows[0].id, 'active']
        );
        const s = r.rows[0];
        if (!s || s.ends_at.getTime() <= Date.now()) return { count: 0 };

        let hits = s.total_hits || 0;
        let score = s.total_score || 0;
        let count = 0;
        let maxSeq = baselineSeq;

        for (const c of candidates) {
            const points = pointsForTarget(c.zone, config.scoring.targets);
            if (points === null) continue;

            const eventId = `sb_${s.session_code}_${c.seq}`;
            const offsetMs = Math.max(0, Date.now() - s.started_at.getTime());
            const ins = await db.query(
                `INSERT INTO hits
                    (session_id, event_id, event_type, target_id, points,
                     sensor_peak, device_ms, offset_ms, received_at)
                 VALUES ($1, $2, 'hit', $3, $4, $5, NULL, $6, $7)
                 ON CONFLICT (session_id, event_id) DO NOTHING
                 RETURNING id`,
                [s.id, eventId, c.zone, points, c.peak, offsetMs, new Date()]
            );

            if (ins.rowCount > 0) {
                hits += 1;
                score += points;
                count += 1;
                maxSeq = c.seq;
            }
        }

        if (count > 0) {
            const acc = calcAccuracy(hits, s.total_misses, config.missDetection);
            await db.query(
                `UPDATE game_sessions
                 SET total_score = $1, total_hits = $2, accuracy = $3
                 WHERE id = $4`,
                [score, hits, acc, s.id]
            );
            await db.query(
                `INSERT INTO esp32_device (id, hit_seq)
                 VALUES ($1, $2)
                 ON CONFLICT (id) DO UPDATE SET hit_seq = $2`,
                [id, maxSeq]
            );
        }

        return { count, score, hits, sessionCode: s.session_code };
    });

    if (outcome.count > 0) {
        const mult = calcSpeedMultiplier(outcome.hits);
        const bonus = Math.round((mult - 1.0) * 100);
        const pwm = Math.min(255, 150 + (outcome.hits * 15));
        const oled = `PTS:${outcome.score} +${bonus}%`;
        const motorTarget = config.motorDeviceId || id;

        await syncEsp32Device(motorTarget, {
            motorRunning: true,
            motorPwm: pwm,
            buzzerTrigger: true,
            oledMessage: oled
        });
        if (Array.isArray(remote.hit_queue)) {
            await syncEsp32Device(id, { hitQueue: [] });
        }

        const latestState = await getState(outcome.sessionCode, { skipExternalSync: true });
        if (latestState) bus.emit('state:' + outcome.sessionCode, latestState);
    }

    return { remoteRow: remote, scoredCount: outcome.count };
}

/**
 * Synchronizes hardware control fields onto esp32_device via Supabase REST or local PG
 * without altering esp32_uptime_ms or hit_seq.
 */
async function syncEsp32Device(deviceId, fields) {
    const id = deviceId || config.defaultDeviceId;
    const cols = [];
    const vals = [id];
    const assign = [];
    const restBody = {};

    Object.keys(HARDWARE_COL_MAP).forEach((key) => {
        if (fields[key] !== undefined) {
            const col = HARDWARE_COL_MAP[key];
            restBody[col] = fields[key];
            cols.push(col);
            vals.push(fields[key]);
            assign.push(col + ' = $' + vals.length);
        }
    });

    if (!cols.length) return;

    if (supabase.isConfigured()) {
        try {
            await supabase.update('esp32_device', `id=eq.${encodeURIComponent(id)}`, restBody);
            return;
        } catch (err) {
            if (restBody.hit_queue !== undefined) {
                delete restBody.hit_queue;
                if (Object.keys(restBody).length > 0) {
                    try {
                        await supabase.update('esp32_device', `id=eq.${encodeURIComponent(id)}`, restBody);
                        return;
                    } catch (retryErr) {
                        console.error('Supabase REST sync retry failed:', retryErr.message);
                    }
                }
            } else {
                console.error('Supabase REST sync failed:', err.message);
            }
        }
    }

    if (!hasPostgres()) return;

    const colList = ['id', ...cols].join(', ');
    const placeholders = vals.map((_, i) => '$' + (i + 1)).join(', ');
    const updates = assign.join(', ');

    await query(
        `INSERT INTO esp32_device (${colList})
         VALUES (${placeholders})
         ON CONFLICT (id) DO UPDATE SET ${updates}`,
        vals
    ).catch((err) => {
        console.error('esp32_device sync failed:', err.message);
    });
}

async function fetchBoardRaw(deviceId) {
    if (supabase.isConfigured()) {
        return fetchRemoteEsp32(deviceId, '*');
    }
    if (hasPostgres()) {
        const r = await query(
            `SELECT id, fsr_values, active_zone, hit_seq, esp32_uptime_ms,
                    motor_running, motor_pwm, motor_reverse, buzzer_trigger,
                    oled_message, session_code, last_seen_at, updated_at
             FROM esp32_device
             WHERE id = $1
             LIMIT 1`,
            [deviceId]
        );
        return r.rows[0] || null;
    }
    return null;
}

function formatBoardTelemetry(row, fallbackId) {
    if (!row) {
        return {
            deviceId: fallbackId,
            online: false,
            lastSeenMs: null,
            lastSeenAt: null,
            esp32UptimeMs: 0,
            motorRunning: false,
            motorPwm: 0,
            motorReverse: false,
            activeZone: 0,
            fsrValues: [0, 0, 0, 0, 0],
            hitSeq: 0,
            oledMessage: 'READY',
            sessionCode: null
        };
    }

    const now = Date.now();
    const seenDate = row.last_seen_at ? new Date(row.last_seen_at) : null;
    const seenAt = seenDate && Number.isFinite(seenDate.getTime()) ? seenDate.getTime() : null;
    const lastSeenMs = seenAt !== null ? Math.max(0, now - seenAt) : null;
    const online = lastSeenMs !== null && lastSeenMs <= ESP32_ONLINE_WINDOW_MS;

    return {
        deviceId: row.id || fallbackId,
        online,
        lastSeenMs,
        lastSeenAt: seenDate ? seenDate.toISOString() : null,
        esp32UptimeMs: Number(row.esp32_uptime_ms) || 0,
        motorRunning: !!row.motor_running,
        motorPwm: Number(row.motor_pwm) || 0,
        motorReverse: !!row.motor_reverse,
        activeZone: Number(row.active_zone) || 0,
        fsrValues: Array.isArray(row.fsr_values) ? row.fsr_values : [0, 0, 0, 0, 0],
        hitSeq: Number(row.hit_seq) || 0,
        oledMessage: row.oled_message || 'READY',
        sessionCode: row.session_code || null
    };
}

/**
 * Reads live dual-board telemetry: Board 1 (esp32-devkit-1 FSR) and Board 2 (esp32-devkit-2 Motor/OLED).
 * Every lookup filters explicitly by id to prevent multi-row PGRST116 errors.
 */
async function getDeviceTelemetry(deviceId) {
    const fsrId = deviceId || config.defaultDeviceId;
    const motorId = config.motorDeviceId || fsrId;

    let b1Row = null;
    let b2Row = null;

    if (supabase.isConfigured()) {
        const synced = await syncExternalSupabaseHits(fsrId);
        b1Row = synced.remoteRow;
        b2Row = motorId === fsrId ? b1Row : await fetchBoardRaw(motorId);
    } else {
        b1Row = await fetchBoardRaw(fsrId);
        b2Row = motorId === fsrId ? b1Row : await fetchBoardRaw(motorId);
    }

    const board1 = formatBoardTelemetry(b1Row, fsrId);
    const board2 = formatBoardTelemetry(b2Row, motorId);

    return {
        deviceId: board1.deviceId,
        motorDeviceId: board2.deviceId,
        online: board1.online || board2.online,
        fsrOnline: board1.online,
        motorOnline: board2.online,
        lastSeenMs: board1.lastSeenMs,
        lastSeenAt: board1.lastSeenAt,
        esp32UptimeMs: board1.esp32UptimeMs,
        motorRunning: board2.motorRunning,
        motorPwm: board2.motorPwm,
        motorReverse: board2.motorReverse,
        activeZone: board1.activeZone,
        fsrValues: board1.fsrValues,
        hitSeq: board1.hitSeq,
        oledMessage: board2.oledMessage,
        sessionCode: board2.sessionCode || board1.sessionCode,
        board1,
        board2
    };
}

function clampPwm(val, fallback) {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(255, Math.max(0, Math.round(n)));
}

/** Sends motor, buzzer, direction, or reset commands directly to Board 2 (esp32-devkit-2). */
async function sendDeviceCommand(deviceId, body) {
    const motorTarget = (body && body.deviceId) || deviceId || config.motorDeviceId;
    const action = body && body.action;

    if (action === 'buzz') {
        await syncEsp32Device(motorTarget, { buzzerTrigger: true });
    } else if (action === 'start') {
        await syncEsp32Device(motorTarget, {
            motorRunning: true,
            motorPwm: clampPwm(body.pwm, 150),
            oledMessage: 'MANUAL RUN'
        });
    } else if (action === 'stop') {
        await syncEsp32Device(motorTarget, {
            motorRunning: false,
            motorPwm: 0,
            oledMessage: 'STOPPED'
        });
    } else if (action === 'pwm') {
        const patch = { motorPwm: clampPwm(body.pwm, 150) };
        if (typeof body.motorRunning === 'boolean') {
            patch.motorRunning = body.motorRunning;
        }
        await syncEsp32Device(motorTarget, patch);
    } else if (action === 'reverse') {
        await syncEsp32Device(motorTarget, { motorReverse: !!body.reverse });
    } else if (action === 'reset') {
        await syncEsp32Device(motorTarget, {
            motorRunning: false,
            motorPwm: 0,
            motorReverse: false,
            buzzerTrigger: false,
            oledMessage: 'READY',
            sessionCode: null,
            sessionEndsAt: null
        });
        await finalizeExpired().catch(() => {});
    } else {
        throw new HttpError(400, 'invalid_command', 'Unknown device command.');
    }

    return getDeviceTelemetry(config.defaultDeviceId);
}

async function getDeviceSession(deviceId) {
    const now = Date.now();
    let row = null;

    if (useRest()) {
        try {
            const rows = await supabase.select(
                'game_sessions',
                `device_id=eq.${encodeURIComponent(deviceId)}&status=eq.active&select=session_code,ends_at,total_hits&limit=1`
            );
            row = rows[0] || null;
        } catch (e) {
            handleStorageError(e);
        }
    } else {
        const r = await query(
            `SELECT session_code, ends_at, total_hits
             FROM game_sessions
             WHERE device_id = $1 AND status = 'active'
             LIMIT 1`,
            [deviceId]
        );
        row = r.rows[0] || null;
    }

    if (!row || msOf(row.ends_at) <= now) {
        return { active: false, serverTime: now };
    }

    const totalHits = row.total_hits || 0;
    const speedMultiplier = calcSpeedMultiplier(totalHits);

    return {
        active: true,
        sessionCode: row.session_code,
        remainingMs: msOf(row.ends_at) - now,
        endsAt: iso(row.ends_at),
        serverTime: now,
        totalHits,
        speedMultiplier,
        speedBonusPercent: Math.round((speedMultiplier - 1.0) * 100)
    };
}

/* ------------------------------------------------------------------
   LEADERBOARD AND AI EXPORT
------------------------------------------------------------------ */

async function getLeaderboard(limit) {
    if (useRest()) {
        let rows = [];
        try {
            rows = await supabase.select(
                'game_sessions',
                'status=eq.completed&select=total_score,completed_at,players!inner(player_code,name)'
            );
        } catch (e) {
            handleStorageError(e);
        }

        const byPlayer = new Map();
        for (const r of rows) {
            const p = r.players;
            if (!p) continue;
            const score = r.total_score || 0;
            const compMs = r.completed_at ? Date.parse(r.completed_at) : Number.MAX_SAFE_INTEGER;
            let entry = byPlayer.get(p.player_code);
            if (!entry) {
                entry = {
                    playerCode: p.player_code,
                    name: p.name,
                    bestScore: score,
                    totalScore: 0,
                    gamesPlayed: 0,
                    firstCompletedAt: compMs
                };
                byPlayer.set(p.player_code, entry);
            }
            if (score > entry.bestScore) entry.bestScore = score;
            if (compMs < entry.firstCompletedAt) entry.firstCompletedAt = compMs;
            entry.totalScore += score;
            entry.gamesPlayed += 1;
        }

        return Array.from(byPlayer.values())
            .sort((a, b) => (b.bestScore - a.bestScore) || (a.firstCompletedAt - b.firstCompletedAt))
            .slice(0, limit)
            .map((e) => ({
                playerCode: e.playerCode,
                name: e.name,
                bestScore: e.bestScore,
                gamesPlayed: e.gamesPlayed,
                averageScore: Math.round((e.totalScore / e.gamesPlayed) * 10) / 10,
                tier: tierForScore(e.bestScore)
            }));
    }

    const r = await query(
        `SELECT p.player_code, p.name,
                MAX(s.total_score) AS best_score,
                COUNT(s.id)::int AS games_played,
                COALESCE(ROUND(AVG(s.total_score)::numeric, 1), 0) AS average_score
         FROM game_sessions s
         JOIN players p ON p.id = s.player_id
         WHERE s.status = 'completed'
         GROUP BY p.id, p.player_code, p.name
         ORDER BY best_score DESC, MIN(s.completed_at) ASC
         LIMIT $1`,
        [limit]
    );

    return r.rows.map((row) => {
        const score = row.best_score || 0;
        return {
            playerCode: row.player_code,
            name: row.name,
            bestScore: score,
            gamesPlayed: row.games_played,
            averageScore: Number(row.average_score),
            tier: tierForScore(score)
        };
    });
}

async function exportSession(code) {
    const state = await getState(code);

    if (!state) {
        throw new HttpError(404, 'unknown_session', 'Session not found.');
    }

    if (state.status !== 'completed') {
        throw new HttpError(409, 'session_not_completed', 'Only completed games can be exported.');
    }

    let hitRows = [];

    if (useRest()) {
        const s = await fetchSessionWithPlayer(code);
        hitRows = s
            ? await supabase.select(
                'hits',
                `session_id=eq.${s.id}&select=event_id,event_type,target_id,points,sensor_peak,offset_ms&order=offset_ms.asc,id.asc`
            )
            : [];
    } else {
        const r = await query(
            `SELECT event_id, event_type, target_id, points, sensor_peak, offset_ms
             FROM hits
             WHERE session_id = (SELECT id FROM game_sessions WHERE session_code = $1)
             ORDER BY offset_ms, id`,
            [code]
        );
        hitRows = r.rows;
    }

    return {
        session: state,
        scoringTable: config.scoring,
        hits: hitRows.map((h) => ({
            eventId: h.event_id,
            type: h.event_type,
            targetId: h.target_id,
            points: h.points,
            sensorPeak: h.sensor_peak,
            offsetMs: h.offset_ms
        })),
        summary: summarize(hitRows, state.durationSeconds)
    };
}

/* ------------------------------------------------------------------
   EXPORTS
------------------------------------------------------------------ */

module.exports = {
    createPlayer,
    getPlayerByCode,
    getPlayerStats,
    createSession,
    getState,
    startSession,
    finalizeSession,
    finalizeExpired,
    recover,
    recordHit,
    getDeviceSession,
    getDeviceTelemetry,
    sendDeviceCommand,
    syncEsp32Device,
    getLeaderboard,
    exportSession
};
