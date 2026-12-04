'use strict';
const { Pool, types } = require('pg');
const config = require('./config');

// pg returns bigint and numeric as strings by default; the values here are small enough for numbers
types.setTypeParser(20, (v) => Number(v));       // int8 / bigint
types.setTypeParser(1700, (v) => parseFloat(v)); // numeric

function buildPoolConfig(rawUrl) {
    if (!rawUrl) return null;

    try {
        const u = new URL(rawUrl);
        return {
            host: u.hostname,
            port: parseInt(u.port, 10) || 5432,
            user: decodeURIComponent(u.username || ''),
            password: decodeURIComponent(u.password || ''),
            database: (u.pathname || '/postgres').replace(/^\//, '') || 'postgres',
            ssl: { rejectUnauthorized: false }, // Supabase requires TLS; avoids ?sslmode=require override
            max: 5,
            idleTimeoutMillis: 30000,
            connectionTimeoutMillis: 5000
        };
    } catch {
        return {
            connectionString: rawUrl,
            ssl: { rejectUnauthorized: false },
            max: 5,
            idleTimeoutMillis: 30000,
            connectionTimeoutMillis: 5000
        };
    }
}

const poolCfg = buildPoolConfig(config.databaseUrl);
const pool = poolCfg ? new Pool(poolCfg) : { end: async () => {} };

if (poolCfg) {
    pool.on('error', (err) => console.error('Idle database client error:', err.message));
}

function hasPostgres() {
    return !!poolCfg;
}

function assertDatabaseConfigured() {
    if (!poolCfg) {
        const err = new Error('DATABASE_URL environment variable is not configured.');
        err.code = 'MISSING_DATABASE_URL';
        throw err;
    }
}

/** Runs fn(client) inside a transaction. Commits on success, rolls back on any error. */
async function tx(fn) {
    assertDatabaseConfigured();
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
    } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
    } finally {
        client.release();
    }
}

async function query(text, params) {
    assertDatabaseConfigured();
    return pool.query(text, params);
}

module.exports = { pool, tx, query, hasPostgres };
