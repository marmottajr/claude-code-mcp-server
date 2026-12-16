# claude-code-mcp

## What it is

A small **MCP** (Model Context Protocol) server with **zero dependencies** (only built-in `node:` modules) that lets an AI assistant (the "Grok Bot") launch **Claude Code** tasks **asynchronously** on the Mac mini.

- `claude_start_task` returns a `job_id` immediately; Claude runs in a detached *worker* process (it survives the MCP server exiting).
- The result is saved to disk and can be queried by ID.
- When the task finishes, an optional **webhook** (HMAC-signed) notifies the bot.
- Never uses `--dangerously-skip-permissions` or the `bypassPermissions` mode.

## Requirements

- Node.js **>= 20** (tested with 22).
- Claude Code CLI installed and **logged in** for the Mac mini user (`claude` on the PATH, e.g. `~/.local/bin/claude`). Tested with version 2.1.x.
- `git`.

## Installation on the Mac mini

```bash
cd ~/projetos
git clone git@github.com:marmottajr/claude-code-mcp-server.git claude-code-mcp   # via SSH
cd claude-code-mcp
node bin/claude-code-mcp.js init        # creates ~/.claude-code-mcp/ (700) and config.json (600)
$EDITOR ~/.claude-code-mcp/config.json  # adjust the keys (see below)
chmod 600 ~/.claude-code-mcp/config.json
npm test                                # optional: runs the test suite
```

There is no `npm install`: the project has no dependencies.

**Connecting the client (recommended: HTTPS connector):** the client (the Grok Bot or another assistant) uses this MCP as a **remote connector**:

- HTTP server **only on `127.0.0.1:8765`**, kept running by the LaunchAgent `local.claude-code-mcp-http` (starts with the Mac);
- **Dedicated Cloudflare Tunnel** (Docker container `claude-code-mcp-cloudflared`) publishing HTTPS at `https://<hostname>.example.com/mcp` (e.g. `https://claude-a1b2c3d4e5.example.com/mcp`);
- a **Bearer** key (`http_token`) required on every request.

