/**
 * cdp.js — Chrome DevTools Protocol engine for Antigravity Server Control
 * All IDE interaction goes through here. Zero network interception.
 */

const WebSocket = require('ws');
const http = require('http');
const fs = require('fs');
const path = require('path');

// Read port lazily so dotenv has time to load before this module is used
function getCdpPort() {
    return parseInt(process.env.CDP_PORT || '7800', 10);
}
const CDP_TIMEOUT = 10000;

/** Reads external-open.jsonl for any Google auth URLs produced since sinceSec */
function readExternalCapture(sinceSec = 0) {
    try {
        const root = process.env.AUTHORIZED_WORKSPACE_ROOT || path.dirname(__dirname);
        const dataDir = process.env.AG_USER_DATA_DIR || path.join(root, '.antigravity-server-data');
        const file = process.env.AG_EXTERNAL_OPEN_CAPTURE_FILE || path.join(dataDir, 'external-open.jsonl');
        
        if (!fs.existsSync(file)) return null;
        const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
        for (let i = lines.length - 1; i >= 0; i--) {
            const entry = JSON.parse(lines[i]);
            if (entry.ts >= sinceSec && /^https?:\/\//i.test(entry.target) && entry.target.includes('accounts.google.com')) {
                return entry.target;
            }
        }
    } catch (e) {}
    return null;
}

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

function isAuthUrl(url) {
    return /^https?:\/\//.test(url || '') && /accounts\.google\.com|oauth|login|auth/i.test(url);
}

async function discoverCDP() {
    const port = getCdpPort();
    let list;
    let lastError;
    
    for (let attempt = 1; attempt <= 3; attempt++) {
        try {
            list = await getJson(`http://127.0.0.1:${port}/json/list`);
            break; 
        } catch (e) {
            lastError = e;
            if (attempt < 3) {
                console.log(`IDE: CDP on port ${port} not ready (attempt ${attempt}/3: ${e.message}). Retrying in 1.5s...`);
                await new Promise(r => setTimeout(r, 1500));
            }
        }
    }

    if (!list) {
        throw new Error(`Cannot reach CDP on port ${port} after 3 attempts. Is Antigravity running with --remote-debugging-port=${port}? (${lastError?.message || 'unknown error'})`);
    }

    if (!Array.isArray(list) || list.length === 0) {
        throw new Error(`CDP list is empty on port ${port}. Antigravity may still be loading — wait a few seconds and try again.`);
    }
    const workbench = list.find(t =>
        t.url?.includes('workbench.html') || t.title?.toLowerCase().includes('workbench')
    );
    if (workbench?.webSocketDebuggerUrl) return workbench.webSocketDebuggerUrl;
    // Fallback: first target with a WS URL
    const fallback = list.find(t => t.webSocketDebuggerUrl);
    if (fallback) return fallback.webSocketDebuggerUrl;
    throw new Error(`Antigravity workbench target not found on port ${port}.`);
}

async function listTargets() {
    const port = getCdpPort();
    const list = await getJson(`http://127.0.0.1:${port}/json/list`);
    return Array.isArray(list) ? list : [];
}

async function connectCDP(url) {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
            ws.terminate();
            reject(new Error('CDP WebSocket connection timed out'));
        }, 8000);
        ws.once('open', () => { clearTimeout(timeout); resolve(); });
        ws.once('error', (e) => { clearTimeout(timeout); reject(e); });
    });

    let idCounter = 1;
    const pending = new Map();
    const contexts = [];
    let closed = false;

    ws.on('close', () => { closed = true; });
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
            if (msg.method === 'Runtime.consoleAPICalled') {
                const args = msg.params.args.map(a => a.value || a.description || '').join(' ');
                console.log(`BROWSER [${msg.params.type}]: ${args}`);
            }
        } catch (_) {}
    });

    const call = (method, params = {}) => new Promise((resolve, reject) => {
        if (closed) return reject(new Error('CDP WebSocket is already closed'));
        const id = idCounter++;
        const tid = setTimeout(() => {
            pending.delete(id);
            reject(new Error(`CDP call "${method}" timed out after ${CDP_TIMEOUT}ms`));
        }, CDP_TIMEOUT);
        pending.set(id, { resolve, reject, tid });
        ws.send(JSON.stringify({ id, method, params }));
    });

    const close = () => {
        if (!closed) {
            // Cancel all pending calls cleanly
            pending.forEach(({ reject, tid }) => {
                clearTimeout(tid);
                reject(new Error('Connection closed'));
            });
            pending.clear();
            ws.terminate();
        }
    };

    await call('Runtime.enable', {});
    await call('Page.enable', {});
    await new Promise(r => setTimeout(r, 800));

    return { ws, call, close, contexts, isClosed: () => closed };
}

// ---------------------------------------------------------------------------
// Higher-level actions
// ---------------------------------------------------------------------------

/** Evaluate JS expression across all CDP contexts, return first success */
async function evalInContexts(cdp, expression, opts = {}) {
    const ctxs = cdp.contexts.length > 0 ? cdp.contexts : [{}]; // fallback: no contextId
    for (const ctx of ctxs) {
        try {
            const params = {
                expression,
                returnByValue: true,
                awaitPromise: true,
                ...opts
            };
            if (ctx.id) params.contextId = ctx.id;
            const res = await cdp.call('Runtime.evaluate', params);
            if (res.result?.value !== undefined) return res.result.value;
        } catch (_) {}
    }
    return null;
}

