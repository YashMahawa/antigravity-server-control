/**
 * index.js — Antigravity Server Control Bot
 * Telegram bot that lets you fully control a remote Antigravity IDE instance
 * via Telegram, with no API interception (CDP-only, ToS compliant).
 */

require('dotenv').config();
const { Telegraf, Markup } = require('telegraf');
const fs = require('fs');
const path = require('path');
const https = require('https');
const os = require('os');

const cdp = require('./src/cdp');

// ---------------------------------------------------------------------------
// Config & Validation
// ---------------------------------------------------------------------------
const BOT_TOKEN = process.env.BOT_TOKEN;
const AUTHORIZED_CHAT_ID = process.env.AUTHORIZED_CHAT_ID?.toString();
const AUTHORIZED_WORKSPACE_ROOT = process.env.AUTHORIZED_WORKSPACE_ROOT
    ? path.resolve(process.env.AUTHORIZED_WORKSPACE_ROOT)
    : null;

if (!BOT_TOKEN) { console.error('❌ BOT_TOKEN is not set in .env'); process.exit(1); }
if (!AUTHORIZED_CHAT_ID) { console.error('❌ AUTHORIZED_CHAT_ID is not set in .env'); process.exit(1); }
if (!AUTHORIZED_WORKSPACE_ROOT) {
    console.warn('⚠️  AUTHORIZED_WORKSPACE_ROOT not set — /open can access any path!');
} else {
    console.log(`🔒 Workspace locked to: ${AUTHORIZED_WORKSPACE_ROOT}`);
    if (!fs.existsSync(AUTHORIZED_WORKSPACE_ROOT)) {
        fs.mkdirSync(AUTHORIZED_WORKSPACE_ROOT, { recursive: true });
    }
}

const bot = new Telegraf(BOT_TOKEN);

