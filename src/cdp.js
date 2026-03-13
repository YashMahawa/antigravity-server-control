/**
 * cdp.js — Chrome DevTools Protocol engine for Antigravity Server Control
 * All IDE interaction goes through here. Zero network interception.
 */

const WebSocket = require('ws');
const http = require('http');

const CDP_PORT = parseInt(process.env.CDP_PORT || '7800', 10);
const CDP_TIMEOUT = 8000;

// ---------------------------------------------------------------------------
// Low-level helpers
// ---------------------------------------------------------------------------

function getJson(url) {
    return new Promise((resolve, reject) => {
        http.get(url, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                try { resolve(JSON.parse(data)); }
                catch (e) { reject(e); }
            });
        }).on('error', reject);
    });
}

async function discoverCDP() {
    const list = await getJson(`http://127.0.0.1:${CDP_PORT}/json/list`);
    const workbench = list.find(t =>
        t.url?.includes('workbench.html') || t.title?.toLowerCase().includes('workbench')
    );
    if (workbench?.webSocketDebuggerUrl) return workbench.webSocketDebuggerUrl;
    throw new Error(`Antigravity workbench not found on CDP port ${CDP_PORT}. Make sure it was launched with --remote-debugging-port=${CDP_PORT}`);
}

async function connectCDP(url) {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
    });

    let idCounter = 1;
    const pending = new Map();
    const contexts = [];

    ws.on('message', (raw) => {
        try {
            const msg = JSON.parse(raw.toString());
            if (msg.id !== undefined && pending.has(msg.id)) {
                const { resolve, reject, tid } = pending.get(msg.id);
                clearTimeout(tid);
                pending.delete(msg.id);
                if (msg.error) reject(new Error(msg.error.message));
                else resolve(msg.result);
            }
            if (msg.method === 'Runtime.executionContextCreated') {
                contexts.push(msg.params.context);
            }
        } catch (_) {}
    });

    const call = (method, params = {}) => new Promise((resolve, reject) => {
        const id = idCounter++;
        const tid = setTimeout(() => {
            pending.delete(id);
            reject(new Error(`CDP call "${method}" timed out`));
        }, CDP_TIMEOUT);
        pending.set(id, { resolve, reject, tid });
        ws.send(JSON.stringify({ id, method, params }));
    });

    await call('Runtime.enable', {});
    await new Promise(r => setTimeout(r, 800));

    return { ws, call, contexts };
}

// ---------------------------------------------------------------------------
// Higher-level actions
// ---------------------------------------------------------------------------

/** Evaluate JS expression across all CDP contexts, return first success */
async function evalInContexts(cdp, expression, opts = {}) {
    for (const ctx of cdp.contexts) {
        try {
            const res = await cdp.call('Runtime.evaluate', {
                expression,
                returnByValue: true,
                awaitPromise: true,
                contextId: ctx.id,
                ...opts
            });
            if (res.result?.value !== undefined) return res.result.value;
        } catch (_) {}
    }
    return null;
}

/** Type a message into the active chat and submit it */
async function injectPrompt(cdp, text) {
    const safeText = JSON.stringify(text);
    const expr = `(async () => {
        const cancelBtn = document.querySelector('[data-tooltip-id="input-send-button-cancel-tooltip"]');
        if (cancelBtn && cancelBtn.offsetParent !== null) return { ok: false, reason: 'busy' };

        const editors = [...document.querySelectorAll('div[contenteditable="true"], [role="textbox"][contenteditable="true"]')]
            .filter(el => el.offsetParent !== null && !el.closest('.monaco-editor'));
        const editor = editors.at(-1);
        if (!editor) return { ok: false, reason: 'editor_not_found' };

        editor.focus();
        document.execCommand?.('selectAll', false, null);
        document.execCommand?.('delete', false, null);

        let inserted = false;
        try { inserted = !!document.execCommand?.('insertText', false, ${safeText}); } catch {}
        if (!inserted) {
            editor.textContent = ${safeText};
            editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ${safeText} }));
        }

        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

        const sendBtn = document.querySelector('svg.lucide-arrow-right')?.closest('button');
        if (sendBtn && !sendBtn.disabled) { sendBtn.click(); return { ok: true, via: 'send_button' }; }

        editor.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter', code: 'Enter' }));
        return { ok: true, via: 'enter_key' };
    })()`;

    return await evalInContexts(cdp, expr);
}

/** Check if the AI is currently generating a response */
async function isGenerating(cdp) {
    return await evalInContexts(cdp, `(() => {
        const btn = document.querySelector('[data-tooltip-id="input-send-button-cancel-tooltip"]');
        return !!(btn && btn.offsetParent !== null);
    })()`);
}

