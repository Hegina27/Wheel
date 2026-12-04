'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const app = require('../src/app');
const config = require('../src/config');
const db = require('../src/db');
const supabase = require('../src/supabase');

async function closeActiveSessions() {
    if (db.hasPostgres()) {
        await db.query("UPDATE game_sessions SET status = 'completed' WHERE status = 'active'");
        return;
    }
    if (supabase.isConfigured()) {
        await supabase.update('game_sessions', 'status=eq.active', {
            status: 'completed',
            completed_at: new Date().toISOString()
        });
    }
}

async function expireSessionNow(code) {
    const past = new Date(Date.now() - 1000).toISOString();
    if (db.hasPostgres()) {
        await db.query('UPDATE game_sessions SET ends_at = $1 WHERE session_code = $2', [new Date(past), code]);
        return;
    }
    if (supabase.isConfigured()) {
        await supabase.update('game_sessions', `session_code=eq.${encodeURIComponent(code)}`, { ends_at: past });
    }
}

test('API endpoints integration test', async (t) => {
    const server = http.createServer(app);

    await new Promise((resolve) => server.listen(0, resolve));
    const port = server.address().port;
    const base = `http://localhost:${port}`;

    t.after(async () => {
        server.close();
        await db.pool.end();
    });

    await t.test('GET / serves HTML index page', async () => {
        const res = await fetch(`${base}/`);
        assert.equal(res.status, 200);
        const text = await res.text();
        assert.ok(text.includes('Wheels of Wins'));
        assert.ok(text.includes('sidebarEspStatus'));
        assert.ok(text.includes('homeEspStatus'));
        assert.ok(text.includes('gameHwStrip'));
    });

    const healthRes = await fetch(`${base}/api/health`);
    const healthJson = await healthRes.json();
    const gameTablesReady = healthRes.status === 200 && healthJson.ok === true;

    await t.test('GET /api/health reports backend mode and env diagnostics', async () => {
        assert.ok(healthRes.status === 200 || healthRes.status === 503);
        assert.ok(typeof healthJson.time === 'number');
        assert.ok(healthJson.env);
        assert.equal(healthJson.env.supabaseUrl, true);
        assert.equal(healthJson.env.supabaseKey, true);
        assert.equal(healthJson.env.deviceApiKey, true);
        if (!gameTablesReady) {
            assert.equal(healthJson.db, 'setup_required');
            assert.ok(Array.isArray(healthJson.missingTables));
        }
    });

    await t.test('ESP32 dual-board telemetry & Board 2 commands work over Supabase REST without DATABASE_URL', async () => {
        const b1Id = config.defaultDeviceId;
        const b2Id = config.motorDeviceId;
        const supaOrigin = new URL(config.supabaseUrl).origin;
        const b1Url = `${supaOrigin}/rest/v1/esp32_device?id=eq.${b1Id}`;
        const b2Url = `${supaOrigin}/rest/v1/esp32_device?id=eq.${b2Id}`;
        const supaHeaders = {
            apikey: config.supabaseKey,
            Authorization: 'Bearer ' + config.supabaseKey,
            'Content-Type': 'application/json',
            Prefer: 'return=representation'
        };

        // Mark both boards offline cleanly
        const offlinePatch = {
            last_seen_at: new Date(Date.now() - 20000).toISOString(),
            active_zone: 0,
            motor_running: false,
            motor_pwm: 150,
            motor_reverse: false,
            buzzer_trigger: false,
            oled_message: 'READY',
            session_code: null,
            session_ends_at: null
        };
        await fetch(b1Url, { method: 'PATCH', headers: supaHeaders, body: JSON.stringify(offlinePatch) });
        await fetch(b2Url, { method: 'PATCH', headers: supaHeaders, body: JSON.stringify(offlinePatch) });

        const offRes = await fetch(`${base}/api/device/telemetry`);
        assert.equal(offRes.status, 200);
        const offData = await offRes.json();
        assert.equal(offData.fsrOnline, false);
        assert.equal(offData.motorOnline, false);
        assert.equal(offData.board1.deviceId, 'esp32-devkit-1');
        assert.equal(offData.board2.deviceId, 'esp32-devkit-2');

        // Dashboard motor/buzz commands update Board 2 cleanly without spoofing online status
        const startCmd = await (await fetch(`${base}/api/device/command`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'start', pwm: 190 })
        })).json();
        assert.equal(startCmd.motorRunning, true);
        assert.equal(startCmd.motorPwm, 190);
        assert.equal(startCmd.motorOnline, false);

        const revCmd = await (await fetch(`${base}/api/device/command`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'reverse', reverse: true })
        })).json();
        assert.equal(revCmd.motorReverse, true);

        const resetCmd = await (await fetch(`${base}/api/device/command`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'reset' })
        })).json();
        assert.equal(resetCmd.motorRunning, false);
        assert.equal(resetCmd.motorPwm, 0);
        assert.equal(resetCmd.motorReverse, false);

        // Simulate Board 1 heartbeat & Board 2 heartbeat independently
        const uptimeVal = (Date.now() % 1000000) + 500;
        const hb1 = await fetch(b1Url, {
            method: 'PATCH',
            headers: supaHeaders,
            body: JSON.stringify({
                fsr_values: [15, 0, 520, 0, 0],
                active_zone: 0,
                esp32_uptime_ms: uptimeVal
            })
        });
        assert.equal(hb1.status, 200);

        const telB1Only = await (await fetch(`${base}/api/device/telemetry`)).json();
        assert.equal(telB1Only.fsrOnline, true);
        assert.equal(telB1Only.motorOnline, false);
        assert.deepEqual(telB1Only.fsrValues, [15, 0, 520, 0, 0]);

        const hb2 = await fetch(b2Url, {
            method: 'PATCH',
            headers: supaHeaders,
            body: JSON.stringify({ esp32_uptime_ms: uptimeVal + 10 })
        });
        assert.equal(hb2.status, 200);

        const telBoth = await (await fetch(`${base}/api/device/telemetry`)).json();
        assert.equal(telBoth.fsrOnline, true);
        assert.equal(telBoth.motorOnline, true);

        // Restore clean offline state
        await fetch(b1Url, { method: 'PATCH', headers: supaHeaders, body: JSON.stringify({ ...offlinePatch, fsr_values: [0, 0, 0, 0, 0] }) });
        await fetch(b2Url, { method: 'PATCH', headers: supaHeaders, body: JSON.stringify(offlinePatch) });
    });

    await t.test('ESP32 endpoints enforce x-device-key authentication', async () => {
        const resNoAuth = await fetch(`${base}/api/device/session`);
        assert.equal(resNoAuth.status, 401);
        const jsonNoAuth = await resNoAuth.json();
        assert.equal(jsonNoAuth.error, 'bad_device_key');

        const resWithAuth = await fetch(`${base}/api/device/session`, {
            headers: { 'x-device-key': config.deviceApiKey }
        });
        assert.equal(resWithAuth.status, gameTablesReady ? 200 : 503);
    });

    await t.test('Leaderboard, gameplay, and Groq AI routes handle initialized vs setup-required cleanly', async (sub) => {
        if (!gameTablesReady) {
            const lbRes = await fetch(`${base}/api/leaderboard?limit=5`);
            assert.equal(lbRes.status, 503);
            const lbErr = await lbRes.json();
            assert.equal(lbErr.error, 'setup_required');
            sub.diagnostic('Supabase players/game_sessions/hits tables not created yet; skipping live gameplay assertions until schema/supabase_full.sql is executed.');
            return;
        }

        const lbRes = await fetch(`${base}/api/leaderboard?limit=5`);
        assert.equal(lbRes.status, 200);
        const lbJson = await lbRes.json();
        assert.ok(Array.isArray(lbJson.players));

        const aiLbRes = await fetch(`${base}/api/leaderboard/ai-analysis`);
        assert.equal(aiLbRes.status, 200);
        const aiLbJson = await aiLbRes.json();
        assert.ok(aiLbJson.difficultyRating);

        const askRes = await fetch(`${base}/api/leaderboard/ask`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ prompt: 'sino ang pinaka mataas na score?' })
        });
        assert.equal(askRes.status, 200);
        const askJson = await askRes.json();
        assert.ok(askJson.answer);

        await closeActiveSessions();

        const pRes = await fetch(`${base}/api/players`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: 'Supabase Tester' })
        });
        assert.equal(pRes.status, 201);
        const pData = await pRes.json();
        const code = pData.session.sessionCode;

        const startRes = await fetch(`${base}/api/sessions/${code}/start`, { method: 'POST' });
        assert.equal(startRes.status, 200);

        const hit1Res = await fetch(`${base}/api/hits`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-device-key': config.deviceApiKey
            },
            body: JSON.stringify({
                sessionCode: code,
                eventId: 'hit_supa_01',
                type: 'hit',
                targetId: 3
            })
        });
        assert.equal(hit1Res.status, 201);
        const hit1Data = await hit1Res.json();
        assert.equal(hit1Data.points, 30);
        assert.equal(hit1Data.speedMultiplier, 1.1);
        assert.equal(hit1Data.speedBonusPercent, 10);

        await expireSessionNow(code);
        const svc = require('../src/sessions');
        await svc.finalizeSession(code);

        const statsRes = await fetch(`${base}/api/players/${pData.player.playerCode}/stats`);
        assert.equal(statsRes.status, 200);
        const statsJson = await statsRes.json();
        assert.equal(statsJson.totalScore, 30);

        const aiRes = await fetch(`${base}/api/sessions/${code}/ai-analysis`);
        assert.equal(aiRes.status, 200);
        const aiData = await aiRes.json();
        assert.ok(aiData.rating);
    });

    await t.test('Vercel serverless entry point api/index.js exports express application', () => {
        const vercelApp = require('../api/index');
        assert.equal(typeof vercelApp, 'function');
        assert.equal(vercelApp, app);
    });
});