// ---------------------------------------------------------------------------
// Helper: validate that a path is inside the workspace root (security)
// ---------------------------------------------------------------------------
function isPathAllowed(targetPath) {
    if (!AUTHORIZED_WORKSPACE_ROOT) return true; // no restriction set
    const resolved = path.resolve(targetPath);
    // Ensure the resolved path starts with the workspace root
    return resolved === AUTHORIZED_WORKSPACE_ROOT ||
           resolved.startsWith(AUTHORIZED_WORKSPACE_ROOT + path.sep);
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
const state = {
    autoAllow: false,        // Auto-approve "Allow/Run" prompts
    pendingPrompt: null,     // Callback for pending Telegram approval request
    isWatching: false,       // Whether we are currently watching for a completion
    cdpConn: null,           // Active CDP connection (reused during watching)
};

// ---------------------------------------------------------------------------
// Known commands for smart routing (no slash needed)
// ---------------------------------------------------------------------------
const KNOWN_COMMANDS = new Set([
    'stop', 'status', 'new', 'screen', 'screenshot',
    'help', 'models', 'auto', 'conversation', 'history', 'open'
]);

// ---------------------------------------------------------------------------
// Auth middleware
// ---------------------------------------------------------------------------
bot.use((ctx, next) => {
    const fromId = ctx.chat?.id?.toString();
    if (fromId !== AUTHORIZED_CHAT_ID) {
        console.log(`Unauthorized request from chat_id: ${fromId}`);
        return;
    }
    return next();
});

// ---------------------------------------------------------------------------
// Helper: get a fresh CDP connection
// ---------------------------------------------------------------------------
async function getConnection() {
    const url = await cdp.discoverCDP();
    return await cdp.connectCDP(url);
}

// ---------------------------------------------------------------------------
// Helper: format AI text as clean Telegram Markdown
// Converts code fences, headings, and bold/italic syntax properly.
// ---------------------------------------------------------------------------
function formatForTelegram(text) {
    if (!text) return '_No response text found._';

    // Escape characters that break Telegram MarkdownV2 outside code blocks
    // Strategy: split on code fences, escape only prose, keep code blocks intact
    const parts = text.split(/(```[\s\S]*?```)/g);
    return parts.map((part, i) => {
        if (i % 2 === 1) return part; // code block – keep as-is
        return part
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
    }).join('');
}

// ---------------------------------------------------------------------------
// Auto-allow polling loop
// ---------------------------------------------------------------------------
let autoAllowInterval = null;

function startAutoAllowWatcher(conn) {
    if (autoAllowInterval) return;
    autoAllowInterval = setInterval(async () => {
        if (!state.autoAllow) return;
        try {
            const prompt = await cdp.detectPendingPrompts(conn);
            if (prompt?.found) {
                await cdp.clickAllow(conn);
                await bot.telegram.sendMessage(AUTHORIZED_CHAT_ID,
                    `🤖 *Auto-Allow:* Automatically approved: _${prompt.label}_`,
                    { parse_mode: 'Markdown' }
                );
            }
        } catch (_) {}
    }, 3000);
}

function stopAutoAllowWatcher() {
    if (autoAllowInterval) { clearInterval(autoAllowInterval); autoAllowInterval = null; }
}

// ---------------------------------------------------------------------------
// /help — All commands
// ---------------------------------------------------------------------------
const HELP_TEXT = `
🛰 *Antigravity Server Control — Command List*

📤 *Sending Prompts*
Just type any message to send it to the AI.
Single‑word commands are auto‑detected (no \`/\` needed).

🤖 *AI Control*
\`/stop\` — Stop the current AI generation
\`/new\` — Start a fresh conversation
\`/status\` — Check if the AI is busy or idle
\`/open <dir>\` — Remotely open a folder in the IDE
\`/conversation\` — Show the full current chat history

🖼 *Visual*
\`/screen\` — Take a headless screenshot of the IDE (works on servers)

🔀 *Model Switching*
\`/models\` — List all available AI models (fetched live from IDE)
\`/model <name>\` — Switch to a model by name (partial match OK)
Example: \`/model claude\`

🔐 *Approval Mode*
\`/auto on\` — Auto‑approve all "Allow" / "Run Code" requests
\`/auto off\` — Manual mode: Approve/Reject appears as Telegram buttons
\`/auto\` — Show current mode

❓ *Other*
\`/help\` — Show this message
`;

bot.command('help', ctx => ctx.replyWithMarkdown(HELP_TEXT));

// ---------------------------------------------------------------------------
// /status
// ---------------------------------------------------------------------------
bot.command('status', async ctx => {
    try {
        const conn = await getConnection();
        const busy = await cdp.isGenerating(conn);
        conn.ws.close();
        ctx.reply(busy ? '⏳ Agent is currently *running*.' : '✅ Agent is *idle* and ready.', { parse_mode: 'Markdown' });
    } catch (err) {
        ctx.reply(`❌ Connection Error: ${err.message}`);
    }
});

// ---------------------------------------------------------------------------
// /stop
// ---------------------------------------------------------------------------
bot.command('stop', async ctx => {
    try {
        const conn = await getConnection();
        const res = await cdp.stopGeneration(conn);
        conn.ws.close();
        if (res?.ok) ctx.reply('⏹️ Generation stopped.');
        else ctx.reply('ℹ️ No active generation to stop.');
    } catch (err) {
        ctx.reply(`❌ Error: ${err.message}`);
    }
});

// ---------------------------------------------------------------------------
// /new
// ---------------------------------------------------------------------------
bot.command('new', async ctx => {
    try {
        const conn = await getConnection();
        await cdp.startNewChat(conn);
        conn.ws.close();
        ctx.reply('🆕 New chat session started!');
    } catch (err) {
        ctx.reply(`❌ Error: ${err.message}`);
    }
});

// ---------------------------------------------------------------------------
// /open <path> — Open a folder in IDE (with workspace isolation guard)
// ---------------------------------------------------------------------------
bot.command('open', async ctx => {
    const pathArg = ctx.message.text.split(' ').slice(1).join(' ').trim();
    if (!pathArg) return ctx.reply('Usage: `/open <directory>`\nExample: `/open /home/raid/myproject`', { parse_mode: 'Markdown' });

    const resolved = path.resolve(pathArg);

    // 🔒 Security: block paths outside the workspace root
    if (!isPathAllowed(resolved)) {
        return ctx.reply(
            `🚫 *Access Denied*\n\nYou can only open folders inside:\n\`${AUTHORIZED_WORKSPACE_ROOT}\`\n\nRequested: \`${resolved}\``,
            { parse_mode: 'Markdown' }
        );
    }

    // Create the folder if it doesn't exist yet
    if (!fs.existsSync(resolved)) {
        fs.mkdirSync(resolved, { recursive: true });
        await ctx.reply(`📁 Created new folder: \`${resolved}\``, { parse_mode: 'Markdown' });
    }

    await ctx.reply(`📂 Opening: *${resolved}* ...`, { parse_mode: 'Markdown' });
    try {
        const conn = await getConnection();
        const res = await cdp.openFolder(conn, resolved);
        conn.ws.close();
        if (res?.ok) ctx.reply('✅ Folder opened in IDE!');
        else ctx.reply(`❌ Failed to open folder: ${res?.reason || res?.error || 'Unknown error'}`);
    } catch (err) {
        ctx.reply(`❌ Error: ${err.message}`);
    }
});

// ---------------------------------------------------------------------------
// /models — Dynamic list from live IDE
// ---------------------------------------------------------------------------
bot.command('models', async ctx => {
    await ctx.reply('🔍 Fetching available models from Antigravity...');
    try {
        const conn = await getConnection();
        const models = await cdp.listModels(conn);
        conn.ws.close();
        if (!models || models.length === 0) {
            return ctx.reply('❌ Could not detect models. Make sure a chat is open in the IDE.');
        }
        const list = models.map((m, i) => `${i + 1}. ${m}`).join('\n');
        ctx.replyWithMarkdown(`🤖 *Available Models:*\n\`\`\`\n${list}\n\`\`\`\nUse \`/model <name>\` to switch.`);
    } catch (err) {
        ctx.reply(`❌ Error: ${err.message}`);
    }
});

// ---------------------------------------------------------------------------
// /model <name>
// ---------------------------------------------------------------------------
bot.command('model', async ctx => {
    const name = ctx.message.text.split(' ').slice(1).join(' ').trim();
    if (!name) return ctx.reply('Usage: `/model <name>`\nExample: `/model claude`', { parse_mode: 'Markdown' });

    try {
        const conn = await getConnection();
        const res = await cdp.selectModel(conn, name);
        conn.ws.close();
        if (res?.ok) ctx.reply(`✅ Switched to: *${res.selected}*`, { parse_mode: 'Markdown' });
        else ctx.reply(`❌ Could not find a model matching "*${name}*". Use /models to see the list.`, { parse_mode: 'Markdown' });
    } catch (err) {
        ctx.reply(`❌ Error: ${err.message}`);
    }
});

// ---------------------------------------------------------------------------
// /screen — Headless CDP screenshot
// ---------------------------------------------------------------------------
bot.command(['screen', 'screenshot'], async ctx => {
    await ctx.reply('📸 Capturing headless screenshot via CDP...');
    try {
        const conn = await getConnection();
        const buf = await cdp.takeScreenshot(conn);
        conn.ws.close();
        await ctx.replyWithPhoto({ source: buf });
    } catch (err) {
        ctx.reply(`❌ Screenshot failed: ${err.message}`);
    }
});

// ---------------------------------------------------------------------------
// /auto — Toggle auto-allow mode
// ---------------------------------------------------------------------------
bot.command('auto', async ctx => {
    const arg = ctx.message.text.split(' ')[1]?.toLowerCase();
    if (arg === 'on') {
        state.autoAllow = true;
        ctx.reply('🤖 *Auto-Allow Mode ON*\nAll "Allow" and "Run Code" prompts will be automatically approved.', { parse_mode: 'Markdown' });
    } else if (arg === 'off') {
        state.autoAllow = false;
        ctx.reply('🔐 *Auto-Allow Mode OFF*\nYou will receive Approve/Reject buttons for each prompt.', { parse_mode: 'Markdown' });
    } else {
        const status = state.autoAllow ? '✅ ON' : '🔒 OFF';
        ctx.reply(`Auto-Allow Mode is currently: *${status}*\nUse \`/auto on\` or \`/auto off\` to change.`, { parse_mode: 'Markdown' });
    }
});

// ---------------------------------------------------------------------------
// /conversation — Full chat history
// ---------------------------------------------------------------------------
bot.command(['conversation', 'history'], async ctx => {
    try {
        const conn = await getConnection();
        const messages = await cdp.getConversation(conn);
        conn.ws.close();
        if (!messages || messages.length === 0) return ctx.reply('No conversation history found.');
        const combined = messages.join('\n---\n');
        // Split into 4000-char chunks (Telegram limit)
        for (let i = 0; i < combined.length; i += 3800) {
            await ctx.reply(combined.slice(i, i + 3800));
        }
    } catch (err) {
        ctx.reply(`❌ Error: ${err.message}`);
    }
});

// ---------------------------------------------------------------------------
// Callback query handler for inline keyboard buttons
// ---------------------------------------------------------------------------
bot.on('callback_query', async (ctx) => {
    const data = ctx.callbackQuery.data;
    await ctx.answerCbQuery();

    if (data === 'view_response') {
        const conn = await getConnection();
        const text = await cdp.getLastResponse(conn);
        conn.ws.close();
        const formatted = formatForTelegram(text);
        const chunks = [];
        for (let i = 0; i < formatted.length; i += 3800) chunks.push(formatted.slice(i, i + 3800));
        for (const chunk of chunks) await ctx.reply(chunk, { parse_mode: 'HTML' });

    } else if (data === 'view_screenshot') {
        await ctx.reply('📸 Taking screenshot...');
        const conn = await getConnection();
        const buf = await cdp.takeScreenshot(conn);
        conn.ws.close();
        await ctx.replyWithPhoto({ source: buf });

    } else if (data === 'approve_action') {
        try {
            const conn = await getConnection();
            await cdp.clickAllow(conn);
            conn.ws.close();
            await ctx.reply('✅ Approved.');
        } catch (err) {
            await ctx.reply(`❌ Failed to approve: ${err.message}`);
        }

    } else if (data === 'reject_action') {
        try {
            const conn = await getConnection();
            await cdp.clickReject(conn);
            conn.ws.close();
            await ctx.reply('🚫 Rejected.');
        } catch (err) {
            await ctx.reply(`❌ Failed to reject: ${err.message}`);
        }
    }
});

// ---------------------------------------------------------------------------
// Text handler — Smart routing + prompt injection
// ---------------------------------------------------------------------------
bot.on('text', async ctx => {
    const text = ctx.message.text;
    const lower = text.toLowerCase().trim();

    // Skip bot commands — already handled above
    if (text.startsWith('/')) return;

    // Smart single-word command routing (no / needed)
    if (KNOWN_COMMANDS.has(lower)) {
        const map = {
            'stop': 'stop', 'status': 'status', 'new': 'new',
            'screen': 'screen', 'screenshot': 'screenshot',
            'help': 'help', 'models': 'models',
            'conversation': 'conversation', 'history': 'conversation',
            'auto': 'auto',
        };
        return bot.handleUpdate({
            update_id: ctx.update.update_id,
            message: { ...ctx.message, text: `/${map[lower]}` }
        });
    }

    // Otherwise: send as prompt to the AI
    try {
        const conn = await getConnection();
        const res = await cdp.injectPrompt(conn, text);

        if (res?.reason === 'busy') {
            conn.ws.close();
            return ctx.reply('⏳ Agent is busy. Send `stop` to interrupt.', { parse_mode: 'Markdown' });
        }
        if (!res?.ok) {
            conn.ws.close();
            return ctx.reply('❌ Could not find the AI input box. Make sure a chat is open.');
        }

        await ctx.reply('🚀 *Prompt sent!* Agent is running...', { parse_mode: 'Markdown' });

        // Set up auto-allow watcher during generation
        if (state.autoAllow) startAutoAllowWatcher(conn);

        // Watch for "pending prompts" in manual mode (every 3s)
        let manualWatchInterval = null;
        if (!state.autoAllow) {
            manualWatchInterval = setInterval(async () => {
                try {
                    const prompt = await cdp.detectPendingPrompts(conn);
                    if (prompt?.found) {
                        clearInterval(manualWatchInterval);
                        manualWatchInterval = null;
                        await ctx.reply(
                            `⚠️ *Antigravity needs your approval:*\n_${prompt.label}_`,
                            {
                                parse_mode: 'Markdown',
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
            async (responseText) => {
                if (manualWatchInterval) { clearInterval(manualWatchInterval); manualWatchInterval = null; }
                stopAutoAllowWatcher();
                conn.ws.close();

                await ctx.reply(
                    '✅ *Agent finished!* What would you like to do?',
                    {
                        parse_mode: 'Markdown',
                        ...Markup.inlineKeyboard([
                            [Markup.button.callback('📄 View Full Response', 'view_response')],
                            [Markup.button.callback('📸 View Screenshot', 'view_screenshot')],
                            [Markup.button.callback('🔍 View Diff (Screenshot)', 'view_screenshot')]
                        ])
                    }
                );
            },
            async () => {
                if (manualWatchInterval) { clearInterval(manualWatchInterval); manualWatchInterval = null; }
                stopAutoAllowWatcher();
                conn.ws.close();
                ctx.reply('⏰ Agent timed out after 6 minutes. Use `/screen` to see the current IDE state.', { parse_mode: 'Markdown' });
            }
        );

    } catch (err) {
        ctx.reply(`❌ IDE Connection Error: ${err.message}`);
    }
});

// ---------------------------------------------------------------------------
// Photo/Document handler — Inject file via CDP
// ---------------------------------------------------------------------------
bot.on(['photo', 'document'], async ctx => {
    try {
        let fileId;
        if (ctx.message.photo) fileId = ctx.message.photo.at(-1).file_id;
        else if (ctx.message.document) fileId = ctx.message.document.file_id;
        if (!fileId) return;

        await ctx.reply('📥 Downloading file...');
        const fileLink = await ctx.telegram.getFileLink(fileId);
        const ext = path.extname(fileLink.href) || (ctx.message.photo ? '.jpg' : '');
        const tmpPath = path.join(os.tmpdir(), `ag_upload_${Date.now()}${ext}`);

        await downloadFile(fileLink.href, tmpPath);

        await ctx.reply('💉 Injecting into IDE...');
        const conn = await getConnection();
        const res = await cdp.injectFile(conn, tmpPath);
        conn.ws.close();
        fs.unlink(tmpPath, () => {});

        if (res?.ok) ctx.reply('✅ File uploaded into the chat!');
        else ctx.reply('❌ Upload failed: file input not found. Make sure a chat is open.');
    } catch (err) {
        ctx.reply(`❌ Error: ${err.message}`);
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
// Launch
// ---------------------------------------------------------------------------
async function sendStartupMessage() {
    try {
        const workspaceLine = AUTHORIZED_WORKSPACE_ROOT
            ? `\n🔒 Workspace locked to: \`${AUTHORIZED_WORKSPACE_ROOT}\``
            : '\n⚠️ No workspace restriction set.';
        await bot.telegram.sendMessage(AUTHORIZED_CHAT_ID,
            `🛰️ *Antigravity Server Control Online*${workspaceLine}\n\nSend \`/help\` to see all commands.`,
            { parse_mode: 'Markdown' }
        );
    } catch (_) {}
}

bot.launch()
    .then(() => {
        console.log('✅ Antigravity Server Control bot started.');
        sendStartupMessage();
    })
    .catch(err => {
        console.error('❌ Bot failed to start:', err.message);
        process.exit(1);
    });

async function gracefulShutdown(signal) {
    console.log(`\nReceived ${signal}. Shutting down...`);
    try {
        await bot.telegram.sendMessage(AUTHORIZED_CHAT_ID, `🛑 Antigravity Server Control has shut down (${signal}).`);
    } catch (_) {}
    bot.stop(signal);
    setTimeout(() => process.exit(0), 2000);
}

process.once('SIGINT', () => gracefulShutdown('SIGINT'));
process.once('SIGTERM', () => gracefulShutdown('SIGTERM'));
