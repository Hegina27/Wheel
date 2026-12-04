'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    HttpError,
    CODE_RE,
    pointsForTarget,
    calcAccuracy,
    calcSpeedMultiplier,
    validateHitEvent,
    checkSessionAcceptsHit,
    nextTotals,
    summarize
} = require('../src/rules');
const scoringConfig = require('../src/scoring.config.json');

test('pointsForTarget returns points or null for unknown target', () => {
    assert.equal(pointsForTarget(1, scoringConfig.targets), 10);
    assert.equal(pointsForTarget('2', scoringConfig.targets), 20);
    assert.equal(pointsForTarget(5, scoringConfig.targets), 50);
    assert.equal(pointsForTarget(99, scoringConfig.targets), null);
    assert.equal(pointsForTarget(-1, scoringConfig.targets), null);
});

test('calcAccuracy calculates percentages correctly', () => {
    assert.equal(calcAccuracy(10, 0, false), null);
    assert.equal(calcAccuracy(0, 0, true), 0);
    assert.equal(calcAccuracy(5, 5, true), 50.0);
    assert.equal(calcAccuracy(1, 2, true), 33.3);
    assert.equal(calcAccuracy(10, 0, true), 100.0);
});

test('calcSpeedMultiplier accelerates speed by +10% per hit', () => {
    assert.equal(calcSpeedMultiplier(0), 1.0);
    assert.equal(calcSpeedMultiplier(1), 1.1);
    assert.equal(calcSpeedMultiplier(2), 1.2);
    assert.equal(calcSpeedMultiplier(5), 1.5);
    assert.equal(calcSpeedMultiplier(10), 2.0);
    assert.equal(calcSpeedMultiplier(-1), 1.0);
});

test('validateHitEvent validates properly', () => {
    const valid = {
        sessionCode: 'S-ABC123DEF4',
        eventId: 'evt_001',
        type: 'hit',
        targetId: 3,
        peak: 1024,
        deviceMs: 5000
    };

    const validated = validateHitEvent(valid, {
        targets: scoringConfig.targets,
        missDetection: false
    });

    assert.equal(validated.sessionCode, 'S-ABC123DEF4');
    assert.equal(validated.targetId, 3);
    assert.equal(validated.type, 'hit');
    assert.equal(validated.peak, 1024);

    assert.throws(
        () => validateHitEvent(null, { targets: scoringConfig.targets }),
        (err) => err instanceof HttpError && err.code === 'invalid_body'
    );

    assert.throws(
        () => validateHitEvent({ sessionCode: 'bad' }, { targets: scoringConfig.targets }),
        (err) => err instanceof HttpError && err.code === 'invalid_session_code'
    );

    assert.throws(
        () => validateHitEvent(
            { sessionCode: 'S-ABC123DEF4', eventId: 'evt_1', type: 'hit', targetId: 99 },
            { targets: scoringConfig.targets, missDetection: false }
        ),
        (err) => err instanceof HttpError && err.code === 'unknown_target'
    );
});

test('checkSessionAcceptsHit checks session acceptance', () => {
    const now = Date.now();
    const session = {
        device_id: 'board-1',
        status: 'active',
        started_at: new Date(now - 10000),
        ends_at: new Date(now + 50000)
    };

    const result = checkSessionAcceptsHit(session, 'board-1', now);
    assert.equal(result.ok, true);
    assert.ok(result.offsetMs >= 9999);

    assert.equal(checkSessionAcceptsHit(null, 'board-1', now).reason, 'unknown_session');
    assert.equal(checkSessionAcceptsHit(session, 'board-2', now).reason, 'wrong_device');

    const expired = { ...session, ends_at: new Date(now - 1000) };
    assert.equal(checkSessionAcceptsHit(expired, 'board-1', now).reason, 'session_expired');

    const completed = { ...session, status: 'completed' };
    assert.equal(checkSessionAcceptsHit(completed, 'board-1', now).reason, 'session_not_active');
});

test('nextTotals calculates new running totals', () => {
    const current = { total_score: 50, total_hits: 2, total_misses: 0 };
    const next = nextTotals(current, 'hit', 30, false);
    assert.equal(next.score, 80);
    assert.equal(next.hits, 3);
    assert.equal(next.misses, 0);
    assert.equal(next.accuracy, null);
});

test('summarize generates game performance statistics', () => {
    const rows = [
        { event_type: 'hit', target_id: 1, points: 10, offset_ms: 1000 },
        { event_type: 'hit', target_id: 2, points: 20, offset_ms: 3000 },
        { event_type: 'hit', target_id: 1, points: 10, offset_ms: 6000 }
    ];

    const summary = summarize(rows, 60);
    assert.equal(summary.totalHits, 3);
    assert.equal(summary.firstHitMs, 1000);
    assert.equal(summary.longestGapMs, 3000);
    assert.equal(summary.perTarget['1'].hits, 2);
    assert.equal(summary.perTarget['1'].points, 20);
    assert.equal(summary.scoreProgression.length, 3);
});
