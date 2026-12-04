'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');

/**
 * Self-contained in-memory PostgREST simulator proving every Supabase REST HTTP operation
 * in src/supabase.js, src/sessions.js, and src/app.js works cleanly with ZERO DATABASE_URL.
 */
function createMockSupabaseServer() {
    const db = {
        players: [],
        game_sessions: [],
        hits: [],
        esp32_device: [
            {
                id: 'esp32-devkit-1',
                fsr_values: [0, 0, 0, 0, 0],
                active_zone: 0,
                hit_seq: 0,
                hit_queue: [],
                esp32_uptime_ms: 0,
                motor_running: false,
                motor_pwm: 150,
                motor_reverse: false,
                buzzer_trigger: false,
                oled_message: 'READY',
                session_code: null,
                session_ends_at: null,
                last_seen_at: null,
                updated_at: new Date().toISOString()
            },
            {
                id: 'esp32-devkit-2',
                fsr_values: [0, 0, 0, 0, 0],
                active_zone: 0,
                hit_seq: 0,
                hit_queue: [],
                esp32_uptime_ms: 0,
                motor_running: false,
                motor_pwm: 150,
                motor_reverse: false,
                buzzer_trigger: false,
                oled_message: 'READY',
                session_code: null,
                session_ends_at: null,
                last_seen_at: null,
                updated_at: new Date().toISOString()
            }
        ]
    };
    let nextId = { players: 1, game_sessions: 1, hits: 1 };

    function matchFilters(row, params) {
        for (const [k, raw] of params.entries()) {
            if (['select', 'order', 'limit', 'on_conflict'].includes(k)) continue;
            if (raw.startsWith('eq.')) {
                if (String(row[k]) !== raw.slice(3)) return false;
            } else if (raw.startsWith('lte.')) {
                if (!row[k] || Date.parse(row[k]) > Date.parse(raw.slice(4))) return false;
            } else if (raw.startsWith('gt.')) {
                if (!row[k] || Date.parse(row[k]) <= Date.parse(raw.slice(3))) return false;
            }
        }
        return true;
    }

    function enrichSelect(rows, table, selectParam) {
        return rows.map((r) => {
            const copy = { ...r };
            if (table === 'game_sessions' && selectParam && selectParam.includes('players')) {
                const p = db.players.find((pl) => pl.id === r.player_id);
                copy.players = p ? { name: p.name, player_code: p.player_code } : null;
            }
            return copy;
        });
    }

    return http.createServer((req, res) => {
        const u = new URL(req.url, 'http://localhost');
        const table = u.pathname.replace('/rest/v1/', '');
        const rows = db[table];

        if (!rows) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ code: 'PGRST205', message: `Missing table ${table}` }));
        }

        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            const payload = body ? JSON.parse(body) : null;

            if (req.method === 'GET') {
                let matched = rows.filter((r) => matchFilters(r, u.searchParams));
                const order = u.searchParams.get('order');
                if (order && order.includes('desc')) matched = matched.slice().reverse();
                const limit = parseInt(u.searchParams.get('limit') || '0', 10);
                if (limit > 0) matched = matched.slice(0, limit);
                matched = enrichSelect(matched, table, u.searchParams.get('select') || '');
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify(matched));
            }

            if (req.method === 'POST') {
                const prefer = req.headers.prefer || '';
                if (table === 'hits' && prefer.includes('ignore-duplicates')) {
                    const dup = rows.find((h) => h.session_id === payload.session_id && h.event_id === payload.event_id);
                    if (dup) {
                        res.writeHead(201, { 'Content-Type': 'application/json' });
                        return res.end('[]');
                    }
                }

                const rec = {
                    id: nextId[table]++,
                    created_at: new Date().toISOString(),
                    total_score: 0,
                    total_hits: 0,
                    total_misses: 0,
                    accuracy: null,
                    status: 'ready',
                    ...payload
                };
                rows.push(rec);
                res.writeHead(201, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify([rec]));
            }

            if (req.method === 'PATCH') {
                const matched = rows.filter((r) => matchFilters(r, u.searchParams));
                for (const r of matched) {
                    if (table === 'game_sessions' && payload.status === 'active' && r.status !== 'active') {
                        const conflict = rows.some((o) => o !== r && o.device_id === r.device_id && o.status === 'active');
                        if (conflict) {
                            res.writeHead(409, { 'Content-Type': 'application/json' });
                            return res.end(JSON.stringify({ code: '23505', message: 'duplicate key value violates unique constraint uq_one_active_per_device' }));
                        }
                    }
                    Object.assign(r, payload);
                    if (table === 'esp32_device' && payload.esp32_uptime_ms !== undefined) {
                        r.last_seen_at = new Date().toISOString();
                    }
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify(matched));
            }

            res.writeHead(405).end();
        });
    });
}