If you already run other MCP connectors behind Cloudflare Tunnels, use the same design but with a **dedicated tunnel and token** for this one (do not reuse another connector's tunnel or token). The connector **does not open any public port**: the server only listens on `127.0.0.1` and the tunnel is an **outbound** connection from the Mac mini to Cloudflare. Step by step in [Transport](#transport) and [Reproducible deployment](#reproducible-deployment-https-connector). **stdio** remains available as an alternative for local testing (see "Transport").

The server **refuses to start** if `config.json` is readable/writable by group or others (`mode & 077 != 0`) — the error message points to `chmod 600`. If the file does not exist, defaults apply (no webhook).

## Configuration

File: `~/.claude-code-mcp/config.json` (the directory can be changed with the `CLAUDE_CODE_MCP_HOME` variable). All keys are optional. Values of the form `"<...>"` or an empty string are treated as "not configured". Example with placeholders (see also `config.example.json`):

```json
{
  "allowed_roots": ["~/projetos"],
  "claude_bin": "claude",
  "max_concurrent": 2,
  "default_timeout_seconds": 1800,
  "max_timeout_seconds": 7200,
  "webhook_url": "https://example.invalid/hook",
  "webhook_secret": "<FILL_IN>",
  "webhook_token": null,
  "webhook_timeout_seconds": 10,
  "webhook_max_attempts": 3,
  "http_token": "<FILL_IN>",
  "extra_allowed_tools": [],
  "extra_disallowed_tools": [],
  "model": null,
  "setting_sources": "user",
  "auto_update": true,
  "update_check_interval_hours": 8,
  "update_timeout_seconds": 300,
  "update_command": null
}
```

| Key | Default | Description |
|---|---|---|
| `allowed_roots` | `["~/projetos"]` | Roots where repositories may live. Relative names use the first one. |
| `claude_bin` | `"claude"` | Claude Code executable (looked up on the PATH; the child's PATH gets `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin` added). |
| `max_concurrent` | `2` | Maximum number of tasks running at the same time (the rest stay `queued`). |
| `default_timeout_seconds` | `1800` | Default timeout per task. |
| `max_timeout_seconds` | `7200` | Cap for `timeout_seconds` (larger values are reduced). |
| `webhook_url` | `null` | http(s) URL that receives `job.finished`. |
| `webhook_secret` | `null` | HMAC-SHA256 secret. If set, every delivery is signed with two headers: `X-Claude-MCP-Signature` (timestamp + body) and `X-Hub-Signature-256` (GitHub style, body only). See [Webhook](#webhook). |
| `webhook_token` | `null` | Optional. If set, sent as `Authorization: Bearer <token>`; if `null`/empty, it is not sent. |
| `webhook_timeout_seconds` | `10` | Timeout of each attempt. |
| `webhook_max_attempts` | `3` | Maximum number of attempts. |
| `http_token` | `null` | Bearer required for the HTTP transport (min. 16 characters). Generate it with `openssl rand -hex 32`. |
| `extra_allowed_tools` | `[]` | Extra allowed tools (**`work` mode only**). Items in the base deny list are ignored. |
| `extra_disallowed_tools` | `[]` | Extra denials (added to the base list, in both modes). |
| `model` | `null` | Default model (`--model`), e.g. `"sonnet"`. |
| `setting_sources` | `"user"` | Value of `--setting-sources`: comma-separated list of `user`, `project`, `local`. The default `"user"` does **not** load `.claude/settings.json` / `settings.local.json` from the target repository. Including `project`/`local` lets the repository widen permissions — avoid it. |
| `auto_update` | `true` | Automatic Claude Code updates (see "Automatic Claude Code updates"). `false` turns it off. |
| `update_check_interval_hours` | `8` | Minimum interval between checks (≈ 3 per day). Minimum `1`. |
| `update_timeout_seconds` | `300` | Maximum time for the update command; when exceeded, the process is killed and the attempt counts as `failed`. |
| `update_command` | `null` | Argv (array of strings, **no shell**) of the update command. `null`/absent = `[claude_bin, "update"]`. |

Secrets are never printed: `list`/`status`, errors and tool outputs mask/strip these values.

## Tools and parameters

Every tool response comes as `content: [{type:"text", text:<JSON>}]` and also in `structuredContent`. Validation errors come back as a result with `isError: true`.

### 1. `claude_start_task`

| Parameter | Type | Required | Notes |
|---|---|---|---|
| `repository` | string | yes | Absolute path, `~/...` or a name relative to the first root (e.g. `"example-repo"`). |
| `request` | string | yes | Request for Claude (max. 50000 characters). |
| `mode` | `"read_only"` \| `"work"` | no | Default `read_only`. |
| `timeout_seconds` | integer | no | Capped at `max_timeout_seconds`. |
| `model` | string | no | E.g. `"opus"`. |

```json
{"name":"claude_start_task","arguments":{"repository":"example-repo","request":"Review the authentication module and point out bugs.","mode":"read_only"}}
```
Response:
```json
{"job_id":"job_20261208140501123_a1b2c3d4e5f6","status":"queued","mode":"read_only","repository":"/Users/YOUR_USER/projetos/example-repo","created_at":"2026-12-08T14:05:01.123Z","timeout_seconds":1800}
```

### 2. `claude_get_task`

| Parameter | Type | Default |
|---|---|---|
| `job_id` | string (required) | |
| `include_result` | boolean | `true` |
| `max_result_chars` | integer | `20000` |

```json
{"name":"claude_get_task","arguments":{"job_id":"job_20261208140501123_a1b2c3d4e5f6"}}
```
Returns all task fields (see "Task data"), with `request` truncated to 500 characters (`request_truncated`) and `result` truncated to `max_result_chars` (`result_truncated`).

### 3. `claude_continue_task`

| Parameter | Type | Required | Notes |
|---|---|---|---|
| `job_id` | string | yes | A **finished** task (`completed` or `failed`) that has a `session_id`. |
| `request` | string | yes | New request in the same conversation (`--resume`). |
| `mode` | string | no | Default: the mode of the original task. |
| `timeout_seconds` | integer | no | |

```json
{"name":"claude_continue_task","arguments":{"job_id":"job_20261208140501123_a1b2c3d4e5f6","request":"Now fix bug 2 and run the tests.","mode":"work"}}
```
Creates a **new** `job_id` with `parent_job_id` and `resumed_session_id`. Refuses if the original task is still `queued`/`running`.

### 4. `claude_list_tasks`

| Parameter | Type | Default |
|---|---|---|
| `limit` | integer (1–100) | `20` |
| `status` | `queued`\|`running`\|`completed`\|`failed` | all |

```json
{"name":"claude_list_tasks","arguments":{"limit":10,"status":"completed"}}
```
Returns `{"jobs":[{"job_id","status","mode","repository","parent_job_id","created_at","finished_at","exit_code","request_preview"}]}` (newest first; `request_preview` with 120 characters).

## Modes

Claude is run without a shell (`spawn` with argv), with `-p --output-format json --permission-prompts none --setting-sources user` in both modes:

- `--permission-prompts none`: headless execution — nobody answers permission prompts; anything that would ask for confirmation is automatically denied (the task never stalls waiting).
- `--setting-sources user` (configurable via `setting_sources`): only the user settings (`~/.claude/settings.json`) are loaded; `.claude/settings.json` and `.claude/settings.local.json` **inside the target repository are ignored**, so a repository cannot widen its own permissions.

The prompt is sent via **stdin** (instead of as an argument), because `--allowedTools`/`--disallowedTools` are variadic in Claude Code 2.1.x and could "swallow" a positional prompt. The tool lists are passed as **a single comma-separated argument**.

### `read_only` (default)

- `--permission-mode dontAsk`: anything not pre-approved in `--allowedTools` is denied.
- Allowed: `Read, Grep, Glob, LS, Bash(git status:*), Bash(git diff:*), Bash(git log:*), Bash(git show:*), Bash(ls:*), Bash(cat:*), Bash(wc:*), Bash(head:*), Bash(tail:*)`.
- Denied: `Write, Edit, MultiEdit, NotebookEdit` + base list.
- `--append-system-prompt` stating that this is a read-only review and nothing must be modified.

### `work`

- `--permission-mode acceptEdits`.
- Allowed: `Read, Grep, Glob, LS, Write, Edit, MultiEdit, Bash(git status:*), Bash(git diff:*), Bash(git log:*), Bash(git show:*), Bash(git add:*), Bash(git commit:*), Bash(ls:*), Bash(cat:*), Bash(mkdir:*), Bash(npm test:*), Bash(npm run:*), Bash(npx tsc:*), Bash(pytest:*)` + `extra_allowed_tools`.
- Denied: base list + `Bash(node:*), Bash(python3:*), Bash(make:*), Bash(go test:*), Bash(go build:*)` (they run arbitrary code; they cannot be re-enabled through `extra_allowed_tools`) + `extra_disallowed_tools`.
- In both modes, the path guard (`PreToolUse` hook, see Security) restricts file tools and Bash paths to the task's repository.

### Base deny list (always, in both modes; configuration cannot remove it)

`Bash(rm:*), Bash(rm -rf:*), Bash(sudo:*), Bash(su:*), Bash(git push:*), Bash(git reset --hard:*), Bash(git clean:*), Bash(git checkout -- :*), Bash(git branch -D:*), Bash(git rebase:*), Bash(git remote:*), Bash(chmod:*), Bash(chown:*), Bash(curl:*), Bash(wget:*), Bash(ssh:*), Bash(scp:*), Bash(launchctl:*), Bash(defaults:*), Bash(fdesetup:*), Bash(pmset:*), Bash(diskutil:*), Bash(dd:*), Bash(mv:*), Bash(kill:*), Bash(pkill:*), Bash(osascript:*), WebFetch, WebSearch`

`--dangerously-skip-permissions` and `bypassPermissions` are **never** used (the code throws an error if either appears in the argv).

> **Warning:** by default (`setting_sources: "user"`) the target repository's `.claude/settings.json` / `settings.local.json` are **not** loaded, so they cannot add permissions. The **user** settings (`~/.claude/settings.json` on the Mac mini) are still loaded and can add permissions — keep them lean. Deny rules (`deny` / `--disallowedTools`) take precedence over allow rules, so the base list still applies. Denied tools show up in the task's `permission_denials`. Also note that `npm test`, `npm run`, `pytest` and `npx tsc` run arbitrary code from the repository (not contained by the path guard): use `work` only on trusted repositories.

## Allowed repositories

- Accepted input: absolute path, `~/...` or a name relative to the first root (`"example-repo"` → `~/projetos/example-repo`).
- Rejected: empty, NUL character, any `..` segment.
- The path is resolved with `realpath` (follows symlinks, real case on macOS) and must be **strictly inside** a root (the root itself is refused). Comparison is case-insensitive on macOS.
- A symlink in `~/projetos` that points outside is refused.
- It must be an existing directory and a git *work tree*.

## Task data

Everything lives in `~/.claude-code-mcp/` (directories 700, files 600):

```
config.json
jobs/<job_id>.json          # task state (atomic write: tmp + rename)
logs/<job_id>.stdout.log    # raw JSON output from claude
logs/<job_id>.stderr.log
slots/slot-N.lock           # concurrency locks (contain the worker PID)
update-state.json           # state of the automatic Claude Code update
update.lock                 # exclusive lock while an update is running (contains the PID)
```

Job fields: `job_id, status (queued|running|completed|failed), mode, repository, request, model, parent_job_id, resumed_session_id, session_id, result, is_error, exit_code, signal, error, cost_usd, num_turns, duration_ms, changed_files [{path, change}], permission_denials [{tool_name, input_preview}], git_head_before, git_head_after, created_at, started_at, finished_at, timeout_seconds, worker_pid, claude_pid, stdout_log, stderr_log, webhook {status, attempts, last_status_code, last_error, delivered_at, last_attempt_at}, claude_update`.

- `claude_update`: result of the update check done by the worker before running Claude: `{checked: true, result: "updated"|"up_to_date"|"failed", version_before, version_after, error}` or `{checked: false, reason: "not_due"|"disabled"|"busy"|"locked"}`. Returned by `claude_get_task`.

- `changed_files`: files committed between the previous and the subsequent HEAD (`change: "committed:A|M|D"`) plus files whose status in `git status --porcelain` or whose content (sha1) changed (`change` = porcelain code, e.g. `"M"`, `"??"`, or `"clean"`). If two tasks run on the same repository at the same time, the changes may get mixed.
- If a worker dies, the task is marked `failed` with `error: "worker process died"` on the next read.
- `session_id` is saved even on failure, to allow `claude_continue_task`.
- `permission_denials`: summary of the tools Claude tried to use and that were denied (from `permission_denials` in the JSON output). At most 50 items; `input_preview` is the `command` (for `Bash`) or the `tool_input` JSON, truncated to 200 characters. Useful to find out what to allow in `extra_allowed_tools`.

Command line:

```bash
node bin/claude-code-mcp.js list [--limit 20] [--status completed]
node bin/claude-code-mcp.js status <job_id>
```

To delete manually (with nothing running): `rm ~/.claude-code-mcp/jobs/<job_id>.json ~/.claude-code-mcp/logs/<job_id>.*`. To clear everything: delete `jobs/` and `logs/` (keep `config.json`).

## Webhook

Sent when the task finishes (`completed` or `failed`), if `webhook_url` is configured. http(s) only; redirects are not followed.

Body (no result text and no full paths — the bot fetches the details with `claude_get_task`):

```json
{"event":"job.finished","job_id":"job_...","status":"completed","exit_code":0,"mode":"work","repository_name":"example-repo","parent_job_id":null,"finished_at":"2026-12-08T14:20:00.000Z","is_error":false}
```

Headers:

```
Content-Type: application/json
User-Agent: claude-code-mcp/<version>
X-Claude-MCP-Event: job.finished
X-Claude-MCP-Delivery: <uuid>          (same on every attempt — use it to deduplicate)
X-Claude-MCP-Timestamp: <unix seconds>
X-Claude-MCP-Signature: sha256=<hex>   (if webhook_secret)
X-Hub-Signature-256: sha256=<hex>      (if webhook_secret)
Authorization: Bearer <webhook_token>  (if webhook_token)
```

With `webhook_secret` set, every delivery carries **two** HMAC-SHA256 signatures using the same secret; the receiver verifies whichever one it knows how to verify:

| Header | Signed content | Anti-replay |
|---|---|---|
| `X-Claude-MCP-Signature` | `timestamp + "." + rawBody` (timestamp from `X-Claude-MCP-Timestamp`) | Yes (reject old timestamps) |
| `X-Hub-Signature-256` | only the `rawBody`, no timestamp — same format as GitHub | No (deduplicate by `X-Claude-MCP-Delivery`) |

Both are `sha256=` + hexadecimal and are computed over the **raw** body exactly as sent (the same string as the POST body). Without `webhook_secret`, neither header is sent; without `webhook_secret` and `webhook_token`, the webhook is still sent, just unauthenticated.

### Grok Bot

The Grok Bot webhook verifies **`X-Hub-Signature-256`** (GitHub style) and does **not** verify `X-Claude-MCP-Signature`. Recommended configuration:

```json
{
  "webhook_url": "https://<Grok Bot routine endpoint>",
  "webhook_secret": "<routine secret>",
  "webhook_token": null
}
```

This way the request carries only the signature, without `Authorization`. Note: the Grok Bot receiver **also accepts** `Authorization: Bearer` with the same key, so anyone holding the key can call the webhook without a signature; leaving `webhook_token` empty only prevents this server from sending the key itself on every request — it does not block that access on the receiver side. Protect the secret as a credential.

### Verification

`X-Claude-MCP-Signature`: `HMAC-SHA256(webhook_secret, timestamp + "." + rawBody)` in hexadecimal. Verification in Node (use the **raw** body, before `JSON.parse`):

```js
import crypto from 'node:crypto';

function verify(secret, headers, rawBody, toleranceSeconds = 300) {
  const ts = headers['x-claude-mcp-timestamp'];
  const sig = headers['x-claude-mcp-signature'] || '';
  if (Math.abs(Date.now() / 1000 - Number(ts)) > toleranceSeconds) return false; // anti-replay
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex');
  const a = Buffer.from(sig), b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
```

`X-Hub-Signature-256` (GitHub style, no timestamp):

```js
function verifyHub(secret, headers, rawBody) {
  const sig = headers['x-hub-signature-256'] || '';
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(sig), b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
```

(The `src/webhook.js` module exports `verifySignature({secret, timestamp, rawBody, signature})` and `verifyGithubSignature({secret, rawBody, signature})` with the same logic, plus `signPayload(secret, timestamp, rawBody)` and `signGithubPayload(secret, rawBody)`.)

Retries: up to `webhook_max_attempts` (default 3), waiting 1 s, 3 s, 9 s between them; timeout of `webhook_timeout_seconds` per attempt. A 2xx response = delivered. Each attempt updates `job.webhook`. **A webhook failure never re-runs the task** — the job stays `completed`/`failed` and the bot can poll for it.

## Automatic Claude Code updates

Claude Code on the Mac mini uses the native installer (`~/.local/bin/claude` → `~/.local/share/claude/versions/<version>`). The server keeps it up to date by itself, about **three times a day**, without ever disrupting a task:

1. When a task arrives (`claude_start_task` or `claude_continue_task`), the **first thing** the worker does — before taking a concurrency slot and before running `claude` — is check whether `update_check_interval_hours` (default **8 h**) has elapsed since the last check (`last_check_at`).
2. **If it has not:** it checks nothing and proceeds with the task immediately (`claude_update: {checked: false, reason: "not_due"}`).
3. **If it has:** it runs the update command, without a shell — by default:

   ```
   [claude_bin, "update"]      # e.g.: claude update  ("Check for updates and install if available")
   ```

   (configurable in `update_command`, e.g. `["/Users/YOUR_USER/.local/bin/claude", "update"]`). The version is read with `claude --version` before and after (first `x.y.z` in the output). Result:
   - `updated` — the command succeeded and the version changed;
   - `up_to_date` — the command succeeded and the version is the same;
   - `failed` — non-zero exit code, command not found, unreadable version afterwards, or timeout (`update_timeout_seconds`, default 300 s: the process group receives SIGTERM and, after 5 s, SIGKILL).
4. **A failure never blocks the task:** any error (including internal exceptions) is recorded and the task continues normally. A failed check **counts as a check** (updates `last_check_at`), so it is retried only at the next interval, not on every task.

**It never updates while another task is running and never interrupts a running `claude`:**

- Only one process updates at a time: exclusive lock `~/.claude-code-mcp/update.lock` (created with `O_EXCL`, contains the PID; a lock from a dead process is recovered).
- After taking the lock, if any slot (`slots/slot-N.lock`) is held by a live process — i.e. another `claude` is running — it **does not update**: it records `last_result: "skipped_busy"` and `last_attempt_at`, **without** touching `last_check_at` (the next incoming task tries again), releases the lock and moves on (`reason: "busy"`).
- While a live `update.lock` exists, workers **wait** before taking a slot, so no `claude` starts in the middle of an update (the task stays `queued` during that time).
- Two tasks arriving together trigger at most **one** update: the second one finds the lock (`reason: "locked"`) or the freshly written `last_check_at` (`not_due`).

**On-disk state:** `~/.claude-code-mcp/update-state.json` (mode 600, atomic write; survives restarts):

| Field | Meaning |
|---|---|
| `last_check_at` | Last completed check (successful or failed). Basis for the interval. |
| `last_attempt_at` | Last attempt (includes `skipped_busy`). |
| `last_result` | `updated` \| `up_to_date` \| `failed` \| `skipped_busy` \| `disabled` |
| `version_before` / `version_after` | Versions read before/after. |
| `last_error` | Error from the last check (max. 1000 characters, secrets stripped). |
| `last_success_at` | Last check without failure. |
| `consecutive_failures` | Consecutive failures (reset on the next success). |
| `history` | Last 20 attempts `{at, result, version_before, version_after, error, forced}`. |

**Command line:**

```bash
node bin/claude-code-mcp.js update-status          # shows the state, the file path and the effective command
node bin/claude-code-mcp.js update-check           # runs the same logic now (respects the interval)
node bin/claude-code-mcp.js update-check --force   # ignores the interval, but still won't update if a task is running
```

**How to turn it off:** `"auto_update": false` in `config.json` (tasks then get `claude_update: {checked: false, reason: "disabled"}` and nothing is run). With `auto_update: false`, `update-check` also does nothing; only `update-check --force` runs it manually. To check less often, increase `update_check_interval_hours` (e.g. `24`).

## How the Grok Bot queries by ID

1. `claude_start_task` → receives a `job_id` immediately (`status: "queued"`).
2. The `job.finished` webhook signals when it is done (verify the signature).
3. `claude_get_task {job_id}` → reads `status`, `result`, `changed_files`, `error`...
4. If the webhook fails or is not configured: poll with `claude_get_task` (e.g. every 30–60 s) until `completed`/`failed`.
5. Lost the ID? Use `claude_list_tasks` to recover recent tasks.
6. To continue the conversation: `claude_continue_task {job_id, request}` → new `job_id`.

## Transport

The recommended default is the **HTTPS connector** (a): local HTTP server + dedicated Cloudflare Tunnel + Bearer. Options (b), (c) and (d) are documented as alternatives. In every case, **never expose port 8765 publicly** (no port forwarding on the router, no listening on `0.0.0.0`) and **never use `tailscale funnel`**.

**(a) HTTPS connector via Cloudflare Tunnel (recommended default).**

```
MCP client ──HTTPS + Bearer──▶ Cloudflare (https://<hostname>.example.com/mcp)
                                     │ tunnel (OUTBOUND connection from the Mac mini)
                                     ▼
              container claude-code-mcp-cloudflared ──▶ http://host.docker.internal:8765
                                                              │
                     LaunchAgent local.claude-code-mcp-http ──┘ (node … http --port 8765, 127.0.0.1 only)
```

- **Server:** `node bin/claude-code-mcp.js http --port 8765`, listening **only** on `127.0.0.1`, kept running by the LaunchAgent `local.claude-code-mcp-http` (`RunAtLoad` + `KeepAlive`: starts with the Mac and is restarted if it crashes).
- **Tunnel:** a named Cloudflare Tunnel **dedicated** to this MCP, running in the Docker container `claude-code-mcp-cloudflared` (`deploy/tunnel/compose.yaml`). It publishes `https://<hostname>.example.com/mcp` (e.g. `https://claude-a1b2c3d4e5.example.com/mcp`).
- **Authentication:** `Authorization: Bearer <http_token>`. The `http_token` lives in `~/.claude-code-mcp/config.json`, with a copy in `~/.claude-code-mcp/secrets/http_token` (both mode 600). Never print or paste this value into logs/chats; it is what you register in the client.
- If you run other MCP connectors the same way, give this one its **own tunnel, tunnel token and hostname** — do not reuse anything from the others.
- **No public port is opened:** the server only listens on loopback and `cloudflared` makes outbound connections to Cloudflare.

In the client, register the connector with the URL `https://<hostname>.example.com/mcp` and the header `Authorization: Bearer <http_token>`.

**(b) Alternative: stdio** (useful for local testing or without a tunnel; **not** the recommended default). The client runs on the Mac mini, via remote access:

```bash
node ~/projetos/claude-code-mcp/bin/claude-code-mcp.js stdio
```

and talks over stdin/stdout (newline-delimited JSON; logs go only to stderr).

**(c) Alternative: local HTTP without a tunnel**, for clients on the Mac mini itself (same server as in (a), without `cloudflared`):

```bash
node bin/claude-code-mcp.js http --port 8765
```

**(d) Alternative: private tunnel (Tailscale)** pointing at the local HTTP server, reachable only on the tailnet:

```bash
tailscale serve --bg --https=443 http://127.0.0.1:8765   # do NOT use "tailscale funnel"
```

### HTTP server rules (apply to (a), (c) and (d))

- Always listens **only** on `127.0.0.1` (any other host is refused).
- Refuses to start without a configured `http_token` (minimum 16 characters).
- `POST /mcp` with `Authorization: Bearer <http_token>` and a JSON body (single message or batch; 1 MB limit). Notifications → `202`. Missing or wrong Bearer → `401`.
- Requests with an `Origin` header that is not localhost → `403` (rule kept behind the tunnel too; server-to-server clients do not send `Origin`).
- `GET /health` → `{"ok":true}` without authentication and without any data.

## Reproducible deployment (HTTPS connector)

The templates live in `deploy/` and **contain no secrets**:

| File | What it is |
|---|---|
| `deploy/launchd/local.claude-code-mcp-http.plist` | LaunchAgent template (placeholders `__HOME__` and `__NODE__`). |
| `deploy/install-launchagent.sh` | Generates the plist in `~/Library/LaunchAgents/` (backs it up if a different one already exists) and **prints** the `launchctl` commands — it does not run them and does not read secrets. |
| `deploy/tunnel/compose.yaml` | `cloudflared` (container `claude-code-mcp-cloudflared`), reading the tunnel token from `${CF_TUNNEL_TOKEN_FILE:-$HOME/.claude-code-mcp/secrets/cf_tunnel_token}`. |

`.gitignore` ignores `config.json`, `secrets/`, `*.token`, `http_token` and `cf_tunnel_token`.

**(a) Generate the `http_token`** (without printing the value):

```bash
umask 077
mkdir -p ~/.claude-code-mcp/secrets && chmod 700 ~/.claude-code-mcp/secrets
openssl rand -hex 32 > ~/.claude-code-mcp/secrets/http_token
chmod 600 ~/.claude-code-mcp/secrets/http_token
# writes it into config.json (atomic write, keeps 600), without showing the value:
node -e '
const fs = require("fs"), d = process.env.HOME + "/.claude-code-mcp", p = d + "/config.json";
const c = fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : {};
c.http_token = fs.readFileSync(d + "/secrets/http_token", "utf8").trim();
fs.writeFileSync(p + ".tmp", JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
fs.renameSync(p + ".tmp", p);'
chmod 600 ~/.claude-code-mcp/config.json
```

Rotating the token = repeat this step, restart the HTTP service (below) and update the client.

**(b) LaunchAgent** from `deploy/launchd`:

```bash
deploy/install-launchagent.sh                     # NODE_BIN=/path/to/node if it is not /opt/homebrew/bin/node
deploy/install-launchagent.sh --stdout            # only shows the generated plist, without writing it
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.claude-code-mcp-http.plist
curl -s http://127.0.0.1:8765/health              # {"ok":true}
```

The template assumes the repository is at `~/projetos/claude-code-mcp`. If the agent is already loaded, the script prints the `bootout`/`bootstrap`/`kickstart` sequence to apply the new version.

**(c) Dedicated Cloudflare Tunnel:**

1. In the Zero Trust dashboard (*Networks → Tunnels*), create a new **named** tunnel just for this MCP (type *Cloudflared*). Do not reuse a tunnel from another service.
2. Under *Public hostnames* (ingress): `<hostname>.example.com` → service `http://host.docker.internal:8765`. The final (catch-all) rule must be `http_status:404`.
3. Copy the tunnel token and save it **outside git**, without echoing it to the terminal:

   ```bash
   umask 077
   mkdir -p ~/.claude-code-mcp/secrets && chmod 700 ~/.claude-code-mcp/secrets
   pbpaste > ~/.claude-code-mcp/secrets/cf_tunnel_token   # with the token in the clipboard
   chmod 600 ~/.claude-code-mcp/secrets/cf_tunnel_token
   ```

4. Start the container:

   ```bash
   docker compose -f deploy/tunnel/compose.yaml up -d
   docker logs --tail 50 claude-code-mcp-cloudflared   # should show "Registered tunnel connection"
   ```

5. Docker Desktop with **AutoStart** enabled (*Settings → General → Start Docker Desktop when you sign in*); with `restart: unless-stopped`, the tunnel comes back on its own after the Mac restarts.

**(d) DNS:** a `CNAME` record from `<hostname>` to `<tunnel-id>.cfargotunnel.com`, **proxied** (orange cloud). The dashboard usually creates it when you add the *public hostname*; double-check.

**(e) Zone Worker routes:** if your zone has a catch-all Worker route `*/*` (e.g. a router Worker that answers `404` for unknown hosts), it will intercept the new hostname before the request reaches the tunnel. Create a more specific route `<hostname>/*` **without a Worker** (script `null` / *None*). More specific routes take precedence over `*/*`. If the zone has no catch-all Worker route, skip this step.

**(f) Verification** (the token is read from the file and passed via `-H @-`, so it never appears on the command line or on screen):

```bash
URL=https://<hostname>.example.com/mcp
BODY='{"jsonrpc":"2.0","id":1,"method":"tools/list"}'

# no Bearer → 401
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$URL" -H 'Content-Type: application/json' -d "$BODY"
# wrong Bearer → 401
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$URL" -H 'Content-Type: application/json' -H 'Authorization: Bearer wrong-wrong-wrong' -d "$BODY"
# with Bearer → 200 and the 4 tools
printf 'Authorization: Bearer %s\n' "$(cat ~/.claude-code-mcp/secrets/http_token)" |
  curl -s -X POST "$URL" -H 'Content-Type: application/json' -H @- -d "$BODY" |
  node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).result.tools.map(t=>t.name).join("\n")))'
# → claude_start_task, claude_get_task, claude_continue_task, claude_list_tasks
# non-localhost Origin → 403
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$URL" -H 'Content-Type: application/json' -H 'Origin: https://example.com' -d "$BODY"
```

If you get a `404` from the zone's catch-all Worker (e.g. a "host not configured" message), the route from step (e) is missing; if you get `502/530`, the tunnel is up but the local service is not responding (check the LaunchAgent).

**(g) Operations and logs.** Do not restart the services needlessly: each task's worker is detached and survives server restarts, but an in-flight request is cut off. Restart only when `config.json` (e.g. a new `http_token`) or the code changes.

| What | Logs / state | Restart (only if needed) |
|---|---|---|
| HTTP server | `~/.claude-code-mcp/http.stderr.log`, `http.stdout.log`; `launchctl print gui/$(id -u)/local.claude-code-mcp-http` | `launchctl kickstart -k gui/$(id -u)/local.claude-code-mcp-http` |
| Tunnel | `docker logs --tail 100 claude-code-mcp-cloudflared`; status in the Zero Trust dashboard | `docker compose -f deploy/tunnel/compose.yaml restart` |
| Tasks | `~/.claude-code-mcp/jobs/`, `logs/` (see "Task data") | — |

To turn off remote access without touching anything else: `docker compose -f deploy/tunnel/compose.yaml down` (local HTTP keeps running on `127.0.0.1` only).

## Tests

```bash
npm test
```

Uses `node:test`. The tests do **not** call the real `claude` (they use `test/fixtures/fake-claude.js`) and **never** run the real `claude update`: the automatic update is tested with `test/fixtures/fake-updater.js` via `update_command` (and is turned off in the other tests). They create temporary git repositories and data directories in `os.tmpdir()` and never touch `~/.claude-code-mcp`.

Note: the script is `node --test test/*.test.js` (and not `node --test test/`), because on Node 22 `node --test test/` treats `test/` as a file and fails.

## Security

- No external dependencies; `claude` is run without a shell, with argv built in code.
- Never `--dangerously-skip-permissions`/`bypassPermissions`; fixed base deny list in both modes; `read_only` uses `--permission-mode dontAsk` and both modes use `--permission-prompts none` (nothing waits for confirmation; anything that would ask for it is denied).
- `--setting-sources user` by default: the target repository's `.claude/settings.json`/`settings.local.json` are not loaded and cannot widen permissions.
- Repositories restricted to `allowed_roots` after `realpath` (symlinks pointing outside and `..` are refused); `job_id` validated by regex before any disk access.
- `config.json` must be 600; data in 700 directories and 600 files; secrets masked/stripped from logs, errors and outputs.
- HTTP only on `127.0.0.1`, with the bearer compared in constant time; 1 MB limit; non-localhost `Origin` → 403. Remote access only through the connector (dedicated, outbound Cloudflare Tunnel with Bearer); never expose the port publicly and never use `tailscale funnel`.
- Deployment secrets (`http_token`, tunnel token) stay out of git, in mode-600 files under `~/.claude-code-mcp/` (`deploy/` only holds secret-free templates).
- Webhook without sensitive content, HMAC-signed: `X-Claude-MCP-Signature` with timestamp (anti-replay) and GitHub-style `X-Hub-Signature-256` over the raw body.
- Automatic Claude Code updates: command without a shell (argv), with a timeout, never during another task; failures are recorded and never block tasks.
- Limits: maximum time per task (SIGTERM and, after 10 s, SIGKILL on the process group) and `max_concurrent`.
- **Path guard (`PreToolUse` hook).** `allowed_roots` only validates the task directory; what restricts Claude's tools to that repository is `src/path-guard-hook.js`. For each task, the worker writes a settings file at `~/.claude-code-mcp/tmp/guard-<job_id>-<random>.json` (directory 700, file 600, deleted when the task ends, including on error/timeout) and passes it with `--settings`. This settings file registers the hook for `Read|Write|Edit|MultiEdit|NotebookEdit|LS|Glob|Grep|Bash`, invoked as `node path-guard-hook.js --repo <realpath of the repo> --mcp-home <data dir>` (single quotes escaped), with `timeout: 15`, `onFailure: "block"` (if the hook fails or times out, the tool is blocked) and `disableAllHooks: false`.
  - Each path (`file_path`, `notebook_path`, `path`, `pattern`/`glob` of Glob/Grep) is resolved relative to the `cwd`, with `~` expanded and symlinks followed component by component (including broken symlinks and `link/..`); the result must be the repository or lie inside it. Otherwise: `permissionDecision: "deny"` with the reason.
  - Always denied, even via a symlink inside the repository: `~/.ssh`, `~/.claude-code-mcp` and `$CLAUDE_CODE_MCP_HOME`/the data directory.
  - Bash: the command is tokenized shell-style (quotes, `\`, `;`, `&&`, `|`, `<`, `>`, `--opt=value`) and every path-like token (or one that exists in the `cwd`, e.g. a symlink) goes through the same check; globs are expanded and each match is checked. Since they cannot be resolved statically, the following are **denied**: `$( )`, backticks, any variable expansion (`$HOME`, `${...}`, `$1`, `$'...'`), brace expansion with `,`/`..`, `~user`, `=cmd` (zsh), `**`, `cd` with no argument/`cd -`, `pushd`/`popd`. `/dev/null`, `/dev/stdin`, `/dev/stdout` and `/dev/stderr` are allowed.
  - Fail-closed: invalid JSON on stdin or a missing/nonexistent `--repo` ⇒ deny. The hook never returns `allow`; when it does not object, the normal permission rules still apply.
- `work` mode **no longer** allows `node`, `python3`, `make`, `go test` and `go build` (they run arbitrary code and could read/write any file); they are on the deny list, which wins over `extra_allowed_tools`.
- **Remaining limitations:** `npm test`, `npm run`, `pytest` and `npx tsc` are still allowed in `work` mode and run repository code — which Claude itself can edit in that mode —, so that code is **not** contained by the hook (it only sees the command, not what the process does). The Bash check is static and best-effort. Use `work` only on trusted repositories (with the default `setting_sources`, their `.claude/settings.json` is ignored; if you include `project`/`local`, review them). Recommended follow-up: run `claude` under `sandbox-exec` (a profile restricting reads/writes to the repository) to also contain child processes.

## License

MIT. See [LICENSE](LICENSE).
