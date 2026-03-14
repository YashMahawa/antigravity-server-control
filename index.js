/**
 * index.js — Antigravity Server Control Bot
 * Telegram bot that lets you fully control a remote Antigravity IDE instance
 * via Telegram, with no API interception (CDP-only, ToS compliant).
 */

require('dotenv').config();
const { Telegraf, Markup } = require('telegraf');
const { exec, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const https = require('https');
const os = require('os');
const util = require('util');

const execAsync = util.promisify(exec);
const cdp = require('./src/cdp');

// ---------------------------------------------------------------------------
// Config & Validation
// ---------------------------------------------------------------------------
const BOT_DIR = __dirname;
const DEFAULT_WORKSPACE_ROOT = path.dirname(BOT_DIR);
const DEFAULT_INSTANCE_NAME = path.basename(DEFAULT_WORKSPACE_ROOT)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'default';
const BOT_TOKEN = process.env.BOT_TOKEN;
const AUTHORIZED_CHAT_ID = process.env.AUTHORIZED_CHAT_ID?.toString();
const AUTHORIZED_WORKSPACE_ROOT = path.resolve(process.env.AUTHORIZED_WORKSPACE_ROOT || DEFAULT_WORKSPACE_ROOT);
const SERVICE_PREFIX = process.env.SERVICE_PREFIX || `agsc-${DEFAULT_INSTANCE_NAME}`;
const IDE_SERVICE = `${SERVICE_PREFIX}-ide`;
const AG_USER_DATA_DIR = path.resolve(process.env.AG_USER_DATA_DIR || path.join(AUTHORIZED_WORKSPACE_ROOT, '.antigravity-server-data'));
const AG_EXTERNAL_OPEN_CAPTURE_FILE = path.resolve(process.env.AG_EXTERNAL_OPEN_CAPTURE_FILE || path.join(AG_USER_DATA_DIR, 'external-open.jsonl'));
const AUTO_ALLOW_DEFAULT = /^(1|true|yes|on)$/i.test(String(process.env.AUTO_ALLOW || '').trim());

function resolveExecutable(cmd, extraCandidates = []) {
    const pathHit = spawnSync('bash', ['-lc', `command -v ${cmd}`], { encoding: 'utf8' });
    const candidates = [];
    if (pathHit.status === 0 && pathHit.stdout.trim()) candidates.push(pathHit.stdout.trim());
    candidates.push(...extraCandidates);
    return candidates.find(candidate => candidate && fs.existsSync(candidate)) || null;
}

const AG_BIN = process.env.AG_BIN
    ? path.resolve(process.env.AG_BIN)
    : resolveExecutable('antigravity', [
        path.join(os.homedir(), 'Antigravity', 'antigravity'),
        path.join(os.homedir(), '.local', 'bin', 'antigravity'),
    ]);

if (!BOT_TOKEN) { console.error('❌ BOT_TOKEN is not set in .env'); process.exit(1); }
if (!AUTHORIZED_CHAT_ID) { console.error('❌ AUTHORIZED_CHAT_ID is not set in .env'); process.exit(1); }
console.log(`🔒 Workspace locked to: ${AUTHORIZED_WORKSPACE_ROOT}`);
if (!fs.existsSync(AUTHORIZED_WORKSPACE_ROOT)) {
    fs.mkdirSync(AUTHORIZED_WORKSPACE_ROOT, { recursive: true });
}

const bot = new Telegraf(BOT_TOKEN);

// Logging middleware
bot.use(async (ctx, next) => {
    const from = ctx.from?.username || ctx.from?.id || 'unknown';
    const text = ctx.message?.text || (ctx.callbackQuery ? `callback: ${ctx.callbackQuery.data}` : 'other');
    console.log(`[Bot] Request from ${from}: ${text}`);
    return next();
});

// ---------------------------------------------------------------------------
// Helper: validate that a path is inside the workspace root (security)
// ---------------------------------------------------------------------------
function isPathAllowed(targetPath) {
    const resolved = path.resolve(targetPath);
    return resolved === AUTHORIZED_WORKSPACE_ROOT ||
           resolved.startsWith(AUTHORIZED_WORKSPACE_ROOT + path.sep);
}

function resolveWorkspacePath(inputPath) {
    if (!inputPath) return AUTHORIZED_WORKSPACE_ROOT;
    return path.isAbsolute(inputPath)
        ? path.resolve(inputPath)
        : path.resolve(AUTHORIZED_WORKSPACE_ROOT, inputPath);
}

function quoteSystemdArg(value) {
    return `"${String(value).replace(/(["\\$`])/g, '\\$1')}"`;
}

function hasUserSystemd() {
    return fs.existsSync(path.join(os.homedir(), '.config/systemd/user'));
}

// Bot Init
// ---------------------------------------------------------------------------
// (Middleware already added above)

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
const state = {
    autoAllow: AUTO_ALLOW_DEFAULT,
    isWatching: false,
};