test('Full Wheels of Wins flow runs via Supabase REST HTTP without DATABASE_URL', async (t) => {
    const mockSupa = createMockSupabaseServer();
    await new Promise((r) => mockSupa.listen(0, r));
    const supaPort = mockSupa.address().port;

    const config = require('../src/config');
    const saved = {
        databaseUrl: config.databaseUrl,
        supabaseUrl: config.supabaseUrl,
        supabaseKey: config.supabaseKey,
        deviceApiKey: config.deviceApiKey
    };

    config.databaseUrl = '';
    config.supabaseUrl = `http://127.0.0.1:${supaPort}`;
    config.supabaseKey = 'mock-anon-key';
    config.deviceApiKey = 'mock-device-key';

    // Reset db.js module cache under empty DATABASE_URL so hasPostgres() returns false
    delete require.cache[require.resolve('../src/db')];
    delete require.cache[require.resolve('../src/sessions')];
    delete require.cache[require.resolve('../src/app')];

    const app = require('../src/app');
    const svc = require('../src/sessions');
    const apiServer = http.createServer(app);
    await new Promise((r) => apiServer.listen(0, r));
    const base = `http://127.0.0.1:${apiServer.address().port}`;

    t.after(async () => {
        apiServer.close();
        mockSupa.close();
        Object.assign(config, saved);
        delete require.cache[require.resolve('../src/db')];
        delete require.cache[require.resolve('../src/sessions')];
        delete require.cache[require.resolve('../src/app')];
    });

    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.mode, 'supabase-rest');

    // Create player & start session
    const p = await (await fetch(`${base}/api/players`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Rest Player' })
    })).json();
    assert.equal(p.player.name, 'Rest Player');

    const started = await (await fetch(`${base}/api/sessions/${p.session.sessionCode}/start`, {
        method: 'POST'
    })).json();
    assert.equal(started.status, 'active');

    // Device poll confirms active session & base 1.0x speed
    const devSess = await (await fetch(`${base}/api/device/session`, {
        headers: { 'x-device-key': 'mock-device-key' }
    })).json();
    assert.equal(devSess.active, true);
    assert.equal(devSess.speedMultiplier, 1.0);

    // Hit via /api/hits (and duplicate deduplication)
    const hit1 = await (await fetch(`${base}/api/hits`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-device-key': 'mock-device-key' },
        body: JSON.stringify({ sessionCode: p.session.sessionCode, eventId: 'e1', type: 'hit', targetId: 5 })
    })).json();
    assert.equal(hit1.points, 50);
    assert.equal(hit1.speedMultiplier, 1.1);

    const dup = await (await fetch(`${base}/api/hits`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-device-key': 'mock-device-key' },
        body: JSON.stringify({ sessionCode: p.session.sessionCode, eventId: 'e1', type: 'hit', targetId: 5 })
    })).json();
    assert.equal(dup.duplicate, true);
    assert.equal(dup.totalScore, 50);

    // Simulate both ESP32 boards sending heartbeats -> online telemetry
    await fetch(`http://127.0.0.1:${supaPort}/rest/v1/esp32_device?id=eq.esp32-devkit-1`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ esp32_uptime_ms: 9999, fsr_values: [0, 0, 0, 0, 910] })
    });
    await fetch(`http://127.0.0.1:${supaPort}/rest/v1/esp32_device?id=eq.esp32-devkit-2`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ esp32_uptime_ms: 8888 })
    });
    const tel = await (await fetch(`${base}/api/device/telemetry`)).json();
    assert.equal(tel.fsrOnline, true);
    assert.equal(tel.motorOnline, true);
    assert.equal(tel.motorRunning, true);
    assert.equal(tel.motorPwm, 165);

    // Complete session & verify leaderboard + stats + export
    await fetch(`http://127.0.0.1:${supaPort}/rest/v1/game_sessions?session_code=eq.${p.session.sessionCode}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ends_at: new Date(Date.now() - 1000).toISOString() })
    });
    const fin = await svc.finalizeSession(p.session.sessionCode);
    assert.equal(fin.status, 'completed');

    const lb = await (await fetch(`${base}/api/leaderboard`)).json();
    assert.equal(lb.players.length, 1);
    assert.equal(lb.players[0].bestScore, 50);

    const stats = await (await fetch(`${base}/api/players/${p.player.playerCode}/stats`)).json();
    assert.equal(stats.gamesPlayed, 1);
    assert.equal(stats.totalScore, 50);

    const pregame = await (await fetch(`${base}/api/players/${p.player.playerCode}/pre-game-analysis`)).json();
    assert.ok(pregame.projectedTier);
});
