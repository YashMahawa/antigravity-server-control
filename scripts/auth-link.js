require('dotenv').config();
const cdp = require('../src/cdp');

(async () => {
    const url = await cdp.discoverCDP();
    const conn = await cdp.connectCDP(url);

    try {
        const result = await cdp.startLoginFlow(conn);
        if (!result?.ok || !result.url) {
            const detail = result?.reason || 'unknown';
            console.error(`Could not open Google sign-in flow (${detail}).`);
            process.exit(1);
        }

        console.log(result.url);
    } finally {
        conn.close();
    }
})().catch((err) => {
    console.error(err.message);
    process.exit(1);
});
