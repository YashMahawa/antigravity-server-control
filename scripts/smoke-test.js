require('dotenv').config();
const cdp = require('../src/cdp');

(async () => {
    const url = await cdp.discoverCDP();
    const conn = await cdp.connectCDP(url);

    try {
        const busy = await cdp.isGenerating(conn);
        const models = await cdp.listModels(conn);
        console.log(JSON.stringify({
            busy,
            modelCount: Array.isArray(models) ? models.length : 0,
            models: models || [],
        }, null, 2));
    } finally {
        conn.close();
    }
})().catch((err) => {
    console.error(err.message);
    process.exit(1);
});