// ---------------------------------------------------------------------------
// Known single-word commands for smart routing (no slash needed)
// ---------------------------------------------------------------------------
const COMMAND_MAP = {
    'stop': 'stop', 'status': 'status', 'new': 'new',
    'screen': 'screen', 'screenshot': 'screen',
    'help': 'help', 'models': 'models', 'login': 'login',
    'conversation': 'conversation', 'history': 'conversation',
    'auto': 'auto', 'shutdown': 'shutdown', 'restart': 'restart',
};

// ---------------------------------------------------------------------------
// Auth middleware — ONLY your chat ID can use the bot
// ---------------------------------------------------------------------------
bot.use((ctx, next) => {
    const fromId = ctx.chat?.id?.toString();
    if (fromId !== AUTHORIZED_CHAT_ID) {
        console.log(`[BLOCKED] Unauthorized request from chat_id: ${fromId}`);
        return;
    }
    return next();
});

// ---------------------------------------------------------------------------
// Helper: get a fresh CDP connection (always fresh to avoid stale WS)
// ---------------------------------------------------------------------------
async function getConnection() {
    const url = await cdp.discoverCDP();
    return await cdp.connectCDP(url);
}

// ---------------------------------------------------------------------------
// Helper: safely close a CDP connection
// ---------------------------------------------------------------------------
function safeClose(conn) {
    try { conn?.close?.(); } catch (_) {}
}

