'use strict';

const config = require('./src/config');

if (!config.databaseUrl && (!config.supabaseUrl || !config.supabaseKey)) {
    console.error('Set SUPABASE_URL and SUPABASE_KEY (or DATABASE_URL) in .env.');
    process.exit(1);
}
if (!config.deviceApiKey || config.deviceApiKey === 'change-me') {
    console.error('Set DEVICE_API_KEY or SUPABASE_KEY in .env.');
    process.exit(1);
}

const app = require('./src/app');
const svc = require('./src/sessions');

app.listen(config.port, '0.0.0.0', async () => {
    console.log('Wheels of Wins backend listening on port ' + config.port);
    try {
        await svc.recover();
    } catch (err) {
        console.error('Startup recovery skipped/failed:', err.message);
    }
    // safety net: closes any session whose deadline has passed even if its timer was lost
    setInterval(() => svc.finalizeExpired().catch((err) => console.error(err.message)), 2000);
});
