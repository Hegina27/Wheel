'use strict';

const config = require('./config');

function getOrigin() {
    if (!config.supabaseUrl || !config.supabaseKey) return null;
    try {
        return new URL(config.supabaseUrl).origin;
    } catch {
        return null;
    }
}

function isConfigured() {
    return !!getOrigin();
}

function isMissingTableError(err) {
    if (!err) return false;
    return err.code === 'PGRST205' || err.code === '42P01';
}

async function request(table, { method = 'GET', query = '', body, prefer = [] } = {}) {
    const origin = getOrigin();
    if (!origin) {
        const err = new Error('SUPABASE_URL and SUPABASE_KEY are not configured.');
        err.code = 'MISSING_SUPABASE_CONFIG';
        throw err;
    }

    const url = `${origin}/rest/v1/${table}${query ? '?' + query : ''}`;
    const headers = {
        apikey: config.supabaseKey,
        Authorization: 'Bearer ' + config.supabaseKey,
        'Content-Type': 'application/json'
    };

    if (prefer.length > 0) {
        headers.Prefer = prefer.join(',');
    }

    const res = await fetch(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined
    });

    const text = await res.text();
    let parsed = null;
    if (text) {
        try {
            parsed = JSON.parse(text);
        } catch {
            parsed = text;
        }
    }

    if (!res.ok) {
        const msg = (parsed && parsed.message) || `Supabase REST ${method} ${table} failed (${res.status})`;
        const err = new Error(msg);
        err.status = res.status;
        err.code = (parsed && parsed.code) || `HTTP_${res.status}`;
        err.details = parsed && parsed.details;
        throw err;
    }

    return parsed;
}

function select(table, query = '') {
    return request(table, { method: 'GET', query });
}

/** Explicitly fetches at most one row filtered by primary id (prevents PGRST116 errors). */
async function selectById(table, id, selectExpr = '*') {
    const rows = await select(
        table,
        `id=eq.${encodeURIComponent(id)}&select=${selectExpr}&limit=1`
    );
    return Array.isArray(rows) ? (rows[0] || null) : null;
}

function insert(table, row, { onConflict, ignoreDuplicates = false } = {}) {
    const prefer = [];
    if (ignoreDuplicates) prefer.push('resolution=ignore-duplicates');
    prefer.push('return=representation');

    const query = onConflict ? 'on_conflict=' + encodeURIComponent(onConflict) : '';
    return request(table, { method: 'POST', query, body: row, prefer });
}

function update(table, filterQuery, patch) {
    return request(table, {
        method: 'PATCH',
        query: filterQuery,
        body: patch,
        prefer: ['return=representation']
    });
}

function upsert(table, row, onConflict) {
    const query = onConflict ? 'on_conflict=' + encodeURIComponent(onConflict) : '';
    return request(table, {
        method: 'POST',
        query,
        body: row,
        prefer: ['resolution=merge-duplicates', 'return=representation']
    });
}

async function checkTables(tables) {
    const missing = [];
    for (const table of tables) {
        try {
            await select(table, 'select=id&limit=1');
        } catch (err) {
            if (isMissingTableError(err)) {
                missing.push(table);
            } else {
                throw err;
            }
        }
    }
    return missing;
}

module.exports = {
    isConfigured,
    isMissingTableError,
    request,
    select,
    selectById,
    insert,
    update,
    upsert,
    checkTables
};
