# postman-proxy

> **Русская версия: [README.ru.md](README.ru.md)**

OpenAI-compatible local proxy that lets any OpenAI-compatible client (opencode, Cursor, custom scripts) use Postman's Agent Mode (Postbot) as a model backend. No CLI, no SDK — just an HTTP bridge between your client and the Postman gateway.

> Unofficial project, not affiliated with Postman Inc. Your Postman tokens stay on your machine — they are never sent to any server other than `gateway.postman.com`.

## How it works

```
opencode / any OpenAI-compatible client
        │  POST /v1/chat/completions
        ▼
postman-proxy (localhost:8317)
        │  gateway.postman.com/chat (x-access-token auth)
        ▼
Postman Agent Mode (Postbot)
```

The proxy:
- speaks the OpenAI Chat Completions protocol (stream and non-stream),
- maps agent tool calls (file read/edit, shell) to opencode-native tools,
- keeps Postman conversation sessions per client context and recovers from stuck sessions,
- tracks per-account usage (quota, request counts) in the dashboard,
- supports multiple accounts with failover and per-account enable/disable.

## Requirements

- Node.js 18+ (fetch/AbortSignal)
- A Postman Desktop account with Agent Mode / Postbot access (paid tier)
- Your Postman `x-access-token` and workspace id

## Setup

1. Clone and install nothing — there are no dependencies, it's pure Node.

2. Create `accounts.json` from the template:

   ```
   copy accounts.example.json accounts.json
   ```

   Fill in your Postman `x-access-token` (sniff it from Postman Desktop: DevTools → network → `gateway.postman.com/chat` → Request headers → `x-access-token`) and your workspace id (the UUID in the workspace URL). The file is gitignored and never committed.

3. Start the proxy:

   ```
   node postman-proxy.mjs
   ```

   Dashboard: http://localhost:8317/ — manage accounts, models, toggle accounts on/off, test them, copy ready-made configs.

4. Connect your client — the dashboard shows ready snippets for opencode, omnirouter, curl and python. For opencode:

```jsonc
// opencode.json
{
  "provider": {
    "postman": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Postman Agent",
      "options": {
        "baseURL": "http://localhost:8317/v1",
        "apiKey": "postman-proxy"
      },
      "models": {
        "GPT_56_SOL": { "name": "GPT_5.6_SOL", "limit": { "context": 1000000, "output": 32000 }, "reasoning": true },
        "CLAUDE_OPUS_48_BEDROCK": { "name": "CLAUDE_OPUS_4.8", "limit": { "context": 1000000, "output": 32000 }, "reasoning": true }
      }
    }
  }
}
```

## Configuration

### `.env` (optional, all values fall back to defaults)

| Variable | Description |
| --- | --- |
| `POSTMAN_ACCESS_TOKEN` | used to seed a default account when `accounts.json` does not exist |
| `DEFAULT_WORKSPACE` | workspace id fallback for accounts without one |
| `POSTMAN_USER_ID` / `POSTMAN_TEAM_ID` | your Postman account ids for the `referer` header |
| `PROXY_API_KEY` | key clients must send (default `postman-proxy`) |
| `PORT` | listen port (default `8317`) |
| `DEBUG=1` | verbose debug logging |

### Accounts

Multiple accounts are supported; each has its own token, workspace, models, folder and options (web access, auto-run, thinking level, failover). Accounts can be disabled without deleting — disabled accounts are excluded from routing, `/v1/models` and failover. Manage them in the dashboard or via the panel API (`GET/POST /api/accounts`, `PUT/DELETE /api/accounts/:id`, `POST /api/accounts/:id/test`).

## Security notes

- `accounts.json`, `.env`, `stats.json` and the debug log are gitignored — secrets never leave your machine.
- The proxy blocks reading of sensitive files (`.env`, keys, credentials) and dangerous shell commands by default.
- The Postman token is your Postman session credential — treat it like a password. If it leaks, rotate it by re-authenticating in Postman Desktop.

## Tests

```
node tests/smoke.mjs          # endpoints + chat (stream and non-stream)
node tests/smoke.mjs --deep   # also exercises the tool loop (uses quota)
```

## License

MIT
