
'use strict';

require('dotenv').config();
const path = require('path');
const scoring = require('./scoring.config.json');

const int = (value, fallback) => {
    const n = parseInt(value, 10);
    return Number.isFinite(n) ? n : fallback;
};

module.exports = {
    port: int(process.env.PORT, 3000),
    databaseUrl: process.env.DATABASE_URL || '',
    supabaseUrl: process.env.SUPABASE_URL || '',
    supabaseKey: process.env.SUPABASE_KEY || '',
    deviceApiKey: process.env.DEVICE_API_KEY || process.env.SUPABASE_KEY || '',
    defaultDeviceId: process.env.DEFAULT_DEVICE_ID || 'esp32-devkit-1',
    motorDeviceId: process.env.MOTOR_DEVICE_ID || 'esp32-devkit-2',
    gameDurationSeconds: int(process.env.GAME_DURATION_SECONDS, 60),
    missDetection: process.env.MISS_DETECTION === 'true',
    corsOrigin: process.env.CORS_ORIGIN || '',
    publicDir: path.resolve(__dirname, '..', 'public'),
    groqApiKey: process.env.GROQ_API_KEY || '',
    groqModel: process.env.GROQ_MODEL || 'openai/gpt-oss-120b',
    scoring
};