/** Try to open the chat panel if hidden using keyboard shortcuts */
async function ensureChatOpen(cdp) {
    const expr = `(async () => {
        // 1. Clear Onboarding/Welcome screens (recursively click "Next")
        const onboardingBtn = [...document.querySelectorAll('button')].find(b => 
            /Next|Get Started|Finish|Done|Start|Trust/i.test(b.innerText || b.textContent || '') && 
            b.offsetParent !== null
        );
        if (onboardingBtn) {
            onboardingBtn.click();
            // Wait slightly and return true to trigger a re-check in the next tick
            await new Promise(r => setTimeout(r, 800));
            return false; // Not ready yet, keep trying
        }

        // 2. Clear Workspace Trust (if applicable)
        const trustBtn = document.querySelector('.monaco-button.monaco-text-button.setting-control-binary-button');
        if (trustBtn && trustBtn.textContent.includes('Trust')) {
             trustBtn.click();
             await new Promise(r => setTimeout(r, 800));
        }

        // 3. Check if already open
        const editors = [...document.querySelectorAll('div[contenteditable="true"], [role="textbox"][contenteditable="true"]')]
            .filter(el => el.offsetParent !== null && !el.closest('.monaco-editor'));
        if (editors.length > 0) return true;

        // 2. Try to find and click the AI Chat icon in the Activity Bar (Sidebar)
        const selectors = [
            '[aria-label^="Chat"]', '[aria-label^="AI"]', '[aria-label^="Antigravity"]',
            '.action-label[aria-label^="Chat"]', '.action-label[aria-label^="AI"]'
        ];
        for (const sel of selectors) {
            const el = document.querySelector(sel);
            if (el && el.offsetParent !== null) {
                el.click();
                await new Promise(r => setTimeout(r, 800));
                // Check if it worked
                if (document.querySelectorAll('div[contenteditable="true"]').length > 0) return true;
            }
        }

        // 3. Attempt keyboard shortcuts
        const events = [
            new KeyboardEvent('keydown', { key: 'l', code: 'KeyL', ctrlKey: true, bubbles: true }),
            new KeyboardEvent('keydown', { key: 'l', code: 'KeyL', altKey: true, ctrlKey: true, bubbles: true }),
            new KeyboardEvent('keydown', { key: '/', code: 'Slash', ctrlKey: true, bubbles: true })
        ];
        for (const ev of events) {
            document.dispatchEvent(ev);
            await new Promise(r => setTimeout(r, 600));
            if (document.querySelectorAll('div[contenteditable="true"]').length > 0) return true;
        }

        return false;
    })()`;
    return await evalInContexts(cdp, expr);
}