/** Stop/interrupt the current AI generation */
async function stopGeneration(cdp) {
    return await evalInContexts(cdp, `(() => {
        const cancel = document.querySelector('[data-tooltip-id="input-send-button-cancel-tooltip"]');
        if (cancel && cancel.offsetParent !== null) { cancel.click(); return { ok: true }; }
        const stop = document.querySelector('button svg.lucide-square')?.closest('button');
        if (stop && stop.offsetParent !== null) { stop.click(); return { ok: true }; }
        return { ok: false, reason: 'no_generation' };
    })()`);
}

/** Click the "New Conversation" button */
async function startNewChat(cdp) {
    return await evalInContexts(cdp, `(() => {
        const btn = document.querySelector('[data-tooltip-id="new-conversation-tooltip"]');
        if (btn) { btn.click(); return { ok: true }; }
        const all = [...document.querySelectorAll('button, [role="button"]')];
        const found = all.find(b => b.getAttribute('aria-label')?.toLowerCase().includes('new') && b.offsetParent);
        if (found) { found.click(); return { ok: true }; }
        return { ok: false, reason: 'button_not_found' };
    })()`);
}

/** Remotely open a folder in the IDE workspace */
async function openFolder(cdp, folderPath) {
    const safePath = JSON.stringify(folderPath);
    return await evalInContexts(cdp, `(async () => {
        try {
            // Evaluated in the context of the VS Code workbench
            if (typeof vscode !== 'undefined' && vscode.commands) {
                await vscode.commands.executeCommand('vscode.openFolder', { path: ${safePath} });
                return { ok: true };
            }
            // Fallback for different environments
            if (window.parent && window.parent.vscode) {
                await window.parent.vscode.commands.executeCommand('vscode.openFolder', { path: ${safePath} });
                return { ok: true };
            }
            return { ok: false, reason: 'vscode_api_not_found' };
        } catch (e) {
            return { ok: false, error: e.message };
        }
    })()`);
}

/** Fetch the list of available AI models by opening the model dropdown */
async function listModels(cdp) {
    const models = await evalInContexts(cdp, `(async () => {
        // Try to open the model selector
        const sel = document.querySelector('[data-testid="model-selector"], button[aria-haspopup="listbox"], button[aria-haspopup="menu"]');
        if (!sel) return null;
        sel.click();
        await new Promise(r => setTimeout(r, 600));

        const items = [...document.querySelectorAll('[role="option"], [role="menuitem"]')]
            .filter(el => el.offsetParent !== null)
            .map(el => (el.innerText || el.textContent || '').trim())
            .filter(Boolean);

        // Close the dropdown (Escape key)
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        return items;
    })()`);
    return models || [];
}

/** Switch to a model by partial name match */
async function selectModel(cdp, namePart) {
    const safe = JSON.stringify(namePart.toLowerCase());
    return await evalInContexts(cdp, `(async () => {
        const sel = document.querySelector('[data-testid="model-selector"], button[aria-haspopup="listbox"], button[aria-haspopup="menu"]');
        if (!sel) return { ok: false, reason: 'selector_not_found' };
        sel.click();
        await new Promise(r => setTimeout(r, 600));

        const items = [...document.querySelectorAll('[role="option"], [role="menuitem"]')]
            .filter(el => el.offsetParent !== null);
        const target = items.find(i => (i.innerText || i.textContent || '').toLowerCase().includes(${safe}));
        if (target) {
            target.click();
            return { ok: true, selected: (target.innerText || target.textContent || '').trim() };
        }
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        return { ok: false, reason: 'model_not_found' };
    })()`);
}

/** Detect pending "Allow" / "Run Code" / "Accept" dialogs */
async function detectPendingPrompts(cdp) {
    return await evalInContexts(cdp, `(() => {
        const selectors = [
            '[data-testid="allow-button"]',
            'button[aria-label*="Allow"]',
            'button[aria-label*="Run"]',
            'button[aria-label*="Accept"]'
        ];
        for (const sel of selectors) {
            const btn = document.querySelector(sel);
            if (btn && btn.offsetParent !== null) {
                return { found: true, label: btn.textContent?.trim() || btn.ariaLabel || 'Unknown action' };
            }
        }
        // Fallback: look for buttons with text Allow/Run in visible dialogs
        const buttons = [...document.querySelectorAll('button')].filter(b => b.offsetParent !== null);
        const match = buttons.find(b => /^(allow|run|accept|approve)$/i.test((b.textContent || '').trim()));
        if (match) return { found: true, label: match.textContent.trim() };
        return { found: false };
    })()`);
}

