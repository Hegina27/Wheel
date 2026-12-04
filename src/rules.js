'use strict';

/*
 * Pure game rules. Nothing in here touches the database or the network,
 * so every rule can be unit tested (see test/rules.test.js).
 */

class HttpError extends Error {
    constructor(status, code, message) {
        super(message || code);
        this.status = status;
        this.code = code;
    }
}

const CODE_RE = /^[A-Za-z0-9-]{4,24}$/;
const EVENT_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

/** Points for a target, or null if the target is not in the scoring table. */
function pointsForTarget(targetId, table) {
    const pts = table[String(targetId)];
    return Number.isInteger(pts) && pts >= 0 ? pts : null;
}

/**
 * Accuracy = hits / (hits + misses). Without miss detection hardware the
 * number of throws is unknown, so accuracy is null instead of a misleading 100%.
 */
function calcAccuracy(hits, misses, missDetection) {
    if (!missDetection) return null;
    const total = hits + misses;
    return total === 0 ? 0 : Math.round((hits / total) * 1000) / 10;
}

/**
 * Dynamic wheel spin speed multiplier.
 * Base speed is 1.0x (100%). Each successful hit increases spin speed by 10% (+0.1x).
 * Example: 0 hits = 1.0x, 1 hit = 1.1x (+10%), 2 hits = 1.2x (+20%), etc.
 */
function calcSpeedMultiplier(hits, stepPercent = 10) {
    const validHits = Math.max(0, Number.isInteger(hits) ? hits : 0);
    const multiplier = 1.0 + (validHits * (stepPercent / 100));
    return Math.round(multiplier * 100) / 100;
}

/** Validates and normalizes a hit event sent by the ESP32. Throws HttpError(400). */
function validateHitEvent(body, opts) {
    if (!body || typeof body !== 'object') {
        throw new HttpError(400, 'invalid_body', 'A JSON body is required.');
    }
    if (typeof body.sessionCode !== 'string' || !CODE_RE.test(body.sessionCode)) {
        throw new HttpError(400, 'invalid_session_code', 'sessionCode is missing or malformed.');
    }
    if (typeof body.eventId !== 'string' || !EVENT_ID_RE.test(body.eventId)) {
        throw new HttpError(400, 'invalid_event_id', 'eventId is missing or malformed.');
    }

    const type = body.type === undefined ? 'hit' : body.type;
    if (type !== 'hit' && type !== 'miss') {
        throw new HttpError(400, 'invalid_type', 'type must be "hit" or "miss".');
    }

    let targetId = null;
    if (type === 'hit') {
        targetId = body.targetId;
        if (!Number.isInteger(targetId) || pointsForTarget(targetId, opts.targets) === null) {
            throw new HttpError(400, 'unknown_target', 'targetId is not in the scoring table.');
        }
    } else if (!opts.missDetection) {
        throw new HttpError(400, 'miss_detection_disabled', 'Miss events are not enabled.');
    }

    let peak = null;
    if (body.peak !== undefined && body.peak !== null) {
        if (!Number.isInteger(body.peak) || body.peak < 0 || body.peak > 4095) {
            throw new HttpError(400, 'invalid_peak', 'peak must be an integer from 0 to 4095.');
        }
        peak = body.peak;
    }

    let deviceMs = null;
    if (body.deviceMs !== undefined && body.deviceMs !== null) {
        if (!Number.isSafeInteger(body.deviceMs) || body.deviceMs < 0) {
            throw new HttpError(400, 'invalid_device_ms', 'deviceMs must be a non-negative integer.');
        }
        deviceMs = body.deviceMs;
    }

    return { sessionCode: body.sessionCode, eventId: body.eventId, type, targetId, peak, deviceMs };
}

/**
 * Decides whether a session may accept an event right now.
 * `session` has Date objects in started_at / ends_at (as returned by pg).
 */
function checkSessionAcceptsHit(session, deviceId, nowMs) {
    if (!session) return { ok: false, status: 404, reason: 'unknown_session' };
    if (session.device_id !== deviceId) return { ok: false, status: 403, reason: 'wrong_device' };
    if (session.status !== 'active') return { ok: false, status: 409, reason: 'session_not_active' };
    if (nowMs >= session.ends_at.getTime()) return { ok: false, status: 409, reason: 'session_expired' };
    return { ok: true, offsetMs: Math.max(0, nowMs - session.started_at.getTime()) };
}

/** New totals after one event. The session row must be locked by the caller. */
function nextTotals(session, type, points, missDetection) {
    const hits = session.total_hits + (type === 'hit' ? 1 : 0);
    const misses = session.total_misses + (type === 'miss' ? 1 : 0);
    return {
        score: session.total_score + points,
        hits,
        misses,
        accuracy: calcAccuracy(hits, misses, missDetection)
    };
}

/** Structured performance summary of a finished game, for the future AI analysis. */
function summarize(rows, durationSeconds) {
    const hitRows = rows.filter(function (r) { return r.event_type === 'hit'; });
    const perTarget = {};
    const progression = [];
    let running = 0;

    rows.forEach(function (r) {
        running += r.points;
        progression.push({ offsetMs: r.offset_ms, totalScore: running });
    });
    hitRows.forEach(function (r) {
        const key = String(r.target_id);
        perTarget[key] = perTarget[key] || { hits: 0, points: 0 };
        perTarget[key].hits += 1;
        perTarget[key].points += r.points;
    });

    const gaps = [];
    for (let i = 1; i < hitRows.length; i++) gaps.push(hitRows[i].offset_ms - hitRows[i - 1].offset_ms);

    return {
        totalHits: hitRows.length,
        hitsPerMinute: Math.round((hitRows.length / (durationSeconds / 60)) * 10) / 10,
        firstHitMs: hitRows.length ? hitRows[0].offset_ms : null,
        avgIntervalMs: gaps.length ? Math.round(gaps.reduce(function (a, b) { return a + b; }, 0) / gaps.length) : null,
        longestGapMs: gaps.length ? Math.max.apply(null, gaps) : null,
        perTarget,
        scoreProgression: progression
    };
}

module.exports = {
    HttpError, CODE_RE, pointsForTarget, calcAccuracy, calcSpeedMultiplier,
    validateHitEvent, checkSessionAcceptsHit, nextTotals, summarize
};