async function clearBlockingDialogs(cdp) {
    for (let attempt = 0; attempt < 4; attempt++) {
        const blocked = await evalInContexts(cdp, `(() => {
            const visible = (el) => !!el && el.offsetParent !== null && window.getComputedStyle(el).visibility !== 'hidden';
            const img = Array.from(document.querySelectorAll('img'))
                .find((el) => visible(el) && /google/i.test(el.alt || '') && el.getBoundingClientRect().width >= 120);
            if (!img) return { blocked: false, reason: 'google_image_not_found' };
            const rect = img.getBoundingClientRect();
            const x = Math.round(rect.left + rect.width / 2);
            const y = Math.round(rect.top + rect.height / 2);
            const top = document.elementFromPoint(x, y);
            const dialog = top && top.closest ? top.closest('.monaco-dialog-box') : null;
            if (!dialog || dialog === img || dialog.contains(img)) {
                return { blocked: false, point: { x, y } };
            }

            const buttons = Array.from(dialog.querySelectorAll('button, .monaco-button, .monaco-text-button, [role="button"]'))
                .filter(visible)
                .map((el) => {
                    const text = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
                    const rect = el.getBoundingClientRect();
                    return {
                        text,
                        disabled: !!el.disabled || /disabled/.test(el.className || ''),
                        point: {
                            x: Math.round(rect.left + rect.width / 2),
                            y: Math.round(rect.top + rect.height / 2)
                        }
                    };
                });

            const preferred = buttons.find((item) => /^(ok|close|dismiss|cancel|not now|skip|later)$/i.test(item.text) && !item.disabled)
                || buttons.find((item) => !item.disabled);

            return {
                blocked: true,
                point: { x, y },
                dialogText: (dialog.innerText || dialog.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 300),
                dismissPoint: preferred ? preferred.point : null,
                dismissLabel: preferred ? preferred.text : null
            };
        })()`);

        if (!blocked?.blocked) return blocked || { blocked: false };

        if (blocked.dismissPoint) {
            const { x, y } = blocked.dismissPoint;
            await cdp.call('Page.bringToFront', {});
            await cdp.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', clickCount: 1 });
            await cdp.call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
            await cdp.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
        } else {
            await cdp.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
            await cdp.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
        }

        await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return { blocked: true, reason: 'dialog_could_not_be_cleared' };
}

async function startLoginFlow(cdp) {
    console.log('IDE: [startLoginFlow] Initiating iterative login flow...');
    
    // Performance optimization: parallel polling for auth target
    const pollTargets = async (maxSeconds = 15) => {
        for (let i = 0; i < maxSeconds; i++) {
            const result = await cdp.call('Target.getTargets', {});
            const targetInfos = result.targetInfos || [];
            const authTarget = targetInfos.find((target) => isAuthUrl(target.url || ''));
            if (authTarget) return authTarget.url;
            await new Promise(r => setTimeout(r, 1000));
        }
        return null;
    };

    const dispatchClick = async (point) => {
        const { x, y } = point;
        await cdp.call('Page.bringToFront', {});
        await cdp.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', clickCount: 1 });
        await cdp.call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
        await cdp.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    };

    const startTimeSec = Date.now() / 1000;
    let topBarClickCount = 0;

    // Main loop: try 15 distinct actions to produce auth URL
    for (let attempt = 0; attempt < 15; attempt++) {
        // 0. Check if already authenticated (Early Exit)
        const checkAuthExpr = `(() => {
            const text = (document.body.innerText || '').toLowerCase();
            const isAuth = /signed in as|plan status|credits:|manage subscription|billing|usage/i.test(text) || !!document.querySelector('.profile-icon, .avatar, [aria-label*="Profile"], .user-profile');
            const loginBtn = [...document.querySelectorAll('button, a')].find(b => /log in|sign in/i.test(b.innerText || b.textContent || '') && b.offsetParent !== null && b.getBoundingClientRect().top < 100);
            return isAuth && !loginBtn;
        })()`;
        const alreadyAuth = await evalInContexts(cdp, checkAuthExpr);
        if (alreadyAuth) {
            console.log('IDE: [startLoginFlow] Detected IDE is already authenticated. Done.');
            return { ok: true, authenticated: true };
        }

        // 1. Check CDP targets
        let url = await pollTargets(1);
        if (url) {
            const portMatch = url.match(/localhost:(\d+)/);
            const portText = portMatch ? ` [PORT: ${portMatch[1]}]` : '';
            console.log(`IDE: [startLoginFlow] SUCCESS! Found in CDP targets:${portText} ${url}`);
            return { ok: true, url };
        }

        // 2. Check external capture file
        url = readExternalCapture(startTimeSec);
        if (url) {
            const portMatch = url.match(/localhost:(\d+)/);
            const portText = portMatch ? ` [PORT: ${portMatch[1]}]` : '';
            console.log(`IDE: [startLoginFlow] SUCCESS! Captured from file:${portText} ${url}`);
            return { ok: true, url };
        }

        await clearBlockingDialogs(cdp);

        const strongExpr = `(async () => {
            const isVisible = (el) => {
                if (!el || !el.isConnected) return false;
                const style = window.getComputedStyle(el);
                const hasSize = el.offsetWidth > 0 || el.offsetHeight > 0 || el.getClientRects().length > 0;
                return hasSize && style.visibility !== 'hidden' && style.display !== 'none' && parseFloat(style.opacity || '1') > 0;
            };
            const normalize = (value) => (value || '').replace(/\\s+/g, ' ').trim();
            const deepQuerySelectorAll = (selector, root = document) => {
                let results = [...root.querySelectorAll(selector)];
                const traverse = (node) => {
                    if (node.shadowRoot) {
                        results = results.concat([...node.shadowRoot.querySelectorAll(selector)]);
                        Array.from(node.shadowRoot.querySelectorAll('*')).forEach(traverse);
                    }
                    if (node.tagName === 'IFRAME' || node.tagName === 'WEBVIEW') {
                        try {
                            if (node.contentDocument) {
                                results = results.concat([...node.contentDocument.querySelectorAll(selector)]);
                                Array.from(node.contentDocument.querySelectorAll('*')).forEach(traverse);
                            }
                        } catch (e) {}
                    }
                };
                Array.from(root.querySelectorAll('*')).forEach(traverse);
                return results;
            };

            const allPossible = deepQuerySelectorAll('a, button, [role="button"], div, span, img, h1, h2, h3');
            const candidates = allPossible
                .filter(isVisible)
                .map((el) => {
                    const rect = el.getBoundingClientRect();
                    return { el, text: normalize(el.innerText || el.textContent || ''), area: rect.width * rect.height, width: rect.width, height: rect.height, rect };
                })
                .filter((item) => (item.text || item.el.tagName === 'IMG') && item.area > 0 && item.width < 1440 && item.height < 940);

            // Log candidates for debug (Muted to stop spam)
            /*
            candidates.filter(c => /google|sign|login|auth/i.test(c.text)).forEach(c => {
                 console.log('IDE: [eval-strong] Candidate: "' + c.text.slice(0, 30) + '" Rect:' + JSON.stringify({l: Math.round(c.rect.left), t: Math.round(c.rect.top)}) + (c.rect.left >= 1100 ? ' (In Sidebar)' : ''));
            });
            */

            const clickableAncestor = (el) => {
                let node = el;
                for (let i = 0; node && i < 10; i++, node = node.parentElement) {
                    const style = window.getComputedStyle(node);
                    const tag = node.tagName;
                    const role = node.getAttribute('role');
                    if (tag === 'BUTTON' || tag === 'A' || role === 'button' || style.cursor === 'pointer') {
                        const r = node.getBoundingClientRect();
                        if (r.width > 2 && r.height > 2) return node;
                    }
                }
                return el;
            };

            const getPoint = (el) => {
                const r = el.getBoundingClientRect();
                return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
            };

            // 1. Selection card (Main Area ONLY)
            const overlayTitle = candidates.find((item) => item.rect.left < 1000 && /sign into google|sign in to google|authentication required|auth required/i.test(item.text) && item.area < 200000);
            if (overlayTitle) {
                let card = overlayTitle.el;
                for (let i = 0; card && i < 10; i++, card = card.parentElement) {
                    const rect = card.getBoundingClientRect();
                    if (rect.left < 1000 && rect.width >= 160 && rect.width <= 850 && rect.height >= 100 && rect.height < 850) {
                        const clickable = deepQuerySelectorAll('button, a, [role="button"], [style*="cursor: pointer"]', card).filter(isVisible);
                        if (clickable.length > 0) {
                             // Only consider things NOT in the sidebar
                            const mainAreaClickable = clickable.filter(c => c.getBoundingClientRect().left < 1000);
                            const prioritary = mainAreaClickable.find(c => /google|sign in|continue|log in/i.test(c.innerText || c.textContent || ''));
                            if (prioritary) {
                                console.log('IDE: [eval-strong] Found login button in card: <' + prioritary.tagName + '> "' + (prioritary.innerText || '').slice(0, 15).trim() + '"');
                                return { ok: true, method: 'selection-card-login', point: getPoint(prioritary) };
                            }
                            const best = mainAreaClickable.find(c => c.getBoundingClientRect().height < 60);
                            if (best) {
                                console.log('IDE: [eval-strong] Found generic clickable in card: <' + best.tagName + '>');
                                return { ok: true, method: 'selection-card-child', point: getPoint(best) };
                            }
                        }
                        return { ok: true, method: 'selection-card-center', point: { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height * 0.6) } };
                    }
                }
            }

            // 2. Direct Google (Strict button text)
            const direct = candidates.find((item) => item.rect.left < 1100 && (/^sign in with google|^continue with google|^log in with google|^sign in using google|^google login/i.test(item.text)) && item.area < 60000);
            if (direct) {
                const target = clickableAncestor(direct.el);
                console.log('IDE: [eval-strong] Found Direct Target: <' + target.tagName + '> "' + direct.text.slice(0, 20) + '"');
                return { ok: true, method: 'direct-google', point: getPoint(target) };
            }

            // 3. Visual / SVG (Google Icon)
            const visual = candidates.find(item => {
                const isIcon = item.el.tagName === 'IMG' || item.el.tagName === 'svg' || item.el.querySelector('svg');
                return item.rect.left < 1100 && isIcon && item.width >= 16 && item.width <= 300 && /(google|oauth|googleg|g-img|social)/i.test(item.el.alt || item.el.src || item.el.className || item.text);
            });
            if (visual) {
                const target = clickableAncestor(visual.el);
                console.log('IDE: [eval-strong] Found Visual Target: <' + target.tagName + '>');
                return { ok: true, method: 'google-visual', point: getPoint(target) };
            }

            // 4. Sidebar Fallback (Only if no main overlay)
            const sidebarBtn = candidates.find((item) => item.rect.left >= 1100 && /sign in|log in/i.test(item.text) && item.width < 185 && item.height < 65);
            if (sidebarBtn && !overlayTitle) {
                 const target = clickableAncestor(sidebarBtn.el);
                 console.log('IDE: [eval-strong] Found Sidebar Target: <' + target.tagName + '> "' + sidebarBtn.text.slice(0, 20) + '"');
                 return { ok: true, method: 'sidebar-login', point: getPoint(target) };
            }

            // 5. Next button
            const next = candidates.find((item) => /next|continue/i.test(item.text) && item.height < 100);
            if (next && !next.el.disabled) {
                return { ok: true, method: 'next-button', point: getPoint(next.el) };
            }

            // If we saw a title but found no clickable child or card, report it to wait
            if (overlayTitle) return { ok: false, hasOverlay: true };

            return undefined;
        })()`;

        const weakExpr = `(async () => {
            const isVisible = (el) => {
                if (!el || !el.isConnected) return false;
                const style = window.getComputedStyle(el);
                const hasSize = el.offsetWidth > 0 || el.offsetHeight > 0 || el.getClientRects().length > 0;
                return hasSize && style.visibility !== 'hidden' && style.display !== 'none' && parseFloat(style.opacity || '1') > 0;
            };
            const normalize = (value) => (value || '').replace(/\\s+/g, ' ').trim();
            const all = [...document.querySelectorAll('a, button, div, span')].filter(isVisible);
            const login = all.find(el => {
                const text = normalize(el.innerText || el.textContent || '');
                const r = el.getBoundingClientRect();
                return (/log in|sign in/i.test(text) || /antigravity:\\s*unauthenticated/i.test(text)) && r.width < 220 && r.top < 65 && r.left < 1100;
            });
            if (login) {
                const r = login.getBoundingClientRect();
                console.log('IDE: [eval-weak] Found top-bar-login: "' + normalize(login.innerText || login.textContent).slice(0, 20) + '"');
                return { ok: true, method: 'top-bar-login', point: { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } };
            }
            return undefined;
        })()`;

        let step = await evalInContexts(cdp, strongExpr);
        
        // Only click top-bar if no strong target AND NO overlay presence AND we haven't clicked too much
        if (!step && topBarClickCount < 3) {
            console.log(`IDE: [startLoginFlow] Loop ${attempt}: No strong target. Checking weak workbench login...`);
            step = await evalInContexts(cdp, weakExpr);
        } else if (step && !step.ok && step.hasOverlay) {
             console.log(`IDE: [startLoginFlow] Loop ${attempt}: Overlay seen but not clickable yet. Waiting...`);
             step = null;
        }

        if (step?.ok) {
            console.log(`IDE: [startLoginFlow] Step: ${step.method} at (${step.point.x}, ${step.point.y})`);
            if (step.method === 'top-bar-login') topBarClickCount++;
            
            await dispatchClick(step.point);
            
            // Wait based on action type
            let waitTime = 3000;
            if (step.method === 'top-bar-login') waitTime = 8000;
            if (step.method === 'direct-google' || step.method === 'google-image') waitTime = 15000;

            await new Promise(r => setTimeout(r, waitTime));
            
            // Check immediately after likely launch action
            if (step.method === 'direct-google' || step.method === 'google-image' || step.method === 'sidebar-login') {
                const quickCheck = readExternalCapture(startTimeSec);
                if (quickCheck) return { ok: true, url: quickCheck };
            }
        } else {
            console.log(`IDE: [startLoginFlow] Loop ${attempt}: No target visible. Driving fallback...`);
            const onboardingClicked = await clickOnboardingButtons(cdp);
            if (!onboardingClicked) {
                await new Promise(r => setTimeout(r, 2000));
            }
        }
    }

    // Final poll
    const finalUrl = await pollTargets(3) || readExternalCapture(startTimeSec);
    if (finalUrl) return { ok: true, url: finalUrl };

    return { ok: false, reason: 'auth_url_not_found' };
}

async function isAuthenticated(cdp) {
    return await evalInContexts(cdp, `(() => {
        const text = (document.body.innerText || '').toLowerCase();
        const hasSignedInText = /signed in as|plan status|credits:|manage subscription|billing|usage/i.test(text);
        const hasProfile = !!document.querySelector('.profile-icon, .avatar, [aria-label*="Profile"], .user-profile');
        const loginBtn = [...document.querySelectorAll('button, a')]
            .find((el) => /log in|sign in/i.test(el.innerText || el.textContent || '') && el.offsetParent !== null && el.getBoundingClientRect().top < 100);
        return (hasSignedInText || hasProfile) && !loginBtn;
    })()`);
}

async function injectExternalUri(cdp, uri) {
    const safeUri = JSON.stringify(uri);
    const result = await evalInContexts(cdp, `(async () => {
        const target = ${safeUri};
        if (!target || typeof target !== 'string' || !target.startsWith('antigravity://')) {
            return { ok: false, reason: 'invalid_uri' };
        }

        const resolvePath = (obj, path) => path.split('.').reduce((acc, key) => (acc && acc[key] !== undefined ? acc[key] : undefined), obj);
        const callCandidates = [
            'handleExternalUri',
            'handleOpenUrl',
            'openExternalUrl',
            'processExternalUri',
            'processOpenUrl',
            'antigravity.handleExternalUri',
            'antigravity.openExternalUrl',
            '__ANTIGRAVITY__.handleExternalUri',
            '__ANTIGRAVITY__.openExternalUrl'
        ];

        for (const candidate of callCandidates) {
            try {
                const fn = resolvePath(window, candidate);
                if (typeof fn === 'function') {
                    const out = await fn(target);
                    return { ok: true, via: 'function:' + candidate, outputType: typeof out };
                }
            } catch (_) {}
        }

        const events = ['ag-external-open', 'external-open', 'open-url', 'app:open-url'];
        for (const eventName of events) {
            try {
                window.dispatchEvent(new CustomEvent(eventName, { detail: target }));
                window.dispatchEvent(new MessageEvent('message', { data: { type: eventName, url: target, target } }));
            } catch (_) {}
        }

        try {
            window.postMessage({ type: 'external-open', url: target, target }, '*');
            window.postMessage({ type: 'open-url', url: target, target }, '*');
        } catch (_) {}

        try {
            const anchor = document.createElement('a');
            anchor.href = target;
            anchor.style.display = 'none';
            document.body.appendChild(anchor);
            anchor.click();
            anchor.remove();
            return { ok: true, via: 'anchor-click' };
        } catch (_) {}

        return { ok: true, via: 'events-only' };
    })()`);

    return result || { ok: false, reason: 'inject_failed' };
}

/** Type a message into the active chat and submit it */
async function injectPrompt(cdp, text) {
    // Proactively try to open the chat if it's missing
    await ensureChatOpen(cdp);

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

/**
 * Open a folder in the IDE workspace.
 * The most reliable way in a headless setup is to restart the IDE with the new workspace argument.
 * This function signals the caller to do so by returning { ok: false, needsRestart: true, path }.
 * The bot will then restart the systemd ag-ide unit with the new argument via WorkingDirectory.
 */
async function openFolder(cdp, folderPath) {
    // Try to use the VS Code File menu > Open Folder command via keyboard shortcut
    // This only works if the IDE has focus but is the ToS-safest approach.
    const safePath = JSON.stringify(folderPath);
    const result = await evalInContexts(cdp, `(async () => {
        // Try the internal API if available in this context
        try {
            if (typeof require !== 'undefined') {
                const { commands, Uri } = require('vscode');
                await commands.executeCommand('vscode.openFolder', Uri.file(${safePath}), false);
                return { ok: true, method: 'vscode_api' };
            }
        } catch (e) {}
        return { ok: false, reason: 'vscode_api_unavailable' };
    })()`);

    if (result?.ok) return result;
    // Signal the bot to restart the IDE service with the new folder
    return { ok: false, needsRestart: true, path: folderPath };
}

/** Fetch the list of available AI models by opening the model dropdown */
async function listModels(cdp) {
    await ensureChatOpen(cdp);

    const models = await evalInContexts(cdp, `(async () => {
        try {
            const MODEL_KEYWORDS = ["gemini", "claude", "gpt", "llama", "deepseek", "o1", "o3", "sonnet", "opus", "haiku", "flash"];
            const MODE_KEYWORDS = ["planning", "agent", "ask", "chat", "code", "fast"];
            const SELECTOR_KEYWORDS = [...MODEL_KEYWORDS, "model", "3.1", "3.5", "4", "4.1"];
            const EXCLUDED_OPTION_LABELS = ["model", "new", "see plans", "enable overages", "dismiss", "copy", "review changes", "exit code 1"];
            const CHAT_SELECTORS = ["#cascade", "#conversation", "#chat", '[data-testid="conversation"]', '[data-testid="chat"]'];
            const normalize = (value) => (value || "").replace(/\\s+/g, " ").trim();
            const lower = (value) => normalize(value).toLowerCase();
            const textOf = (el) => normalize((el && (el.innerText || el.textContent)) || "");
            const isVisible = (el) => !!el && el.offsetParent !== null && window.getComputedStyle(el).visibility !== "hidden";
            const isSidebar = (el) => !!el && !!el.closest('.monaco-pane-view, .pane-body, .explorer-folders-view, [aria-label*="Explorer"]');
            const hasAnyKeyword = (text, keywords) => keywords.some(k => text.includes(k));
            const cleanLabel = (value) => normalize(value)
                .replace(/[⚠△▲]/g, "")
                .replace(/\\bNew\\b/gi, "")
                .replace(/\\s+/g, " ")
                .trim();
            const looksLikeOptionLabel = (value) => {
                const label = cleanLabel(value);
                const labelLower = lower(label);
                if (!label || label.length < 4 || label.length > 90 || label.includes('\\n')) return false;
                if (EXCLUDED_OPTION_LABELS.includes(labelLower)) return false;
                if (/^(hi|fast)$/i.test(label)) return false;
                if (!/[a-z]/i.test(label)) return false;
                return true;
            };
            const chatContainers = CHAT_SELECTORS.map(sel => document.querySelector(sel)).filter(Boolean);
            const inChat = (el) => chatContainers.some(container => container === el || container.contains(el));
            const editors = Array.from(document.querySelectorAll('div[contenteditable="true"], [role="textbox"][contenteditable="true"]'))
                .filter(el => isVisible(el) && !el.closest('.monaco-editor'));
            const editor = editors.length > 0 ? editors[editors.length - 1] : null;
            const editorRect = editor && editor.getBoundingClientRect ? editor.getBoundingClientRect() : null;

            const clickableAncestor = (el) => {
                let node = el;
                for (let i = 0; node && i < 6; i++, node = node.parentElement) {
                    const style = window.getComputedStyle(node);
                    if (
                        node.tagName === "BUTTON" ||
                        node.getAttribute("role") === "button" ||
                        node.getAttribute("role") === "option" ||
                        node.getAttribute("role") === "menuitem" ||
                        node.getAttribute("aria-haspopup") ||
                        style.cursor === "pointer"
                    ) {
                        return node;
                    }
                }
                return el;
            };

            const scoreSelector = (el) => {
                if (!isVisible(el) || isSidebar(el)) return -1;
                const txt = lower(textOf(el));
                if (!txt || txt.length > 80 || !hasAnyKeyword(txt, SELECTOR_KEYWORDS)) return -1;

                const rect = el.getBoundingClientRect();
                let score = 0;
                const hasModelKeyword = hasAnyKeyword(txt, MODEL_KEYWORDS);
                const hasModeKeyword = hasAnyKeyword(txt, MODE_KEYWORDS);
                if (inChat(el)) score += 120;
                if (rect.top > window.innerHeight * 0.45) score += 50;
                if (el.getAttribute("aria-haspopup")) score += 40;
                if (el.matches('[data-testid="model-selector"]')) score += 200;
                if (el.tagName === "BUTTON" || el.getAttribute("role") === "button") score += 25;
                if (hasModelKeyword) score += 160;
                if (txt.includes("model")) score += 80;
                if (hasModeKeyword && !hasModelKeyword) score -= 120;
                if (editorRect) {
                    const verticalDistance = Math.abs(rect.top - editorRect.bottom);
                    score += Math.max(0, 120 - Math.round(verticalDistance));
                    if (rect.left > editorRect.left) score += 30;
                }
                score += Math.max(0, Math.round(rect.top));
                return score;
            };

            const selectorCandidates = Array.from(document.querySelectorAll('button, [role="button"], [aria-haspopup], .cursor-pointer, div, span'))
                .map(el => clickableAncestor(el))
                .map(el => ({ el, score: scoreSelector(el) }))
                .filter(item => item.score >= 0)
                .sort((a, b) => b.score - a.score);

            const sel = selectorCandidates.length > 0 ? selectorCandidates[0].el : null;
            if (!sel) return null;

            if (sel.focus) sel.focus();
            sel.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
            sel.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
            sel.click();
            sel.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
            sel.dispatchEvent(new MouseEvent('click', { bubbles: true }));

            await new Promise(r => setTimeout(r, 1200));

            const selectorRect = sel.getBoundingClientRect();
            const MODEL_TEXT_HINTS = [...MODEL_KEYWORDS, "medium", "thinking", "high", "low"];
            const getFloatingRoot = (node) => {
                let curr = node;
                let found = null;
                for (let i = 0; curr && i < 12; i++, curr = curr.parentElement) {
                    const style = window.getComputedStyle(curr);
                    const zIndex = parseInt(style.zIndex || "0", 10);
                    if (style.position === "fixed" || style.position === "absolute" || zIndex >= 10 || /z-\\d+/.test(curr.className || "")) {
                        found = curr;
                    }
                }
                return found;
            };

            const modelLeaves = Array.from(document.querySelectorAll('*')).filter(node => {
                if (!isVisible(node) || isSidebar(node) || node === sel) return false;
                if (node.children.length > 0) return false;
                const label = cleanLabel(textOf(node));
                const labelLower = lower(label);
                return looksLikeOptionLabel(label) && hasAnyKeyword(labelLower, MODEL_TEXT_HINTS);
            });

            const grouped = new Map();
            for (const leaf of modelLeaves) {
                const root = getFloatingRoot(leaf);
                if (!root) continue;
                const key = root;
                if (!grouped.has(key)) grouped.set(key, []);
                grouped.get(key).push(leaf);
            }

            const rootEntries = Array.from(grouped.entries()).map(([root, leaves]) => {
                const rootStyle = window.getComputedStyle(root);
                const rootRect = root.getBoundingClientRect();
                const zIndex = parseInt(rootStyle.zIndex || "0", 10);
                const isFloatingPopup = rootStyle.position === "fixed" || rootStyle.position === "absolute" || zIndex >= 100;
                const isCompactPopup = rootRect.width >= 150 && rootRect.width <= 500 && rootRect.height >= 80 && rootRect.height <= 500;
                if (!isFloatingPopup || !isCompactPopup) return null;

                const seen = new Set();
                const items = [];

                for (const leaf of leaves) {
                    const label = cleanLabel(textOf(leaf));
                    const labelLower = lower(label);
                    if (seen.has(labelLower)) continue;
                    seen.add(labelLower);

                    const clickTarget = clickableAncestor(leaf);
                    const rect = clickTarget.getBoundingClientRect();
                    if (!rect.width || !rect.height) continue;

                    items.push({
                        label,
                        distance: Math.abs(rect.left - selectorRect.left) + Math.abs(rect.top - selectorRect.bottom),
                        inOverlay: true
                    });
                }

                const opacity = parseFloat(rootStyle.opacity || "1");
                const pointerEventsAuto = rootStyle.pointerEvents !== "none";
                let score = items.length * 100;
                score += Math.round(opacity * 50);
                score += pointerEventsAuto ? 40 : -40;
                score += Math.max(0, zIndex);
                score += Math.max(0, 200 - Math.round(Math.abs(rootRect.top - selectorRect.bottom)));

                return { root, items, score };
            }).filter(entry => entry && entry.items.length > 0)
              .sort((a, b) => b.score - a.score);

            const items = rootEntries.length > 0 ? rootEntries[0].items : [];

            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

            const uniqueItems = items
                .sort((a, b) => Number(b.inOverlay) - Number(a.inOverlay) || a.distance - b.distance || a.label.localeCompare(b.label))
                .map(item => item.label);

            return uniqueItems.length > 0 ? uniqueItems : null;
        } catch(e) { return null; }
    })()`);
    return models || [];
}

/** Switch to a model by partial name match */
async function selectModel(cdp, namePart) {
    const safe = JSON.stringify(namePart.toLowerCase());
    return await evalInContexts(cdp, `(async () => {
        try {
            const MODEL_KEYWORDS = ["gemini", "claude", "gpt", "llama", "deepseek", "o1", "o3", "sonnet", "opus", "haiku", "flash"];
            const MODE_KEYWORDS = ["planning", "agent", "ask", "chat", "code", "fast"];
            const SELECTOR_KEYWORDS = [...MODEL_KEYWORDS, "model", "3.1", "3.5", "4", "4.1"];
            const EXCLUDED_OPTION_LABELS = ["model", "new", "see plans", "enable overages", "dismiss", "copy", "review changes", "exit code 1"];
            const CHAT_SELECTORS = ["#cascade", "#conversation", "#chat", '[data-testid="conversation"]', '[data-testid="chat"]'];
            const normalize = (value) => (value || "").replace(/\\s+/g, " ").trim();
            const lower = (value) => normalize(value).toLowerCase();
            const textOf = (el) => normalize((el && (el.innerText || el.textContent)) || "");
            const isVisible = (el) => !!el && el.offsetParent !== null && window.getComputedStyle(el).visibility !== "hidden";
            const isSidebar = (el) => !!el && !!el.closest('.monaco-pane-view, .pane-body, .explorer-folders-view, [aria-label*="Explorer"]');
            const hasAnyKeyword = (text, keywords) => keywords.some(k => text.includes(k));
            const cleanLabel = (value) => normalize(value)
                .replace(/[⚠△▲]/g, "")
                .replace(/\\bNew\\b/gi, "")
                .replace(/\\s+/g, " ")
                .trim();
            const looksLikeOptionLabel = (value) => {
                const label = cleanLabel(value);
                const labelLower = lower(label);
                if (!label || label.length < 4 || label.length > 90 || label.includes('\\n')) return false;
                if (EXCLUDED_OPTION_LABELS.includes(labelLower)) return false;
                if (/^(hi|fast)$/i.test(label)) return false;
                if (!/[a-z]/i.test(label)) return false;
                return true;
            };
            const chatContainers = CHAT_SELECTORS.map(sel => document.querySelector(sel)).filter(Boolean);
            const inChat = (el) => chatContainers.some(container => container === el || container.contains(el));
            const editors = Array.from(document.querySelectorAll('div[contenteditable="true"], [role="textbox"][contenteditable="true"]'))
                .filter(el => isVisible(el) && !el.closest('.monaco-editor'));
            const editor = editors.length > 0 ? editors[editors.length - 1] : null;
            const editorRect = editor && editor.getBoundingClientRect ? editor.getBoundingClientRect() : null;

            const clickableAncestor = (el) => {
                let node = el;
                for (let i = 0; node && i < 6; i++, node = node.parentElement) {
                    const style = window.getComputedStyle(node);
                    if (
                        node.tagName === "BUTTON" ||
                        node.getAttribute("role") === "button" ||
                        node.getAttribute("role") === "option" ||
                        node.getAttribute("role") === "menuitem" ||
                        node.getAttribute("aria-haspopup") ||
                        style.cursor === "pointer"
                    ) {
                        return node;
                    }
                }
                return el;
            };

            const scoreSelector = (el) => {
                if (!isVisible(el) || isSidebar(el)) return -1;
                const txt = lower(textOf(el));
                if (!txt || txt.length > 80 || !hasAnyKeyword(txt, SELECTOR_KEYWORDS)) return -1;

                const rect = el.getBoundingClientRect();
                let score = 0;
                const hasModelKeyword = hasAnyKeyword(txt, MODEL_KEYWORDS);
                const hasModeKeyword = hasAnyKeyword(txt, MODE_KEYWORDS);
                if (inChat(el)) score += 120;
                if (rect.top > window.innerHeight * 0.45) score += 50;
                if (el.getAttribute("aria-haspopup")) score += 40;
                if (el.matches('[data-testid="model-selector"]')) score += 200;
                if (el.tagName === "BUTTON" || el.getAttribute("role") === "button") score += 25;
                if (hasModelKeyword) score += 160;
                if (txt.includes("model")) score += 80;
                if (hasModeKeyword && !hasModelKeyword) score -= 120;
                if (editorRect) {
                    const verticalDistance = Math.abs(rect.top - editorRect.bottom);
                    score += Math.max(0, 120 - Math.round(verticalDistance));
                    if (rect.left > editorRect.left) score += 30;
                }
                score += Math.max(0, Math.round(rect.top));
                return score;
            };

            const selectorCandidates = Array.from(document.querySelectorAll('button, [role="button"], [aria-haspopup], .cursor-pointer, div, span'))
                .map(el => clickableAncestor(el))
                .map(el => ({ el, score: scoreSelector(el) }))
                .filter(item => item.score >= 0)
                .sort((a, b) => b.score - a.score);

            const sel = selectorCandidates.length > 0 ? selectorCandidates[0].el : null;
            if (!sel) return { ok: false, reason: 'selector_not_found' };

            if (sel.focus) sel.focus();
            sel.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
            sel.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
            sel.click();
            sel.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
            sel.dispatchEvent(new MouseEvent('click', { bubbles: true }));
            await new Promise(r => setTimeout(r, 1200));

            const selectorRect = sel.getBoundingClientRect();
            const MODEL_TEXT_HINTS = [...MODEL_KEYWORDS, "medium", "thinking", "high", "low"];
            const getFloatingRoot = (node) => {
                let curr = node;
                let found = null;
                for (let i = 0; curr && i < 12; i++, curr = curr.parentElement) {
                    const style = window.getComputedStyle(curr);
                    const zIndex = parseInt(style.zIndex || "0", 10);
                    if (style.position === "fixed" || style.position === "absolute" || zIndex >= 10 || /z-\\d+/.test(curr.className || "")) {
                        found = curr;
                    }
                }
                return found;
            };

            const modelLeaves = Array.from(document.querySelectorAll('*')).filter(node => {
                if (!isVisible(node) || isSidebar(node) || node === sel) return false;
                if (node.children.length > 0) return false;
                const label = cleanLabel(textOf(node));
                const labelLower = lower(label);
                return looksLikeOptionLabel(label) && hasAnyKeyword(labelLower, MODEL_TEXT_HINTS);
            });

            const grouped = new Map();
            for (const leaf of modelLeaves) {
                const root = getFloatingRoot(leaf);
                if (!root) continue;
                const key = root;
                if (!grouped.has(key)) grouped.set(key, []);
                grouped.get(key).push(leaf);
            }

            const rootEntries = Array.from(grouped.entries()).map(([root, leaves]) => {
                const rootStyle = window.getComputedStyle(root);
                const rootRect = root.getBoundingClientRect();
                const zIndex = parseInt(rootStyle.zIndex || "0", 10);
                const isFloatingPopup = rootStyle.position === "fixed" || rootStyle.position === "absolute" || zIndex >= 100;
                const isCompactPopup = rootRect.width >= 150 && rootRect.width <= 500 && rootRect.height >= 80 && rootRect.height <= 500;
                if (!isFloatingPopup || !isCompactPopup) return null;

                const seen = new Set();
                const options = [];

                for (const leaf of leaves) {
                    const label = cleanLabel(textOf(leaf));
                    const labelLower = lower(label);
                    if (seen.has(labelLower)) continue;
                    seen.add(labelLower);

                    const clickTarget = clickableAncestor(leaf);
                    const rect = clickTarget.getBoundingClientRect();
                    if (!rect.width || !rect.height) continue;

                    options.push({
                        label,
                        labelLower,
                        clickTarget,
                        distance: Math.abs(rect.left - selectorRect.left) + Math.abs(rect.top - selectorRect.bottom),
                        inOverlay: true
                    });
                }

                const opacity = parseFloat(rootStyle.opacity || "1");
                const pointerEventsAuto = rootStyle.pointerEvents !== "none";
                let score = options.length * 100;
                score += Math.round(opacity * 50);
                score += pointerEventsAuto ? 40 : -40;
                score += Math.max(0, zIndex);
                score += Math.max(0, 200 - Math.round(Math.abs(rootRect.top - selectorRect.bottom)));

                return { root, options, score };
            }).filter(entry => entry && entry.options.length > 0)
              .sort((a, b) => b.score - a.score);

            const options = rootEntries.length > 0 ? rootEntries[0].options : [];

            const target = options
                .sort((a, b) => Number(b.inOverlay) - Number(a.inOverlay) || a.distance - b.distance || a.label.localeCompare(b.label))
                .find(item => item.labelLower.includes(${safe}));

            if (target) {
                const clickTarget = target.clickTarget;
                clickTarget.click();
                clickTarget.dispatchEvent(new MouseEvent('click', { bubbles: true }));
                return { ok: true, selected: target.label };
            }

            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            return { ok: false, reason: 'model_not_found' };
        } catch(e) { return { ok: false, reason: 'error: ' + e.message }; }
    })()`);
}


/** Detect pending "Allow" / "Run Code" / "Accept" dialogs */
async function detectPendingPrompts(cdp) {
    return await evalInContexts(cdp, `(() => {
        const roots = [document];
        const nodes = [];
        while (roots.length) {
            const root = roots.pop();
            nodes.push(...root.querySelectorAll('button, [role="button"], [role="menuitem"], a, div, span'));
            for (const el of root.querySelectorAll('*')) {
                if (el.shadowRoot) roots.push(el.shadowRoot);
            }
        }

        const isVisible = (el) => {
            if (!el) return false;
            const rect = el.getBoundingClientRect();
            const style = window.getComputedStyle(el);
            return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
        };

        const labelOf = (el) => [
            el.getAttribute?.('aria-label') || '',
            el.getAttribute?.('title') || '',
            el.getAttribute?.('data-testid') || '',
            el.value || '',
            el.innerText || '',
            el.textContent || ''
        ].join(' ').replace(/\s+/g, ' ').trim();

        const approvalRx = /\b(always\s+run|always\s+allow|accept\s+all|approve\s+all|allow|run|accept|approve)\b/i;
        const match = nodes.find(el => {
            if (!isVisible(el)) return false;
            const label = labelOf(el);
            return approvalRx.test(label);
        });

        if (match) {
            return { found: true, label: labelOf(match) || 'Unknown action' };
        }
        return { found: false };
    })()`);
}

/** Click "Allow" / "Run Code" in a visible dialog */
async function clickAllow(cdp) {
    return await evalInContexts(cdp, `(() => {
        const roots = [document];
        const nodes = [];
        while (roots.length) {
            const root = roots.pop();
            nodes.push(...root.querySelectorAll('button, [role="button"], [role="menuitem"], a, div, span'));
            for (const el of root.querySelectorAll('*')) {
                if (el.shadowRoot) roots.push(el.shadowRoot);
            }
        }

        const isVisible = (el) => {
            if (!el) return false;
            const rect = el.getBoundingClientRect();
            const style = window.getComputedStyle(el);
            return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
        };

        const labelOf = (el) => [
            el.getAttribute?.('aria-label') || '',
            el.getAttribute?.('title') || '',
            el.getAttribute?.('data-testid') || '',
            el.value || '',
            el.innerText || '',
            el.textContent || ''
        ].join(' ').replace(/\s+/g, ' ').trim();

        const approvalRx = /\b(always\s+run|always\s+allow|accept\s+all|approve\s+all|allow|run|accept|approve)\b/i;
        const match = nodes.find(el => {
            if (!isVisible(el)) return false;
            const label = labelOf(el);
            return approvalRx.test(label);
        });

        if (match) {
            const clickTarget = match.closest?.('button, [role="button"], [role="menuitem"], a') || match;
            clickTarget.scrollIntoView?.({ block: 'center', inline: 'center' });
            clickTarget.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
            clickTarget.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
            clickTarget.click?.();
            return { ok: true, label: labelOf(match) };
        }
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
    const result = await cdp.call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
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
    const MAX = 180; // 6 minutes at 2s poll interval

    await new Promise(r => setTimeout(r, 2000)); // Let the UI start generating

    const timer = setInterval(async () => {
        // If the WS died mid-generation, abort the loop
        if (cdp.isClosed()) {
            clearInterval(timer);
            onTimeout();
            return;
        }

        checks++;
        if (checks > MAX) {
            clearInterval(timer);
            onTimeout();
            return;
        }

        try {
            const busy = await isGenerating(cdp);
            if (!busy) {
                clearInterval(timer);
                await new Promise(r => setTimeout(r, 800)); // Let final render settle
                const text = await getLastResponse(cdp);
                onDone(text || '');
            }
        } catch (_) {
            // Polling error — likely WS dropped; be patient for 3 more tries
            checks += 3;
        }
    }, 2000);

    return () => clearInterval(timer);
}

/** Detect and click/press common onboarding/welcome buttons */
async function clickOnboardingButtons(cdp) {
    const expr = `(async () => {
        const keywords = /Skip onboarding|Trust|Next|Get Started|Finish|Done|Start|Continue|Explore|Skip/i;
        const buttons = [...document.querySelectorAll('button, .monaco-button, a[role="button"]')].filter(b => 
            keywords.test(b.innerText || b.textContent || '') && b.offsetParent !== null
        );
        
        if (buttons.length === 0) return { clicked: false, reason: 'no_buttons' };

        // Priority ranking
        const skip = buttons.find(b => /skip onboarding/i.test(b.innerText || b.textContent || ''));
        const trust = buttons.find(b => /trust/i.test(b.innerText || b.textContent || ''));
        const next = buttons.find(b => /next/i.test(b.innerText || b.textContent || ''));
        const other = buttons[0];

        const btn = skip || trust || next || other;
        
        if (btn) {
            if (btn.disabled) btn.disabled = false;
            btn.classList.remove('disabled');
            const label = (btn.innerText || btn.textContent || '').trim();
            btn.click();
            return { clicked: true, label };
        }
        return { clicked: false, reason: 'no_target' };
    })()`;
    
    const result = await evalInContexts(cdp, expr);
    if (result && result.clicked) {
        // Fallback: also send Enter
        await cdp.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
        await new Promise(r => setTimeout(r, 100));
        await cdp.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
        return true;
    }
    return false;
}

module.exports = {
    evalInContexts,
    discoverCDP,
    listTargets,
    connectCDP,
    ensureChatOpen,
    startLoginFlow,
    isAuthenticated,
    injectExternalUri,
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
    clickOnboardingButtons,
};