/** Click "Allow" / "Run Code" in a visible dialog */
async function clickAllow(cdp) {
    return await evalInContexts(cdp, `(() => {
        const selectors = [
            '[data-testid="allow-button"]',
            'button[aria-label*="Allow"]',
            'button[aria-label*="Run"]',
            'button[aria-label*="Accept"]'
        ];
        for (const sel of selectors) {
            const btn = document.querySelector(sel);
            if (btn && btn.offsetParent !== null) { btn.click(); return { ok: true }; }
        }
        const buttons = [...document.querySelectorAll('button')].filter(b => b.offsetParent !== null);
        const match = buttons.find(b => /^(allow|run|accept|approve)$/i.test((b.textContent || '').trim()));
        if (match) { match.click(); return { ok: true }; }
        return { ok: false };
    })()`);
}

/** Click "Reject" / "Cancel" / "Deny" in a visible dialog */
async function clickReject(cdp) {
    return await evalInContexts(cdp, `(() => {
        const buttons = [...document.querySelectorAll('button')].filter(b => b.offsetParent !== null);
        const match = buttons.find(b => /^(reject|deny|cancel|no)$/i.test((b.textContent || '').trim()));
        if (match) { match.click(); return { ok: true }; }
        return { ok: false };
    })()`);
}

/** Get the last AI response text from the chat */
async function getLastResponse(cdp) {
    return await evalInContexts(cdp, `(() => {
        const articles = [...document.querySelectorAll('#cascade article, article[data-message-id], #conversation article, article')];
        const last = articles.at(-1);
        return last ? (last.innerText || last.textContent || '').trim() : null;
    })()`);
}

/** Get all messages (conversation history) */
async function getConversation(cdp) {
    return await evalInContexts(cdp, `(() => {
        const articles = [...document.querySelectorAll('#cascade article, article[data-message-id], #conversation article, article')];
        return articles.map(a => (a.innerText || a.textContent || '').trim()).filter(Boolean);
    })()`);
}

/** Take a screenshot of the Antigravity window using CDP Page.captureScreenshot */
async function takeScreenshot(cdp) {
    const result = await cdp.call('Page.captureScreenshot', { format: 'png', quality: 90 });
    if (result?.data) {
        return Buffer.from(result.data, 'base64');
    }
    throw new Error('Screenshot failed: no data returned from CDP');
}

/** Inject a file into the IDE chat via CDP DOM API */
async function injectFile(cdp, filePath) {
    await cdp.call('DOM.enable', {});
    const uid = `bot-upload-${Date.now()}`;
    await evalInContexts(cdp, `(() => {
        const inputs = [...document.querySelectorAll('input[type="file"]')];
        const input = inputs.find(i => i.offsetParent !== null) || inputs[0];
        if (input) input.dataset.botUid = '${uid}';
    })()`);

    for (const ctx of cdp.contexts) {
        try {
            const res = await cdp.call('Runtime.evaluate', {
                expression: `document.querySelector('[data-bot-uid="${uid}"]')`,
                contextId: ctx.id
            });
            if (res.result?.objectId) {
                await cdp.call('DOM.setFileInputFiles', {
                    files: [filePath],
                    objectId: res.result.objectId
                });
                await cdp.call('Runtime.callFunctionOn', {
                    objectId: res.result.objectId,
                    functionDeclaration: `function() {
                        this.dispatchEvent(new Event('input', { bubbles: true }));
                        this.dispatchEvent(new Event('change', { bubbles: true }));
                    }`
                });
                return { ok: true };
            }
        } catch (_) {}
    }
    return { ok: false, reason: 'file_input_not_found' };
}

// ---------------------------------------------------------------------------
// Polling loop: wait for generation to complete and notify
// ---------------------------------------------------------------------------
async function waitForCompletion(cdp, onDone, onTimeout) {
    let checks = 0;
    const MAX = 180; // 6 minutes

    await new Promise(r => setTimeout(r, 1500)); // Let the UI start generating

    const timer = setInterval(async () => {
        checks++;
        if (checks > MAX) {
            clearInterval(timer);
            onTimeout();
            return;
        }
        const busy = await isGenerating(cdp);
        if (!busy) {
            clearInterval(timer);
            await new Promise(r => setTimeout(r, 600)); // Let final render settle
            const text = await getLastResponse(cdp);
            onDone(text || '');
        }
    }, 2000);

    return () => clearInterval(timer);
}

module.exports = {
    discoverCDP,
    connectCDP,
    injectPrompt,
    isGenerating,
    stopGeneration,
    startNewChat,
    listModels,
    selectModel,
    detectPendingPrompts,
    clickAllow,
    clickReject,
    getLastResponse,
    getConversation,
    takeScreenshot,
    injectFile,
    waitForCompletion,
    openFolder,
};
