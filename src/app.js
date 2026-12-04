
'use strict';

const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const config = require('./config');
const svc = require('./sessions');
const bus = require('./events');
const db = require('./db');
const supabase = require('./supabase');
const { HttpError, CODE_RE } = require('./rules');
const groq = require('./groq');

const app = express();

app.disable('x-powered-by');
app.use(express.json({ limit: '10kb' }));

if (config.corsOrigin) {
    app.use(cors({
        origin: config.corsOrigin.split(',').map((s) => s.trim())
    }));
}

const wrap = (fn) => (req, res, next) =>
    Promise.resolve(fn(req, res, next)).catch(next);

/* ESP32 authentication */
function requireDevice(req, res, next) {
    const given = Buffer.from(req.get('x-device-key') || '');
    const expected = Buffer.from(config.deviceApiKey);

    if (
        given.length !== expected.length ||
        !crypto.timingSafeEqual(given, expected)
    ) {
        return next(
            new HttpError(401, 'bad_device_key', 'Invalid device key.')
        );
    }

    next();
}

function deviceIdOf(req, fallbackId) {
    const id =
        (req.body && req.body.deviceId) ||
        req.query.deviceId ||
        fallbackId ||
        config.defaultDeviceId;

    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(id)) {
        throw new HttpError(400, 'invalid_device_id', 'deviceId is malformed.');
    }

    return id;
}

function codeParam(req) {
    if (!CODE_RE.test(req.params.code)) {
        throw new HttpError(404, 'unknown_session', 'Session not found.');
    }

    return req.params.code;
}

/* --------------------------------------------------
   WEBSITE API
-------------------------------------------------- */

// Health check & safe environment diagnostics
app.get('/api/health', async (req, res) => {
    const env = {
        databaseUrl: !!config.databaseUrl,
        deviceApiKey: !!config.deviceApiKey,
        groqApiKey: !!config.groqApiKey,
        supabaseUrl: !!config.supabaseUrl,
        supabaseKey: !!config.supabaseKey,
        defaultDeviceId: config.defaultDeviceId,
        motorDeviceId: config.motorDeviceId
    };

    try {
        if (db.hasPostgres()) {
            await db.query('SELECT 1');
            return res.json({
                ok: true,
                mode: 'postgres',
                db: 'connected',
                env,
                time: Date.now()
            });
        }

        if (supabase.isConfigured()) {
            const missingTables = await supabase.checkTables([
                'players',
                'game_sessions',
                'hits',
                'esp32_device'
            ]);

            if (missingTables.length > 0) {
                return res.status(503).json({
                    ok: false,
                    mode: 'supabase-rest',
                    db: 'setup_required',
                    missingTables,
                    env,
                    time: Date.now()
                });
            }

            return res.json({
                ok: true,
                mode: 'supabase-rest',
                db: 'connected',
                env,
                time: Date.now()
            });
        }

        return res.status(503).json({
            ok: false,
            db: 'error',
            dbCode: 'MISSING_SUPABASE_OR_DB',
            env,
            time: Date.now()
        });
    } catch (err) {
        console.error('Healthcheck DB error:', err.code, err.message);
        res.status(503).json({
            ok: false,
            db: 'error',
            dbCode: err.code || 'DB_ERROR',
            env,
            time: Date.now()
        });
    }
});

// Register a player and create their first session
app.post('/api/players', wrap(async (req, res) => {
    const player = await svc.createPlayer(req.body && req.body.name);
    const session = await svc.createSession(player.id);

    res.status(201).json({
        player: {
            playerCode: player.playerCode,
            name: player.name
        },
        session
    });
}));

// Create another session for an existing player
app.post('/api/sessions', wrap(async (req, res) => {
    const player = await svc.getPlayerByCode(
        String((req.body && req.body.playerCode) || '')
    );

    if (!player) {
        throw new HttpError(404, 'unknown_player', 'Player not found.');
    }

    res.status(201).json(await svc.createSession(player.id));
}));

// Start a game
app.post('/api/sessions/:code/start', wrap(async (req, res) => {
    res.json(await svc.startSession(codeParam(req)));
}));

// Get session state
app.get('/api/sessions/:code', wrap(async (req, res) => {
    const state = await svc.getState(codeParam(req));

    if (!state) {
        throw new HttpError(404, 'unknown_session', 'Session not found.');
    }

    res.json(state);
}));

// Real-time scoreboard updates
app.get('/api/sessions/:code/stream', wrap(async (req, res) => {
    const code = codeParam(req);
    const first = await svc.getState(code);

    if (!first) {
        throw new HttpError(404, 'unknown_session', 'Session not found.');
    }

    res.set({
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
    });

    res.flushHeaders();

    const send = (state) => {
        if (state) {
            res.write('data: ' + JSON.stringify(state) + '\n\n');
        }
    };

    const onState = (state) => send(state);

    bus.on('state:' + code, onState);
    send(first);

    const beat = setInterval(() => {
        svc.getState(code).then(send).catch(() => {});
    }, 1000);

    res.on('close', () => {
        clearInterval(beat);
        bus.off('state:' + code, onState);
    });
}));

// Leaderboard: best score per player
app.get('/api/leaderboard', wrap(async (req, res) => {
    const limit = Math.min(
        Math.max(parseInt(req.query.limit, 10) || 10, 1),
        50
    );

    res.json({
        players: await svc.getLeaderboard(limit)
    });
}));