function readCapturedExternalUrl(sinceMs = 0) {
    try {
        if (!fs.existsSync(AG_EXTERNAL_OPEN_CAPTURE_FILE)) return null;
        const lines = fs.readFileSync(AG_EXTERNAL_OPEN_CAPTURE_FILE, 'utf8')
            .split('\n')
            .map(line => line.trim())
            .filter(Boolean);

        for (let i = lines.length - 1; i >= 0; i--) {
            const entry = JSON.parse(lines[i]);
            const tsMs = Number(entry.ts || 0) * 1000;
            const target = String(entry.target || '');
            if (tsMs < sinceMs) continue;
            if (!/^https?:\/\//i.test(target)) continue;
            if (/127\.0\.0\.1|localhost/i.test(target)) continue;
            return target;
        }
    } catch (_) {}
    return null;
}

function parseLoginUrlDetails(loginUrl) {
    try {
        const parsed = new URL(loginUrl);
        const redirectUri = parsed.searchParams.get('redirect_uri');
        const redirect = redirectUri ? new URL(redirectUri) : null;
        return {
            host: parsed.hostname,
            redirectHost: redirect ? redirect.hostname : null,
            redirectPort: redirect ? redirect.port : null,
        };
    } catch (_) {
        return {
            host: null,
            redirectHost: null,
            redirectPort: null,
        };
    }
}

function appendExternalOpenCapture(target, tool = 'telegram-auth') {
    if (!target || !AG_EXTERNAL_OPEN_CAPTURE_FILE) return false;
    const payload = {
        ts: Math.floor(Date.now() / 1000),
        tool,
        target,
    };
    fs.mkdirSync(path.dirname(AG_EXTERNAL_OPEN_CAPTURE_FILE), { recursive: true });
    fs.appendFileSync(AG_EXTERNAL_OPEN_CAPTURE_FILE, `${JSON.stringify(payload)}\n`, 'utf8');
    return true;
}

function escHtml(str) {
    return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// ---------------------------------------------------------------------------
// Auto-allow polling loop (runs while agent is active)
// ---------------------------------------------------------------------------
let autoAllowInterval = null;
let idleAutoAllowInterval = null;
let lastAutoApprovalNotice = { label: '', at: 0 };

function startAutoAllowWatcher(conn) {
    if (autoAllowInterval) return;
    autoAllowInterval = setInterval(async () => {
        if (!state.autoAllow) return;
        try {
            const prompt = await cdp.detectPendingPrompts(conn);
            if (prompt?.found) {
                await cdp.clickAllow(conn);
                await bot.telegram.sendMessage(AUTHORIZED_CHAT_ID,
                    `🤖 <b>Auto-Approved:</b> <i>${escHtml(prompt.label)}</i>`,
                    { parse_mode: 'HTML' }
                );
            }
        } catch (_) {}
    }, 3000);
}

function stopAutoAllowWatcher() {
    if (autoAllowInterval) { clearInterval(autoAllowInterval); autoAllowInterval = null; }
}

function startIdleAutoAllowWatcher() {
    if (idleAutoAllowInterval) return;
    idleAutoAllowInterval = setInterval(async () => {
        if (!state.autoAllow || state.isWatching) return;

        let conn;
        try {
            conn = await getConnection();
            const prompt = await cdp.detectPendingPrompts(conn);
            if (!prompt?.found) return;

            const clicked = await cdp.clickAllow(conn);
            if (!clicked?.ok) return;

            const now = Date.now();
            const label = String(prompt.label || 'Unknown action');
            if (label !== lastAutoApprovalNotice.label || now - lastAutoApprovalNotice.at > 7000) {
                lastAutoApprovalNotice = { label, at: now };
                await bot.telegram.sendMessage(
                    AUTHORIZED_CHAT_ID,
                    `🤖 <b>Auto-Approved:</b> <i>${escHtml(label)}</i>`,
                    { parse_mode: 'HTML' }
                );
            }
        } catch (_) {
        } finally {
            safeClose(conn);
        }
    }, 4000);
}

async function runFinalAutoApproveSweep(conn) {
    for (let i = 0; i < 6; i++) {
        try {
            const prompt = await cdp.detectPendingPrompts(conn);
            if (prompt?.found) {
                const clicked = await cdp.clickAllow(conn);
                if (clicked?.ok) {
                    await bot.telegram.sendMessage(
                        AUTHORIZED_CHAT_ID,
                        `🤖 <b>Auto-Approved:</b> <i>${escHtml(prompt.label)}</i>`,
                        { parse_mode: 'HTML' }
                    );
                }
            }
        } catch (_) {}
        await new Promise(resolve => setTimeout(resolve, 500));
    }
}

// ---------------------------------------------------------------------------
// /help
// ---------------------------------------------------------------------------
const HELP_TEXT = `🛰 <b>Antigravity Server Control</b>

<b>📤 Sending Prompts</b>
Just type any message — it goes to the AI.
Single-word commands work without <code>/</code> (e.g. just type <code>stop</code>).

<b>🤖 AI Control</b>
<code>/stop</code> — Stop current AI generation
<code>/new</code> — Start a fresh conversation
<code>/status</code> — Check if AI is idle or running
<code>/login</code> — Open Google sign-in and return the login URL
<code>/auth &lt;antigravity://...&gt;</code> — Inject OAuth callback URL into running IDE
<code>/open &lt;dir&gt;</code> — Open a folder in the IDE
<code>/conversation</code> — Show full chat history

<b>🔴 Server Control</b>
<code>/shutdown</code> — Stop all services (with confirmation)
<code>/restart</code> — Restart all services (with confirmation)

<b>🖼 Visual</b>
<code>/screen</code> — Headless screenshot via CDP (works on servers!)

<b>🔀 Model Switching</b>
<code>/models</code> — List models (fetched live from IDE)

<b>🔐 Approval Mode</b>
<code>/auto on</code> — Auto-approve all Allow/Run prompts
<code>/auto off</code> — Manual: buttons appear for each prompt
<code>/auto</code> — Show current mode`;

bot.command('help', ctx => ctx.reply(HELP_TEXT, { parse_mode: 'HTML' }));

// ---------------------------------------------------------------------------
// /status
// ---------------------------------------------------------------------------

bot.command('auth', async ctx => {
    const url = ctx.message.text.split(' ').slice(1).join(' ').trim();
    if (!url || !url.startsWith('antigravity://')) {
        return ctx.reply('❌ Please provide the full antigravity:// URL\nUsage: /auth antigravity://...');
    }

    let conn;
    try {
        const wroteCapture = appendExternalOpenCapture(url, 'telegram-auth');

        conn = await getConnection();
        const injectResult = await cdp.injectExternalUri(conn, url);
        await new Promise(resolve => setTimeout(resolve, 1500));
        const authenticated = await cdp.isAuthenticated(conn);
        safeClose(conn);

        if (authenticated) {
            return ctx.reply('✅ Authentication callback accepted by IDE. You should now be signed in.');
        }

        const parts = [];
        if (wroteCapture) parts.push('capture-file written');
        if (injectResult?.ok) parts.push(`runtime injection: ${injectResult.via || 'ok'}`);
        else parts.push(`runtime injection failed: ${injectResult?.reason || 'unknown'}`);

        return ctx.reply(
            `⚠️ Callback sent but login is not confirmed yet.\n${parts.join(' | ')}\n\nRun /screen to verify UI state, then retry /auth if needed.`,
        );
    } catch (e) {
        safeClose(conn);
        ctx.reply('Error: ' + e.message);
    }
});

bot.command('status', async ctx => {
    let conn;
    try {
        conn = await getConnection();
        const busy = await cdp.isGenerating(conn);
        safeClose(conn);
        const autoMode = state.autoAllow ? ' | Auto-Allow: ✅ ON' : ' | Auto-Allow: 🔒 OFF';
        ctx.reply(
            busy
                ? `⏳ Agent is currently <b>running</b>${autoMode}`
                : `✅ Agent is <b>idle</b> and ready${autoMode}`,
            { parse_mode: 'HTML' }
        );
    } catch (err) {
        safeClose(conn);
        ctx.reply(`❌ <b>Connection Error:</b> ${escHtml(err.message)}\n\nIs Antigravity running with <code>--remote-debugging-port=${process.env.CDP_PORT || 7800}</code>?`, { parse_mode: 'HTML' });
    }
});

// ---------------------------------------------------------------------------
// /login
// ---------------------------------------------------------------------------
bot.command('login', async ctx => {
    console.log(`[Bot] /login command triggered by ${ctx.from?.username || ctx.from?.id}`);
    let conn;
    try {
        await ctx.reply('🔐 Opening Google sign-in...');
        const startedAt = Date.now();
        conn = await getConnection();
        const loginFlowPromise = cdp.startLoginFlow(conn)
            .then((res) => ({ kind: 'flow', res }))
            .catch((err) => ({ kind: 'flow', res: { ok: false, reason: err.message } }));

        const capturePromise = (async () => {
            for (let i = 0; i < 80; i++) {
                const url = readCapturedExternalUrl(startedAt);
                if (url) return { kind: 'capture', url };
                await new Promise(r => setTimeout(r, 500));
            }
            return { kind: 'capture-timeout' };
        })();

        const first = await Promise.race([loginFlowPromise, capturePromise]);
        let result = null;
        let capturedUrl = null;

        if (first.kind === 'capture') {
            capturedUrl = first.url;
            const maybeFlow = await Promise.race([
                loginFlowPromise,
                new Promise(resolve => setTimeout(() => resolve(null), 1500)),
            ]);
            if (maybeFlow?.kind === 'flow') result = maybeFlow.res;
        } else if (first.kind === 'flow') {
            result = first.res;
            capturedUrl = readCapturedExternalUrl(startedAt);
            if (!capturedUrl) {
                for (let i = 0; i < 4; i++) {
                    await new Promise(r => setTimeout(r, 500));
                    capturedUrl = readCapturedExternalUrl(startedAt);
                    if (capturedUrl) break;
                }
            }
        } else {
            const flowDone = await loginFlowPromise;
            result = flowDone.res;
            capturedUrl = readCapturedExternalUrl(startedAt);
        }

        safeClose(conn);

        if (!capturedUrl) capturedUrl = readCapturedExternalUrl(startedAt);
        const loginUrl = capturedUrl || result?.url || null;

        if (loginUrl) {
            const loginDetails = parseLoginUrlDetails(loginUrl);
            const isExternalUrl = /^https?:\/\//i.test(loginUrl) && !/^(127\.0\.0\.1|localhost)$/i.test(loginDetails.host || '');
            if (!isExternalUrl && !capturedUrl) {
                return ctx.reply(
                    `⚠️ Antigravity opened a non-portable auth URL:\n<code>${escHtml(loginUrl)}</code>\n\nThis usually means the sign-in flow still depends on the server-local browser state. Use <code>/screen</code> to inspect the current page and retry after the Google button is visible.`,
                    { parse_mode: 'HTML' }
                );
            }

            const needsTunnel = /^(127\.0\.0\.1|localhost)$/i.test(loginDetails.redirectHost || '') && loginDetails.redirectPort;
            const tunnelInstructions = needsTunnel
                ? `\n\n<b>Before opening the link on your laptop</b>\nRun an SSH tunnel from your laptop to the server:\n<code>ssh -L ${loginDetails.redirectPort}:localhost:${loginDetails.redirectPort} your-server</code>\nThen keep that terminal open while you finish Google sign-in.`
                : '';

            return ctx.reply(
                `🔗 <b>Open this URL on your laptop to sign in:</b>\n<code>${escHtml(loginUrl)}</code>${tunnelInstructions}\n\n<b>Laptop steps</b>\n1. Open the link in a normal browser on your laptop.\n2. Sign in with the Google account you want to use for Antigravity.\n3. Complete consent if Google asks for it.\n4. Wait until the browser says the login is complete or you are redirected.\n5. Return to Telegram and run <code>/status</code> or send a prompt.\n\nIf login does not finish, run <code>/screen</code> to inspect the server-side UI and then retry <code>/login</code>.`,
                { parse_mode: 'HTML' }
            );
        }

        return ctx.reply(
            `⚠️ Could not produce a Google sign-in URL automatically.\nReason: <code>${escHtml(result?.reason || 'unknown')}</code>\nTry <code>/screen</code> to inspect the current login UI.`,
            { parse_mode: 'HTML' }
        );
    } catch (err) {
        safeClose(conn);
        ctx.reply(`❌ Login failed: ${escHtml(err.message)}`, { parse_mode: 'HTML' });
    }
});

// ---------------------------------------------------------------------------
// /stop
// ---------------------------------------------------------------------------
bot.command('stop', async ctx => {
    let conn;
    try {
        conn = await getConnection();
        const res = await cdp.stopGeneration(conn);
        safeClose(conn);
        if (res?.ok) ctx.reply('⏹️ Generation stopped.');
        else ctx.reply('ℹ️ No active generation to stop.');
    } catch (err) {
        safeClose(conn);
        ctx.reply(`❌ Error: ${escHtml(err.message)}`, { parse_mode: 'HTML' });
    }
});

// ---------------------------------------------------------------------------
// /new
// ---------------------------------------------------------------------------
bot.command('new', async ctx => {
    let conn;
    try {
        conn = await getConnection();
        await cdp.startNewChat(conn);
        safeClose(conn);
        ctx.reply('🆕 New chat session started!');
    } catch (err) {
        safeClose(conn);
        ctx.reply(`❌ Error: ${escHtml(err.message)}`, { parse_mode: 'HTML' });
    }
});

// ---------------------------------------------------------------------------
// /open <path> — Opens a folder by restarting the IDE service with new path
// ---------------------------------------------------------------------------
bot.command('open', async ctx => {
    const pathArg = ctx.message.text.split(' ').slice(1).join(' ').trim();
    if (!pathArg) return ctx.reply(
        'Usage: <code>/open project-name</code>\nRelative paths open inside the configured workspace root.',
        { parse_mode: 'HTML' }
    );

    const resolved = resolveWorkspacePath(pathArg);

    if (!isPathAllowed(resolved)) {
        return ctx.reply(
            `🚫 <b>Access Denied</b>\n\nYou can only open folders inside:\n<code>${escHtml(AUTHORIZED_WORKSPACE_ROOT)}</code>\n\nRequested: <code>${escHtml(resolved)}</code>`,
            { parse_mode: 'HTML' }
        );
    }

    if (!fs.existsSync(resolved)) {
        fs.mkdirSync(resolved, { recursive: true });
        await ctx.reply(`📁 Created: <code>${escHtml(resolved)}</code>`, { parse_mode: 'HTML' });
    }

    await ctx.reply(`📂 Opening <code>${escHtml(resolved)}</code> — restarting IDE service...`, { parse_mode: 'HTML' });

    try {
        let conn;
        try {
            conn = await getConnection();
            const openResult = await cdp.openFolder(conn, resolved);
            safeClose(conn);
            if (openResult?.ok) {
                return await ctx.reply(`✅ Opened <code>${escHtml(resolved)}</code> in the current Antigravity window.`, { parse_mode: 'HTML' });
            }
        } catch (_) {
            safeClose(conn);
        }

        const overrideDir = path.join(os.homedir(), '.config/systemd/user', `${IDE_SERVICE}.service.d`);
        const overridePath = `${overrideDir}/workspace.conf`;

        if (hasUserSystemd()) {
            fs.mkdirSync(overrideDir, { recursive: true });
            if (!AG_BIN) {
                throw new Error('AG_BIN is not configured. Run setup.sh or set AG_BIN in .env.');
            }
            const cdpPort = process.env.CDP_PORT || '7800';

            fs.writeFileSync(overridePath,
                `[Service]\nExecStart=\nExecStart=${quoteSystemdArg(AG_BIN)} ${quoteSystemdArg(resolved)} --remote-debugging-port=${cdpPort} --no-sandbox --user-data-dir=${quoteSystemdArg(AG_USER_DATA_DIR)} --disable-workspace-trust\n`
            );

            await execAsync('systemctl --user daemon-reload');
            await execAsync(`systemctl --user restart ${IDE_SERVICE}`);
            return await ctx.reply('✅ IDE restarted with new folder. Use <code>/status</code> to verify.', { parse_mode: 'HTML' });
        }

        await ctx.reply(`📁 <b>Workspace Changed to:</b> <code>${escHtml(resolved)}</code>\n\nRestart your IDE process so the new workspace is used.`, { parse_mode: 'HTML' });
    } catch (err) {
        ctx.reply(`⚠️ Could not switch automatically: <code>${escHtml(err.message)}</code>`, { parse_mode: 'HTML' });
    }
});

// ---------------------------------------------------------------------------
// /models
// ---------------------------------------------------------------------------
bot.command('models', async ctx => {
    await ctx.reply('🔍 Fetching models from Antigravity...');
    let conn;
    try {
        conn = await getConnection();
        const models = await cdp.listModels(conn);
        safeClose(conn);
        if (!models || models.length === 0) {
            return ctx.reply('❌ Could not detect models. Make sure a conversation is open in the IDE (Antigravity), then try again.');
        }
        
        // Create buttons (limited to avoid too many buttons in one message)
        const buttons = models.slice(0, 10).map(m => [Markup.button.callback(m, `selectModel:${m.slice(0, 30)}`)]);
        
        ctx.reply(`🤖 <b>Available Models:</b>\nSelect a model below to switch.`, { 
            parse_mode: 'HTML',
            ...Markup.inlineKeyboard(buttons)
        });
    } catch (err) {
        safeClose(conn);
        ctx.reply(`❌ Error: ${escHtml(err.message)}`, { parse_mode: 'HTML' });
    }
});

// ---------------------------------------------------------------------------
// /shutdown — Stop all services (with confirmation)
// ---------------------------------------------------------------------------
bot.command('shutdown', async ctx => {
    await ctx.reply(
        '⚠️ <b>Shut down everything?</b>\nThis stops the bot, IDE, and Xvfb on the server.',
        {
            parse_mode: 'HTML',
            ...Markup.inlineKeyboard([
                Markup.button.callback('🛑 Yes, shut down', 'confirm_shutdown'),
                Markup.button.callback('❌ Cancel', 'cancel_action'),
            ])
        }
    );
});

// ---------------------------------------------------------------------------
// /restart — Restart all services (with confirmation)
// ---------------------------------------------------------------------------
bot.command('restart', async ctx => {
    await ctx.reply(
        '🔄 <b>Restart all services?</b>\nYou\'ll receive a new startup message in ~20 seconds.',
        {
            parse_mode: 'HTML',
            ...Markup.inlineKeyboard([
                Markup.button.callback('🔄 Yes, restart', 'confirm_restart'),
                Markup.button.callback('❌ Cancel', 'cancel_action'),
            ])
        }
    );
});

// ---------------------------------------------------------------------------
// /screen — Headless CDP screenshot
// ---------------------------------------------------------------------------
bot.command(['screen', 'screenshot'], async ctx => {
    const msg = await ctx.reply('📸 Capturing screenshot via CDP...');
    let conn;
    try {
        conn = await getConnection();
        const buf = await cdp.takeScreenshot(conn);
        safeClose(conn);
        await ctx.replyWithPhoto({ source: buf }, { caption: `Antigravity IDE — ${new Date().toLocaleTimeString()}` });
    } catch (err) {
        safeClose(conn);
        ctx.reply(`❌ Screenshot failed: ${escHtml(err.message)}`, { parse_mode: 'HTML' });
    }
});

// ---------------------------------------------------------------------------
// /auto — Toggle auto-allow mode
// ---------------------------------------------------------------------------
bot.command('auto', async ctx => {
    const arg = ctx.message.text.split(' ')[1]?.toLowerCase();
    if (arg === 'on') {
        state.autoAllow = true;
        ctx.reply('🤖 <b>Auto-Allow ON</b>\nAll "Allow" and "Run Code" prompts will be auto-approved.', { parse_mode: 'HTML' });
    } else if (arg === 'off') {
        state.autoAllow = false;
        ctx.reply('🔐 <b>Auto-Allow OFF</b>\nYou\'ll receive Approve/Reject buttons for each prompt.', { parse_mode: 'HTML' });
    } else {
        const status = state.autoAllow ? '✅ ON' : '🔒 OFF';
        ctx.reply(`Auto-Allow is currently: <b>${status}</b>\nUse <code>/auto on</code> or <code>/auto off</code>.`, { parse_mode: 'HTML' });
    }
});

// ---------------------------------------------------------------------------
// /conversation — Full chat history
// ---------------------------------------------------------------------------
bot.command(['conversation', 'history'], async ctx => {
    let conn;
    try {
        conn = await getConnection();
        const messages = await cdp.getConversation(conn);
        safeClose(conn);
        if (!messages || messages.length === 0) return ctx.reply('No conversation history found.');
        const combined = messages.join('\n─────────────\n');
        for (let i = 0; i < combined.length; i += 3800) {
            await ctx.reply(combined.slice(i, i + 3800));
        }
    } catch (err) {
        safeClose(conn);
        ctx.reply(`❌ Error: ${escHtml(err.message)}`, { parse_mode: 'HTML' });
    }
});

// ---------------------------------------------------------------------------
// Callback query handler for inline keyboard buttons
// ---------------------------------------------------------------------------
bot.on('callback_query', async (ctx) => {
    const data = ctx.callbackQuery.data;
    await ctx.answerCbQuery();

    if (data === 'view_response') {
        let conn;
        try {
            conn = await getConnection();
            const text = await cdp.getLastResponse(conn);
            safeClose(conn);
            if (!text) {
                return ctx.reply('ℹ️ No response text found.');
            }
            const chunkSize = 3800;
            for (let i = 0; i < text.length; i += chunkSize) {
                await ctx.reply(text.slice(i, i + chunkSize));
            }
        } catch (err) {
            safeClose(conn);
            ctx.reply(`❌ Error: ${escHtml(err.message)}`, { parse_mode: 'HTML' });
        }

    } else if (data.startsWith('selectModel:')) {
        const modelSearch = data.split(':')[1];
        let conn;
        try {
            await ctx.reply(`🔄 Switching to: <b>${escHtml(modelSearch)}</b>...`, { parse_mode: 'HTML' });
            conn = await getConnection();
            const res = await cdp.selectModel(conn, modelSearch);
            safeClose(conn);
            if (res?.ok) await ctx.reply(`✅ Successfully switched to <b>${escHtml(res.selected)}</b>.`, { parse_mode: 'HTML' });
            else await ctx.reply(`❌ Failed to switch to <b>${escHtml(modelSearch)}</b>. Reason: <code>${res?.reason || 'unknown'}</code>`, { parse_mode: 'HTML' });
        } catch (err) {
            safeClose(conn);
            await ctx.reply(`❌ Error switching model: ${escHtml(err.message)}`, { parse_mode: 'HTML' });
        }

    } else if (data === 'view_screenshot') {
        let conn;
        try {
            await ctx.reply('📸 Taking screenshot...');
            conn = await getConnection();
            const buf = await cdp.takeScreenshot(conn);
            safeClose(conn);
            await ctx.replyWithPhoto({ source: buf }, { caption: `Antigravity IDE — ${new Date().toLocaleTimeString()}` });
        } catch (err) {
            safeClose(conn);
            ctx.reply(`❌ Screenshot failed: ${escHtml(err.message)}`, { parse_mode: 'HTML' });
        }

    } else if (data === 'view_diff') {
        // Take a screenshot — Antigravity shows diffs inline in chat after edits
        let conn;
        try {
            await ctx.reply('🔍 Capturing diff view...');
            conn = await getConnection();
            const buf = await cdp.takeScreenshot(conn);
            safeClose(conn);
            await ctx.replyWithPhoto({ source: buf }, { caption: '🔍 Diff view — pinch to zoom on mobile' });
        } catch (err) {
            safeClose(conn);
            ctx.reply(`❌ Screenshot failed: ${escHtml(err.message)}`, { parse_mode: 'HTML' });
        }

    } else if (data === 'approve_action') {
        let conn;
        try {
            conn = await getConnection();
            const res = await cdp.clickAllow(conn);
            safeClose(conn);
            await ctx.reply(res?.ok ? '✅ Approved.' : '⚠️ No approval dialog found (may have already been dismissed).');
        } catch (err) {
            safeClose(conn);
            await ctx.reply(`❌ Failed to approve: ${escHtml(err.message)}`, { parse_mode: 'HTML' });
        }

    } else if (data === 'reject_action') {
        let conn;
        try {
            conn = await getConnection();
            const res = await cdp.clickReject(conn);
            safeClose(conn);
            await ctx.reply(res?.ok ? '🚫 Rejected.' : '⚠️ No reject button found.');
        } catch (err) {
            safeClose(conn);
            await ctx.reply(`❌ Failed to reject: ${escHtml(err.message)}`, { parse_mode: 'HTML' });
        }

    } else if (data === 'confirm_shutdown') {
        await ctx.reply('🛑 Shutting down all services...');
        try {
            await bot.telegram.sendMessage(AUTHORIZED_CHAT_ID, '🛑 Server Control is going offline. Goodbye!');
        } catch (_) {}
        exec('systemctl --user stop ag-bot ag-ide ag-xvfb', () => {});
        setTimeout(() => process.exit(0), 2000);

    } else if (data === 'confirm_restart') {
        await ctx.reply('🔄 Restarting all services... Watch for the startup message in ~20 seconds.');
        exec('systemctl --user restart ag-xvfb ag-ide ag-bot', () => {});

    } else if (data === 'cancel_action') {
        await ctx.reply('✅ Cancelled.');
    }
});

// ---------------------------------------------------------------------------
// Text handler — Smart routing + prompt injection
// ---------------------------------------------------------------------------
bot.on('text', async ctx => {
    const text = ctx.message.text;
    const lower = text.toLowerCase().trim();

    // Skip explicit slash commands — already handled
    if (text.startsWith('/')) return;

    // Smart single-word command routing
    if (COMMAND_MAP[lower] !== undefined) {
        // Re-dispatch as a slash command
        return bot.handleUpdate({
            update_id: ctx.update.update_id,
            message: { ...ctx.message, text: `/${COMMAND_MAP[lower]}` }
        });
    }

    // Guard: don't accept prompts while already watching
    if (state.isWatching) {
        return ctx.reply('⏳ Agent is busy. Type <code>stop</code> to interrupt.', { parse_mode: 'HTML' });
    }

    // Send as prompt to the AI
    let conn;
    try {
        conn = await getConnection();
        const res = await cdp.injectPrompt(conn, text);

        if (res?.reason === 'busy') {
            safeClose(conn);
            return ctx.reply('⏳ Agent is already running. Type <code>stop</code> to interrupt.', { parse_mode: 'HTML' });
        }
        if (!res?.ok) {
            safeClose(conn);
            return ctx.reply(`❌ Could not inject prompt. Reason: <code>${res?.reason || 'unknown'}</code>\n\nMake sure a conversation is open in the IDE.`, { parse_mode: 'HTML' });
        }

        state.isWatching = true;
        await ctx.reply('🚀 <b>Prompt sent!</b> Agent is running...', { parse_mode: 'HTML' });

        if (state.autoAllow) startAutoAllowWatcher(conn);

        // Manual approval watcher
        let manualWatchInterval = null;
        if (!state.autoAllow) {
            manualWatchInterval = setInterval(async () => {
                try {
                    const prompt = await cdp.detectPendingPrompts(conn);
                    if (prompt?.found) {
                        clearInterval(manualWatchInterval);
                        manualWatchInterval = null;
                        await ctx.reply(
                            `⚠️ <b>Antigravity needs approval:</b>\n<i>${escHtml(prompt.label)}</i>`,
                            {
                                parse_mode: 'HTML',
                                ...Markup.inlineKeyboard([
                                    Markup.button.callback('✅ Approve', 'approve_action'),
                                    Markup.button.callback('🚫 Reject', 'reject_action'),
                                ])
                            }
                        );
                    }
                } catch (_) {}
            }, 3000);
        }

        await cdp.waitForCompletion(conn,
            async (_responseText) => {
                if (manualWatchInterval) { clearInterval(manualWatchInterval); manualWatchInterval = null; }
                if (state.autoAllow) await runFinalAutoApproveSweep(conn);
                stopAutoAllowWatcher();
                safeClose(conn);
                state.isWatching = false;

                await ctx.reply(
                    '✅ <b>Agent finished!</b> What would you like?',
                    {
                        parse_mode: 'HTML',
                        ...Markup.inlineKeyboard([
                            [Markup.button.callback('📄 View Full Response', 'view_response')],
                            [Markup.button.callback('📸 View Screenshot', 'view_screenshot')],
                            [Markup.button.callback('🔍 View Diff (Screenshot)', 'view_diff')],
                        ])
                    }
                );
            },
            async () => {
                if (manualWatchInterval) { clearInterval(manualWatchInterval); manualWatchInterval = null; }
                stopAutoAllowWatcher();
                safeClose(conn);
                state.isWatching = false;
                ctx.reply('⏰ Agent timed out after 6 minutes. Use <code>/screen</code> to see the current IDE state.', { parse_mode: 'HTML' });
            }
        );

    } catch (err) {
        safeClose(conn);
        state.isWatching = false;
        ctx.reply(`❌ <b>IDE Connection Error:</b> ${escHtml(err.message)}\n\nIs Antigravity running and accessible on the CDP port?`, { parse_mode: 'HTML' });
    }
});

// ---------------------------------------------------------------------------
// Photo/Document handler — Inject file via CDP
// ---------------------------------------------------------------------------
bot.on(['photo', 'document'], async ctx => {
    let conn;
    try {
        let fileId;
        if (ctx.message.photo) fileId = ctx.message.photo.at(-1).file_id;
        else if (ctx.message.document) fileId = ctx.message.document.file_id;
        if (!fileId) return;

        await ctx.reply('📥 Downloading file...');
        const fileLink = await ctx.telegram.getFileLink(fileId);
        const ext = path.extname(new URL(fileLink.href).pathname) || (ctx.message.photo ? '.jpg' : '.bin');
        const tmpPath = path.join(os.tmpdir(), `ag_upload_${Date.now()}${ext}`);

        await downloadFile(fileLink.href, tmpPath);

        await ctx.reply('💉 Injecting into IDE...');
        conn = await getConnection();
        const res = await cdp.injectFile(conn, tmpPath);
        safeClose(conn);
        fs.unlink(tmpPath, () => {});

        if (res?.ok) ctx.reply('✅ File injected into the chat!');
        else ctx.reply('❌ Could not find the file input. Make sure a conversation is open in the IDE.');
    } catch (err) {
        safeClose(conn);
        ctx.reply(`❌ Error: ${escHtml(err.message)}`, { parse_mode: 'HTML' });
    }
});

function downloadFile(url, dest) {
    return new Promise((resolve, reject) => {
        const file = fs.createWriteStream(dest);
        https.get(url, res => {
            if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
            res.pipe(file);
            file.on('finish', () => file.close(() => resolve(dest)));
        }).on('error', err => { fs.unlink(dest, () => {}); reject(err); });
    });
}

// ---------------------------------------------------------------------------
// Onboarding Auto-Clicker (Background)
// ---------------------------------------------------------------------------
setInterval(async () => {
    let conn;
    try {
        conn = await getConnection();
        const clicked = await cdp.clickOnboardingButtons(conn);
        safeClose(conn);
        if (clicked) {
            console.log('IDE: Clicked onboarding button (Next/Start/Trust)');
        }
    } catch (_) {
        safeClose(conn);
    }
}, 5000);

// ---------------------------------------------------------------------------
// Launch
// ---------------------------------------------------------------------------
async function sendStartupMessage() {
    try {
        const workspaceLine = AUTHORIZED_WORKSPACE_ROOT
            ? `\n🔒 Workspace: <code>${AUTHORIZED_WORKSPACE_ROOT}</code>`
            : '\n⚠️ No workspace restriction set.';
        await bot.telegram.sendMessage(AUTHORIZED_CHAT_ID,
            `🛰️ <b>Antigravity Server Control Online</b>${workspaceLine}\n\nSend /help to see all commands.`,
            { parse_mode: 'HTML' }
        );
    } catch (_) {}
}

bot.launch({ dropPendingUpdates: true })
    .then(() => {
        console.log('✅ Antigravity Server Control bot started.');
        startIdleAutoAllowWatcher();
        sendStartupMessage();
    })
    .catch(err => {
        console.error('❌ Bot failed to start:', err.message);
        process.exit(1);
    });

async function gracefulShutdown(signal) {
    console.log(`\nReceived ${signal}. Shutting down...`);
    try {
        await bot.telegram.sendMessage(AUTHORIZED_CHAT_ID, `🛑 Server Control shutting down (${signal}).`);
    } catch (_) {}
    bot.stop(signal);
    setTimeout(() => process.exit(0), 2000);
}

process.once('SIGINT', () => gracefulShutdown('SIGINT'));
process.once('SIGTERM', () => gracefulShutdown('SIGTERM'));
