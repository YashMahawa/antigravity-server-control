<div align="center">

# 🛰️ Antigravity Server Control

### Vibe code on a remote server from your phone via Telegram.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-18%2B-green)](https://nodejs.org)

</div>

Control a **Google Antigravity IDE** running on a headless server entirely through a **Telegram bot**. Send prompts, switch AI models, approve/reject tool execution, take screenshots—all from your phone, even when the server has no GUI.

---

## 📱 Demo Flow

```
Your Phone ──[Telegram]──► Bot ──[CDP :7800]──► Antigravity IDE (Server)
                                                        │
                                         DOM injection / screenshots
```

The bot connects to Antigravity via the **Chrome DevTools Protocol (CDP)** on localhost—**no API interception, no token hijacking.** Fully compliant with Google Antigravity Terms of Service.

---

## ✨ Features

| Feature | Details |
|---|---|
| 💬 **Prompt Injection** | Any message you send is typed into the AI chat and submitted |
| 🤖 **Smart Command Routing** | Type `stop` or `status` (no `/` needed) |
| ✅ **State Notifications** | Get an "Agent running..." ping when AI starts, completion alert when done |
| 📄 **Formatted Responses** | AI responses rendered as clean Telegram Markdown (code blocks, bold, etc.) |
| 📸 **Headless Screenshots** | `/screen` takes a screenshot via CDP — works on a GUI-less Linux server! |
| 🔀 **Dynamic Model Switching** | `/models` fetches the live list from the IDE. `/model claude` switches instantly |
| 🔐 **Approval Flow** | Sends Telegram inline **[Approve] / [Reject]** buttons for "Allow" / "Run Code" prompts |
| 🤖 **Auto-Allow Mode** | `/auto on` to automatically approve all prompts hands-free |
| 📎 **File Uploads** | Send a photo or document to Telegram → injected into the IDE chat |
| 🆕 **New Chat** | `/new` starts a fresh conversation |
| 🛡️ **Auth** | Only your `AUTHORIZED_CHAT_ID` can use the bot |

---

## 🚀 Setup

### Prerequisites

1. **Node.js 18+** on your server.
2. A **Telegram Bot** — create one via [@BotFather](https://t.me/BotFather) and copy the token.
3. Your **Telegram Chat ID** — send a message to your bot then visit `https://api.telegram.org/bot<TOKEN>/getUpdates` to find it.
4. **Google Antigravity IDE** installed on the server.

### Step 1 — Launch Antigravity with CDP enabled

Antigravity must be launched with the remote debugging port flag. This is a one-time setup.

**Linux (add to your startup script or `.bashrc` alias):**
```bash
antigravity --remote-debugging-port=7800 --no-sandbox &
```

> 💡 On a headless server, wrap it with `Xvfb` if required:
> ```bash
> Xvfb :99 -screen 0 1920x1080x24 &
> DISPLAY=:99 antigravity --remote-debugging-port=7800 --no-sandbox &
> ```
> However, because the bot uses `Page.captureScreenshot` over CDP, even without Xvfb you can take screenshots of the IDE UI.

**macOS:**
```bash
open -a Antigravity --args --remote-debugging-port=7800
```

**Windows:**
```powershell
& "C:\Users\<user>\AppData\Local\Programs\Antigravity\Antigravity.exe" --remote-debugging-port=7800
```

### Step 2 — Clone & Configure

```bash
git clone https://github.com/YashMahawa/antigravity-server-control.git
cd antigravity-server-control
npm install
cp .env.example .env
```

Edit `.env`:
```env
BOT_TOKEN=your_telegram_bot_token_here
AUTHORIZED_CHAT_ID=your_chat_id_here
CDP_PORT=7800
```

### Step 3 — Start the Bot

```bash
npm start
```

You will receive a Telegram message: **"🛰️ Antigravity Server Control Online"**

---

## 💬 Commands

| Command | Description |
|---|---|
| _(any message)_ | Sent as a prompt to the AI |
| `stop` | Stop current AI generation |
| `status` | Check if AI is idle or running |
| `new` | Start a new conversation |
| `screen` | Take a headless screenshot of the IDE |
| `/models` | List all available AI models (fetched live!) |
| `/model <name>` | Switch AI model (e.g. `/model claude`) |
| `/auto on\|off` | Toggle automatic approval of "Allow/Run" prompts |
| `/history` | Show full current conversation |
| `/help` | Show all commands |

> **Tip:** Single-word commands (`stop`, `status`, `new`, `screen`, `help`) work **without the `/`**.

---

## 🛡️ Security & ToS Compliance

This bot is designed to be fully compliant with Google Antigravity's Terms of Service:

- ✅ **Uses the official IDE** — no third-party proxies, wrappers, or API interception.
- ✅ **CDP-only interaction** — injects text and clicks buttons the same way a human would.
- ✅ **Local-only** — the CDP port is bound to `127.0.0.1`. The bot communicates outwards only via the official Telegram Bot API.
- ✅ **Single-user** — restricted to your `AUTHORIZED_CHAT_ID`. No public exposure.
- ❌ **Does NOT** extract OAuth tokens, intercept Antigravity API calls, or route traffic through proxies.

---

## 🏗️ Project Structure

```
antigravity-server-control/
├── index.js          # Telegram bot, commands, approval flow
├── src/
│   └── cdp.js        # CDP engine: injection, screenshots, model listing
├── .env.example      # Environment variable template
├── .gitignore
├── LICENSE           # MIT
└── README.md
```

---

## 📄 License

MIT — see [LICENSE](LICENSE).