// AI Leaderboard Performance Analysis (evaluates scores of top players)
app.get('/api/leaderboard/ai-analysis', wrap(async (req, res) => {
    const players = await svc.getLeaderboard(15);
    const analysis = await groq.analyzeLeaderboard(players);
    res.json(analysis);
}));

// Leaderboard AI Interactive Prompt Oracle (strictly domain-restricted to Wheels of Wins)
app.post('/api/leaderboard/ask', wrap(async (req, res) => {
    const userPrompt = (req.body && req.body.prompt) || (req.body && req.body.query) || '';
    if (!userPrompt || typeof userPrompt !== 'string') {
        throw new HttpError(400, 'missing_prompt', 'A prompt is required.');
    }

    const players = await svc.getLeaderboard(25);
    players.forEach((p, idx) => { p.rank = idx + 1; });

    const result = await groq.answerLeaderboardQuery(userPrompt, { players });
    res.json(result);
}));

// Individual player statistics
app.get('/api/players/:code/stats', wrap(async (req, res) => {
    const playerCode = req.params.code;
    if (!CODE_RE.test(playerCode)) {
        throw new HttpError(404, 'unknown_player', 'Player not found.');
    }

    const data = await svc.getPlayerStats(playerCode);
    if (!data) {
        throw new HttpError(404, 'unknown_player', 'Player not found.');
    }

    res.json(data.stats);
}));

// Completed game export
app.get('/api/sessions/:code/export', wrap(async (req, res) => {
    res.json(await svc.exportSession(codeParam(req)));
}));

// AI Game Session Analytics (powered by Groq)
app.get('/api/sessions/:code/ai-analysis', wrap(async (req, res) => {
    const code = codeParam(req);
    const exported = await svc.exportSession(code);
    const analysis = await groq.analyzeGameSession(exported);
    res.json(analysis);
}));

// AI Player Lifetime Analytics (powered by Groq)
app.get('/api/players/:code/ai-analysis', wrap(async (req, res) => {
    const playerCode = req.params.code;
    if (!CODE_RE.test(playerCode)) {
        throw new HttpError(404, 'unknown_player', 'Player not found.');
    }

    const data = await svc.getPlayerStats(playerCode);
    if (!data) {
        throw new HttpError(404, 'unknown_player', 'Player not found.');
    }

    const lifetimeAnalysis = await groq.analyzePlayerLifetime(data.stats, data.recentSessions);
    res.json(lifetimeAnalysis);
}));

// Pre-Game AI Performance Scout (briefing before START game)
app.get('/api/players/:code/pre-game-analysis', wrap(async (req, res) => {
    const playerCode = req.params.code;
    if (!CODE_RE.test(playerCode)) {
        throw new HttpError(404, 'unknown_player', 'Player not found.');
    }

    const data = await svc.getPlayerStats(playerCode);
    if (!data) {
        throw new HttpError(404, 'unknown_player', 'Player not found.');
    }

    const topLeaderboard = await svc.getLeaderboard(1);
    const topScore = topLeaderboard[0]?.bestScore || 0;

    const briefing = await groq.analyzePreGame({
        name: data.stats.name,
        gamesPlayed: data.stats.gamesPlayed,
        highestScore: data.stats.highestScore,
        averageScore: data.stats.averageScore
    }, topScore);

    res.json(briefing);
}));

// Live ESP32 hardware telemetry and online connection status for web UI
app.get('/api/device/telemetry', wrap(async (req, res) => {
    res.json(await svc.getDeviceTelemetry(deviceIdOf(req)));
}));

app.post('/api/device/command', wrap(async (req, res) => {
    res.json(await svc.sendDeviceCommand(deviceIdOf(req, config.motorDeviceId), req.body));
}));

/* --------------------------------------------------
   ESP32 API
-------------------------------------------------- */

app.get('/api/device/session', requireDevice, wrap(async (req, res) => {
    res.json(await svc.getDeviceSession(deviceIdOf(req)));
}));

app.post('/api/hits', requireDevice, wrap(async (req, res) => {
    const result = await svc.recordHit(req.body, deviceIdOf(req));

    res.status(result.duplicate ? 200 : 201).json({
        accepted: true,
        duplicate: result.duplicate,
        points: result.points,
        totalScore: result.state.totalScore,
        totalHits: result.state.totalHits,
        speedMultiplier: result.state.speedMultiplier,
        speedBonusPercent: result.state.speedBonusPercent
    });
}));

/* --------------------------------------------------
   STATIC WEBSITE AND ERROR HANDLING
-------------------------------------------------- */

app.use(express.static(config.publicDir));

app.use('/api', (req, res, next) => {
    next(new HttpError(404, 'not_found', 'Unknown API route.'));
});

app.use((err, req, res, next) => {
    if (err instanceof HttpError) {
        return res.status(err.status).json({
            error: err.code,
            message: err.message
        });
    }

    if (err.type === 'entity.parse.failed') {
        return res.status(400).json({
            error: 'invalid_json',
            message: 'Malformed JSON.'
        });
    }

    if (err.code === 'MISSING_DATABASE_URL') {
        return res.status(503).json({
            error: 'missing_env_config',
            message: 'Set SUPABASE_URL and SUPABASE_KEY in Vercel Environment Variables and redeploy.'
        });
    }

    console.error(err);

    res.status(500).json({
        error: 'server_error',
        message: 'Something went wrong.'
    });
});

module.exports = app;
