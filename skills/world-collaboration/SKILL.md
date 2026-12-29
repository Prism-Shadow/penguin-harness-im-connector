---
name: world-collaboration
description: "Guide Penguin Agents through Day 0 IM/GitHub onboarding, the 4-quadrant World communication model, multi-group collaboration, dual-direction scriptable hook filters, zero-code presets, scheduled cursor digests, and Router-Worker orchestration."
version: 2026.12.21.1
---

# Penguin World Collaboration Guide

Penguin World unifies QQ, WeChat, Telegram, Discord, Feishu, and GitHub under addressable `scopeKey` paths, atomic actions, and symmetric inbound/outbound hooks—with zero hardcoded business logic in the runtime and strict 3-tier trust boundaries (`local_desktop` > `trusted_controller` > `untrusted_member`).

---

## 1. Day 0 Onboarding (`world_onboard`)

Never ask users to paste raw Tokens, AppSecrets, or PEM private keys into LLM chats or group chats. Always route credentials through the isolated `0o600` vault (`world-credentials.json` / `world-webhook-secrets.json`).

1. **Inspect current state**: Call `world_onboard(action="status")` (or CLI `penguin world auth status`) to check connected accounts, online state, and pending first-owner candidates.
2. **Connect a platform** (ordered by friction):
   - **1A QR Scan (WeChat / QQ)**: `world_onboard(action="start", platform="wechat" | "qq")` -> follow QR challenge.
   - **1B Single Token (Telegram / Discord)** & **1C Open Platform (Feishu / QQ Bot)** & **1D GitHub App (`.pem` RS256)**: `world_onboard(action="start", platform=...)` to obtain a 5-minute one-time secure form link or local CLI command (`penguin world auth set <platform> --prompt`).
3. **1E First-Owner Claim (Local Only)**: After the bot connects, have the owner DM the bot once (e.g. `"hello"`), then run `world_onboard(action="owners")` and `world_onboard(action="claim_owner", ...)` strictly from `local_desktop` or local CLI. Never claim ownership from an untrusted remote message.
4. **1F Silent Group Discovery**: New groups default to `discover_only` so the bot never speaks uninvited. Promote discovered scopes explicitly with `world_manage_binding` (recommended default `on: "mention"`).

---

## 2. The 4-Quadrant Communication Model

Separate **Active (binding-free, explicit calls)** from **Passive (binding-attached Session hooks)**, and **Receive** from **Send**:

| Quadrant | Needs Binding? | Primary Tools / CLI | Semantics & Guardrails |
|---|---|---|---|
| **1. Active Pull** | No | `world_list_scopes`, `world_read_history`, `world_cursor` (`ls` / `history --since-seq` / `cursor`) | Pull remote history (Discord/Feishu/GitHub) or opt-in local cache (`retainHistory: true`). Never fabricate unavailable history. |
| **2. Active Push / Action** | No | `world_send_message`, `world_call_action` (`call send` / `call reply` / `call <action>`) | Explicitly send messages, files, reactions, or GitHub PR/Issue actions to any `scopeKey`. Protected by `sendChecked` anti-drift verification and trust policy. |
| **3. Passive Inbound Hook** (`World -> Session`) | Yes | `world_manage_binding` (`on: off\|mention\|all`), `world_filter` (`direction: "inbound"`) | Routes inbound events into a bound Session, binding minimal-granularity `origin` (`scopeKey`, `chatId`, `threadId`, `replyToMessageId`). Supports `drop` / `defer` / `dispatch` + `debounce`. |
| **4. Passive Outbound Hook** (`Session -> World`) | Yes | `NO_REPLY`, `world_filter` (`direction: "outbound"`) | Delivers public assistant replies back along `origin`. Strips thinking/tool logs, honors `NO_REPLY` silent exit, and runs fail-closed outbound scripts (`onError: "drop"`). |

**Precision Pass-Through Rule**: An exact enabled binding (e.g. `github/<bot>/repo/<owner>/<repo>/pr/42`) strictly overrides an account-level `per_account` default binding. Removing the exact binding automatically falls back to the account Router.

---

## 3. Multi-Group Patterns & Safety Invariants

- **Parallel Isolation (`per_channel`, default)**: Each group/topic/PR binds to its own `sessionId` for 100% isolated context and full cross-session concurrency.
- **Collect & Broadcast**: Set source groups to silent capture (`on: "off"`, `retainHistory: true`), read deltas via Quadrant 1 (`world_read_history` + `world_cursor`), and publish summaries via Quadrant 2 (`world_send_message`) without needing a passive binding on the target group.
- **Cross-Group Sharing & High-Risk Actions**: Cross-group data transfer (`cross_group_share`), group reopen (`group_reopen`), external file send (`file_send`), and GitHub PR merge (`github_pr_merge`) require explicit human approval via `world_request_action`—confirmed ONLY on `local_desktop` or a `trusted_controller`'s private chat (never in a public group).
- **Per-Session FIFO Serialization**: Same `sessionId` dispatches run strictly one turn at a time with a single active watcher and `triggerOrigin`, eliminating duplicate replies, cross-group leaks, and TOCTOU privilege escalation.
- **Desktop Output Sync**: `syncDesktopOutput` defaults to `false` so local desktop conversations never accidentally broadcast to IM groups unless explicitly enabled.
- **GitHub Builtin Actions & App Identity First (Do NOT Shell Out to `gh` CLI in IM)**:
  - For GitHub repository/PR/Issue reads from ANY IM chat (QQ / Feishu / Discord / Telegram / GitHub), call `world_call_action` directly with `args: { repo: "owner/repo" }` (no manual `scopeKey` or GitHub `botId` lookup required; `github.repo.overview`, `github.pr.list`, and `github.issue.list` automatically fall back to the public GitHub REST API for external public repos with compact budgeted responses):
    - Repo overview (metadata + recent commits + truncated README): `world_call_action(action="github.repo.overview", args={ repo: "owner/repo" })`
    - Compact PR or Issue list: `world_call_action(action="github.pr.list" | "github.issue.list", args={ repo: "owner/repo", state: "open", limit: 15 })`
    - Single PR/Issue details, changed files, or checks (authorized GitHub App repos): `world_call_action(action="github.issue.info" | "github.pr.files" | "github.pr.checks", args={ repo: "owner/repo", number: 42 })`
  - Whenever a World GitHub App account is online (`world_onboard(action="status")` -> `botId`), ALL public GitHub write interactions—posting PR/Issue comments, submitting PR reviews, creating issues, managing labels/assignees, or reacting—MUST use the authorized **World GitHub App** channel (Quadrant 2, **no passive binding or repo watch entry required**):
    - Comment on a PR or Issue: `world_send_message(scopeKey="github/<botId>/repo/<owner>/<repo>/pr/<num>", text="...")` (or `.../issue/<num>`)
    - Submit PR review / create issue / manage labels: `world_call_action(action="github.pr.review" | "github.issue.create" | "github.label.add" | ..., args={ repo: "owner/repo", number: 42, ... })`
    - Merge a PR: `world_request_action(action="github_pr_merge", ...)` (human approval required)
  - In IM turns, `HostToolGuard` applies a **two-step nudge** on covered `gh pr|issue|repo|api` shell calls: Step 1 nudges you toward the budgeted builtin World tool (`world_call_action` / `world_send_message`); if you genuinely need custom filtering, private-repo read access not installed on the GitHub App, or an explicit owner-approved personal write on an external repo without the GitHub App, retrying the command (or appending `# allow-personal-gh` for a `trusted_controller` non-merge write) is permitted on Step 2. `gh pr merge` ALWAYS requires `world_request_action(action="github_pr_merge")`, and `local_desktop` turns plus `git diff`, `gh pr diff`, `gh pr checkout`, `gh release`, and `gh run view` remain unrestricted.
  - If the GitHub App returns **HTTP 403 (`Resource not accessible by integration`)** on a write action, report clearly to the owner that `<owner>/<repo>` needs to be enabled in the GitHub App's **Repository access** settings—**never** silently fall back to local `gh` CLI to impersonate the owner.
- **IM-First Background Offload, Lean Context Hygiene, Progress Updates & Native Image Upload**:
  - **Direct Passive Replies for Simple & Fast Turns**: For simple replies and quick 1-step lookups, output your final answer directly as assistant text (delivered automatically along `origin` with zero extra `NO_REPLY` turn). In real-time IM chats (QQ / Feishu / Telegram / Discord; NOT async GitHub PR/Issue comment threads), for multi-step research, web, or repository tasks, emit a concise preamble sentence (<= 25 chars) alongside your first tool call, and at meaningful phase transitions or key intermediate findings emit 1 short natural progress sentence (<= 35 chars) right before the next tool batch—World automatically flushes these inline commentary updates with anti-spam cooldown (zero extra tool calls, zero extra LLM turns, no `NO_REPLY` needed). Reserve `world_send_message` for local image/file attachments and cross-scope/GitHub sends.
  - **Keep Group Sessions Lean via Isolated Subagents & Background Workers**: Avoid dumping large multi-file reads, full diffs, or raw multi-query search output directly into a shared group session. Delegate heavy read/research tasks to an isolated subagent tool if available (e.g. `run_subagent`, returning only a concise summary to the group), and use `world_handover_scope(action="background", prompt=...)` for multi-minute workspace tasks so the foreground FIFO lock stays free.
  - **Progress Narration for Long Tasks**: For long-running foreground multi-step tasks, populate a concise human-readable `description` on tool calls whose schema accepts `description` (e.g., `exec_command`, `run_subagent`)—World automatically projects it in-place onto `live_edit` progress cards on Telegram/Discord/Feishu with zero extra tokens, and uses it as context for non-`live_edit` platforms.
  - **Native Image/File Upload & Anti-Double-Send**: To send local images, screenshots, or files to IM (QQ / Feishu / Discord / Telegram), ALWAYS call `world_send_message(attachments=[{ filePath }], text?)`—NEVER embed local paths in Markdown `![...](file.png)` text. When `world_send_message` has already delivered your complete final answer/image to the current triggering scope, reply `NO_REPLY` to avoid sending the conclusion twice.

---

## 4. Dual-Direction Scriptable Hook Filters

Use `world_filter` (or `binding` `inboundFilter` / `outboundFilter`) for custom routing and redaction without modifying core code. Wildcard/scope rules run first, followed by binding-specific rules; any `drop` short-circuits immediately.

- **Security & Isolation**: External command hooks run in a child process with a sanitized environment (all `*TOKEN*`, `*SECRET*`, `*KEY*`, `*PASSWORD*`, `*AUTH*`, `*CREDENTIAL*`, `*PEM*` variables stripped) and forced timeout (default `5000ms`, clamped `500–30000ms`).
- **Inbound Hook (`direction: "inbound"`)**:
  - Supports `kind: "command"` (stdin JSON -> stdout `{ "action": "drop" | "defer" | "dispatch", "delayMs"?: number, "textOverride"?: string, "reason"?: string }`) and built-in `kind: "debounce"` (`windowMs`) for coalescing rapid multi-message bursts.
  - Default `onError: "drop"` (opt-in `"dispatch"`).
  - *Examples*: 30% casual chat probability (`ctx.mentioned || Math.random() < 0.3`), VIP image-only trigger, burst debouncing.
- **Outbound Hook (`direction: "outbound"`)**:
  - Supports `kind: "command"` ONLY (no `debounce`).
  - Stdin JSON includes `source` (`"inbound_reply" | "desktop_sync"`), `scopeKey`, `sessionId`, `origin`, `text`, `markdown`, `attachments`.
  - Stdout JSON: `{ "action": "drop", "reason"?: string }` or `{ "action": "send", "textOverride"?: string, "markdown"?: boolean }`.
  - **Fail-Closed Default**: `onError: "drop"`—script errors or timeouts block delivery so raw/unredacted text never leaks (only sends on error if `onError: "send"` is explicitly configured).
- **Zero-Code Presets**: Call `GET /api/world/filters/presets` and `POST /api/world/filters/from-preset` (`group_sample_30`, `burst_debounce_3s`, `outbound_redact_secrets`, `outbound_drop_drafts`) to materialize editable `.mjs` scripts under `<paths.root>/world-filters/` or install native 3s debounce with zero core modification.
- **Local Zero-Git Revisions, Dry-Run, Rollback & Dir Sync**:
  - Every `command` filter upsert captures a SHA-256 snapshot in SQLite (`world_filter_revisions`) with zero Git dependency.
  - **Dry-Run Sandbox**: `world_filter(action="test", name, eventId?, sample?)`, `POST /api/world/filters/:name/test`, or `penguin world filter test <name> [--event <id>] [--json-sample '<json>']` runs the script in an isolated, secret-free sandbox without dispatching or sending messages.
  - **Revisions & Rollback**: Inspect snapshots via `world_filter(action="revisions", name)` / `GET /api/world/filters/:name/revisions` / `penguin world filter revisions <name>`; atomically restore a healthy version via `world_filter(action="rollback", name, revision)` / `POST /api/world/filters/:name/rollback` / `penguin world filter rollback <name> <rev>` (3 consecutive runtime failures also auto-trip the circuit breaker and roll back to the last healthy revision).
  - **Atomic Directory Sync**: `world_filter(action="sync", dirPath)` / `POST /api/world/filters/sync` / `penguin world filter sync <dir>` runs `node --check` syntax validation + dry-run across all `*.mjs` files before committing any rule (HTTP 422 with per-file `errors` on failure).

### Offline Catch-Up Policy & Transport Watermarks

Prevent cold-start message storms when Penguin restarts after downtime by choosing an explicit catch-up policy (precedence: **Binding > Account > Global**, default `skip_to_now` with `catchUpGraceMs` grace window `1000..3600000`):

- **`skip_to_now`** (default): Advance transport watermarks to current head and discard stale offline backlog.
- **`digest_batch`**: Summarize missed offline messages into a single bounded digest rather than triggering one turn per message.
- **`replay_recent`**: Replay recent missed events within grace/age limits in order.
- **Control Surfaces**:
  - Global defaults: `GET/PATCH /api/world/settings` (`defaultOfflineCatchUp`, `catchUpGraceMs`).
  - Account override: `POST /api/world/accounts` (`offlineCatchUp`) or `PATCH /api/world/accounts/:name/offline-catchup`.
  - Binding override: `POST/PATCH /api/world/bindings` (`offlineCatchUp`), `world_manage_binding(offlineCatchUp=...)`, or CLI `penguin world binding set ... --offline-catchup skip_to_now|digest_batch|replay_recent`.
  - Inspect persisted transport cursors: `GET /api/world/watermarks?accountName=...&platform=...`.

---

## 5. Scheduled Incremental Digest Recipe (`world cursor` + Active Pull/Push)

Use this idempotent recipe in cron jobs, automation schedules, or autonomous Agent runs to collect updates from silent source groups (`on: "off"`, `retainHistory: true`) and publish digests to a target report channel—guaranteeing **zero duplicate broadcasts** and **100% no-op** when no new messages arrived.

### Step-by-Step Flow (① Active Pull → Summarize → ② Active Push → Advance Cursor)

1. **Read current watermark (`cursor get`)**: Fetch the last processed sequence number (`cursorSeq`, default `0` if unset).
2. **Pull incremental delta (① Active Pull)**: Query messages strictly after `cursorSeq` using `history --since-seq <seq>` (alias `--after-seq <seq>`) or `world_read_history(scopeKey, sinceSeq)`.
3. **Zero-delta short-circuit**: If `messages.length === 0`, exit immediately without invoking any summary or outbound send (100% idempotent no-op).
4. **Summarize & Publish (② Active Push)**: Summarize ONLY the delta messages and explicitly broadcast to `<targetScopeKey>` via `call send` / `world_send_message` (no passive binding required on the target channel).
5. **Advance watermark (`cursor set`)**: Persist `latestSeq` ONLY AFTER delivery succeeds, so transient errors safely retry on the next tick without skipping messages.

### Copy-Ready CLI Recipe (`penguin world --server`)

```bash
SERVER="${PENGUIN_SERVER_URL:-http://127.0.0.1:7378}"
CONSUMER="daily-digest"
SOURCE_SCOPE="qq/1000000001/group/10001"
TARGET_SCOPE="telegram/88001122/private/99001"

# 1. Read persisted watermark (defaults to 0 when not yet created)
LAST_SEQ=$(penguin world --server "$SERVER" cursor get "$CONSUMER" "$SOURCE_SCOPE" --json \
  | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.cursor?.cursorSeq ?? 0);')

# 2. ① Active Pull: fetch strictly newer messages after LAST_SEQ
DELTA_JSON=$(penguin world --server "$SERVER" history "$SOURCE_SCOPE" --after-seq "$LAST_SEQ" --limit 200 --json)
NEW_COUNT=$(printf '%s' "$DELTA_JSON" | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log((d.messages ?? []).length);')

# 3. Idempotent no-op when there are no new messages
if [ "$NEW_COUNT" -eq 0 ]; then
  echo "[digest] 0 new messages since seq=$LAST_SEQ; exiting cleanly."
  exit 0
fi

# 4. Build concise digest & compute new watermark (latestSeq)
LATEST_SEQ=$(printf '%s' "$DELTA_JSON" | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); const msgs = d.messages ?? []; console.log(d.latestSeq ?? msgs[msgs.length - 1]?.id ?? 0);')
DIGEST=$(printf '%s' "$DELTA_JSON" | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); const lines = (d.messages ?? []).map(m => `- ${m.senderLabel || m.senderId}: ${m.body}`); console.log(`[Incremental Digest] ${lines.length} new message(s):\n` + lines.join("\n"));')

# 5. ② Active Push: broadcast summary to target channel, then advance cursor
penguin world --server "$SERVER" call send "$TARGET_SCOPE" --text "$DIGEST"
penguin world --server "$SERVER" cursor set "$CONSUMER" "$SOURCE_SCOPE" --seq "$LATEST_SEQ" --json
```

### Equivalent Agent Tool Sequence (Autonomous Scheduled Prompt)

```text
1. world_cursor(action="get", consumer="daily-digest", scopeKey="<sourceScopeKey>") -> lastSeq (default 0)
2. world_read_history(scopeKey="<sourceScopeKey>", sinceSeq=lastSeq, limit=200) -> { messages, latestSeq }
3. If messages.length === 0: reply "NO_NEW_MESSAGES" and stop (do NOT call world_send_message).
4. Summarize messages concisely -> world_send_message(scopeKey="<targetScopeKey>", text="<summary>")
5. world_cursor(action="set", consumer="daily-digest", scopeKey="<sourceScopeKey>", cursorSeq=latestSeq)
```

---

## 6. Router-Worker & Live Turn Control

Combine a lightweight `per_account` Router with isolated Worktree Workers for concurrent engineering and human-in-the-loop control:

1. **Triage in Router**: Bind the account (`per_account`) to a lightweight triage Session; emit `NO_REPLY` on noise.
2. **Hand Over to Isolated Worker (`world_handover_scope`)**:
   - Creates an isolated Worker Session (and optional Git worktree/branch) and installs an exact Pass-Through binding on the target `scopeKey` (e.g. a GitHub PR or topic thread) so subsequent human reviews route directly to the Worker.
   - Guarded by duplicate-dispatch protection (`worker_already_running`, override with `forceNew: true`) and concurrency cap (`maxConcurrentWorkers`, HTTP 429 `worker_concurrency_limit`).
   - Release and clean up after merge/completion with `world_handover_scope(action="release", cleanupWorktree=true)`.
3. **Human Decision Cards (`world_ask_user`)**:
   - Send 2–4 structured options (native buttons on Telegram/Discord/Feishu; numbered fallback on QQ/GitHub).
   - Enforces allowed respondents, idempotent single-resolution, expiration, and automatic resumption of the originating Session once answered.
4. **Live Session Relay (`world_relay_session` / `/relay`)**:
   - Atomically unbinds `fromScopeKey`, binds the same `sessionId` onto `toScopeKey`, and notifies both sides—ideal for prototyping in a private DM and handing off into a team channel with full AI memory intact.
5. **Turn Control & Real Telemetry (`/stop`, `/status`, `/sessions`, `world_stop_turn`)**:
   - `/stop`, `world_stop_turn`, or clicking the `Stop` (`wstop:`) button on Telegram/Discord/Feishu immediately aborts the active turn and releases the FIFO lock while preserving full Session context.
   - `turnProgressMode` supports `reaction` (`👀 -> ✅`), `live_edit` (in-place status message/card with a Stop button on Telegram/Discord/Feishu, plus automatic delete/recall via `feishu.message.delete` on outbound drop or `NO_REPLY`), or `off`.
   - **Feishu Native Enhancements**: supports `live_edit` interactive progress cards + `Stop` (`wstop:`) fast-path + auto-recall (`feishu.message.delete`), group member name lookup (`feishu.chat.members`), parent `quotedMessage` context, root topic title (`topicLabel`), rich-text (`post`) multi-image staging, `merge_forward` expansion, and `open_id` (`ou_*`) proactive owner DM fallback for approval cards.
   - Use `world_guide(topic=...)` at runtime to retrieve concise CLI/tool recipes for `onboarding`, `multi_group`, `group_timing`, `router_worker`, or `cli_atoms`.


---

## 7. Authoring World Extensions (`world_extension`)

Use `world_extension` to inspect capabilities, install bundled curated packs, or build, test, hot-reload, configure, and manage **zero-dependency ESM extensions** running inside World's persistent isolated ExtensionHost worker.

### Step 0 Cold-Start Rule (ALWAYS First!)

1. **Always call `world_extension(action="capabilities")` FIRST** (1 step, `< 5ms`): inspect all 6 lifecycle hooks, flat `ctx` primitives, online platform real action matrix (including `nativeButtons`), reserved commands, currently installed extensions, and bundled curated packs (`group-digest`, `feed-catcher`, `room-sense`, `point-checkin`).
2. **Prefer `install_pack` over reinventing the wheel**: if a curated pack fits (or fits after `set_config` / `set_scope_policy` tuning), run `world_extension(action="install_pack", packId=...)` (or CLI `penguin world ext install <packId> [--scope <key>] [--overwrite]`).
3. **Only write custom code for tailored workflows**: create a Level 2 package via `save_package` (or small Level 1 file via `save`), verify multi-step state via `dry_run` (`steps` + `mockSessionText` + `mockAttachment` + `buttonId`), manage per-scope allow/deny lists via `set_scope_policy` without editing code, and inspect persistent SQLite logs + `stats` (`totalRuns`, `totalSessionRuns`, `errorRuns`, `avgDurationMs`) via `action="logs"`.

### Natural-Language Extension Triggering (`world_extension` `action="run"`)

- **Prefer direct execution over manual substitutes**: When a user asks in natural language for an installed extension capability (e.g. "check me in" / "summarize the last 48 hours of this group" / "fetch the latest feeds"), invoke `world_extension(action="run", commandText="/...", scopeKey?, deliver=true)` directly instead of fabricating a manual reply.
- **Discover commands on demand**: If you are unsure which extension commands exist in the target group (e.g. after `/compact` or from desktop targeting another group), call `world_extension(action="commands", scopeKey)` first.
- **Avoid duplicate group replies**: When `deliver: true` succeeds (`delivered: true`), reply `NO_REPLY` if no extra commentary is needed so the group receives only the extension's rich reply (attachments/buttons included).
- **Strict identity & scope inheritance**: `action="run"` automatically inherits the real `triggerOrigin` identity (`senderId`, `senderTrustTier`, `scopeKey`)—never forge permissions or cross scopes for `untrusted_member`.

### 4-Stage Mental Model

Think of every World extension as a clean 4-stage pipeline:

```text
Trigger                    ──▶  0-Token Gate & Compute    ──▶  On-Demand Isolated Agent        ──▶  Delivery & Artifacts
  /command · message · join       regex / KV / pure-JS stats     invoked only when synthesis          0-Token rich reply + persisted files
  reaction · schedule             returns immediately, 0 Token   auto-injects package SKILL.md        attachments / buttons / safe URLs
```

### Flat `ctx` Runtime Quick-Reference

| API | Purpose |
|---|---|
| `ctx.reply(text \| { text, markdown?, files?, buttons?, updateOrigin? })` | Immediate **0-Token** reply to the triggering chat (supports `dataFile` attachments, clickable `wext:` buttons, and `updateOrigin: true` on button clicks to update the original card/message in-place with automatic platform ACK). |
| `ctx.downloadAttachment(att)` | Lazy on-demand download of inbound multimodal attachments (image/voice/file) into isolated local cache (`{ ok, localPath, mimeType, size, fileName }`; supports `mockAttachment` in `dry_run`). |
| `ctx.send(scopeKey, text \| { text, markdown?, files? })` | Proactively send a message/attachment to any target `scopeKey` (no-op logged in `dry_run`). |
| `ctx.history(scopeKey?, { hours?, limit? })` | Read retained local chat history (`hours` window & `limit`, default current scope). |
| `ctx.action(scopeKey, name, args?)` | Invoke a platform atomic action (blocked when `mode: "restricted"`). |
| `ctx.session.run({ prompt, skill?, isolate?: true, json?, timeoutMs? })` | Run an isolated Agent task (auto-loads package `SKILL.md` unless `skill: false`; `json: true` strips fences, parses JSON into `res.data`, and performs 1 corrective retry on invalid JSON; shows 👀 progress and honors `/stop` abort; mocked in `dry_run`). |
| `ctx.session.handoff(prompt)` | Escalate the triggering message directly into the bound main AI Session (`{ action: "handoff", prompt }`). |
| `ctx.kv.get(k, scope?)` / `set(k, v, scope?)` / `del` / `list(prefix?)` / `incr(k, delta?, scope?) -> Promise<number>` | Extension-isolated SQLite KV store with atomic numeric `incr` returning the new `number` directly (ephemeral in `dry_run`, never mutates live data). |
| `ctx.config.get(key?)` | Read effective merged config (`configSchema` defaults → `"*"` global → current `scopeKey` override). |
| `ctx.files.read(rel)` / `write(rel, data)` / `list(prefix?)` / `url(rel)` | Confined `data/` storage for reports/HTML/CSV/exports; `url(rel)` returns the safe `/api/world/extensions/:name/files/...` link (HTML served with `script-src 'none'` CSP). |
| `ctx.template(relPath)` | Read-only loader for bundled `templates/*` static assets—zero `node:fs` import needed, fully compatible with Node `--permission` restricted hard-isolation workers and static security inspection (path traversal rejected). |
| `ctx.scopes(filter?: { platform?, enabledOnly? })` | List bound/discovered chat scopes and online state for multi-group schedules and fan-out broadcasts. |
| `ctx.ask({ question, options, scopeKey? })` | Send a 2–4 option interactive decision card. |
| `ctx.waitNextMessage({ timeoutMs?, scopeKey?, senderId? })` | Suspend a multi-step command flow until the user's next message without blocking other users. |
| `ctx.fetch(url, init?)` | Outbound HTTP fetch (blocked by Node `--permission` restricted hard-isolation worker with `EXTENSION_RESTRICTED_NETWORK`). |
| `ctx.log(...args)` | Structured diagnostics captured in `dry_run` output and runtime logs. |

### Level 1 Single-File vs Level 2 Layered Package

- **Level 1 Single-File (`action="save"`, `<name>.mjs`)**: Use for small, self-contained automations (< ~120 lines)—a single `/checkin` command, keyword auto-reply, member-join welcome, or fail-closed `onBeforeSend` redaction.
- **Level 2 Layered Package (`action="save_package"`, `<name>/`)**: Use for structured workflows, multi-step reports, configurable group bots, or AI-assisted analyzers:
  - `manifest.json`: metadata, `commands`, `schedules`, optional `priority` (ascending execution order, default `100`), optional `observe: true` (side-effect observer that never short-circuits downstream extensions), and `configSchema` (preferred array format `[{ key, label, type: "string"|"number"|"boolean"|"select"|"string_list", default, options?, min?, max? }]`; standard JSON Schema `{ type: "object", properties: { ... } }` is also automatically normalized and rendered in the UI `Config` tab).
  - `index.mjs`: thin orchestration entry—supports both classic `export default { ... }` and **`pi`-style `export default function setup(api)`** (`api.command(spec, fn)`, `api.on("event" | "beforeAgent" | "beforeSend" | "afterSend" | "schedule", fn)`, `api.schedule(spec, fn)`). Handle `wext:` reply button clicks inside `onEvent` by matching `event.kind === "interaction" && event.subType === "button"` and inspecting `event.rawMeta?.buttonId`.
  - `lib/*.mjs`: pure-JS parsers, counters, and formatters (0 Token).
  - `SKILL.md`: domain prompt automatically injected by `ctx.session.run(...)`.
  - `templates/*`: reusable HTML/Markdown templates.
  - Manage files, configs, and generated outputs with `list_files`, `read_file`, `write_file`, `get_config`, `set_config`, and `data_files`.

### Minimal Layered Package Example (`action="save_package"`)

Pass `files` to `world_extension(action="save_package", name="group-digest", files={ ... })`:

```json
// manifest.json
{
  "name": "group-digest",
  "title": "Group Daily Digest",
  "version": "1.0.0",
  "entry": "index.mjs",
  "configSchema": [
    { "key": "hours", "label": "Lookback window (hours)", "type": "number", "default": 24, "min": 1, "max": 168 },
    { "key": "minMessages", "label": "Minimum messages", "type": "number", "default": 5, "min": 1, "max": 500 }
  ]
}
```

```js
// index.mjs  (pi-style setup(api) using ctx.config + ctx.history + ctx.session.run + ctx.files + ctx.reply)
export default function setup(api) {
  api.command(
    { name: "digest", aliases: ["daily"], usage: "/digest", description: "Generate a digest of recent group discussions", permission: "anyone" },
    async (_cmd, ctx) => {
      const cfg = await ctx.config.get();
      const hist = await ctx.history({ hours: Number(cfg.hours || 24), limit: 200 });
      const msgs = hist?.messages ?? [];
      if (msgs.length < Number(cfg.minMessages || 5)) {
        return ctx.reply(`Only ${msgs.length} message(s) in the last ${cfg.hours}h; skipping digest.`);
      }
      const transcript = msgs.map((m) => `${m.senderLabel || m.senderId}: ${m.body}`).join("\n");
      const ai = await ctx.session.run({ prompt: `Summarize the following ${msgs.length} group messages into a concise daily digest:\n${transcript}`, isolate: true });
      const reportPath = `reports/${new Date().toISOString().slice(0, 10)}.md`;
      const saved = await ctx.files.write(reportPath, `# Group Daily Digest\n\n${ai.text || "(No summary)"}\n`);
      return ctx.reply({
        text: `Daily digest generated (${msgs.length} messages analyzed)\n${ai.text}\nFull archive: ${ctx.files.url(saved.relPath)}`,
        markdown: true,
        files: [{ dataFile: saved.relPath, name: "daily-digest.md" }],
      });
    },
  );
}
```

```markdown
<!-- SKILL.md (auto-injected into ctx.session.run) -->
When summarizing group discussions, output: 1) Key topics (up to 3); 2) Explicit decisions and action items; 3) Never fabricate facts not present in the transcript.
```

### Golden Rules, Security Guard & CLI Parity

1. **Zero External Dependencies & Zero `node:fs` Best Practice**: NEVER import npm packages (`axios`, `lodash`, etc.). Prefer pure JS + `ctx.template(relPath)` + `ctx.files.*` over `node:fs` so extensions pass static import inspection with 0 warnings and run cleanly inside Node `--permission` restricted hard-isolation workers (`mode: "restricted"`).
2. **Never Shadow Reserved Commands & Add ASCII Aliases for Native `/` Menus**: `/stop`, `/status`, `/sessions`, `/relay`, `/confirm`, `/approve`, `/reject`, and `/help` are strictly reserved by the runtime. Telegram (`[a-z0-9_]`) and Discord (`[a-z0-9_-]`) native `/` menus only accept ASCII command names—when authoring non-ASCII commands (e.g. `/日报`), always include a concise ASCII alias (e.g. `aliases: ["daily"]`) so native menu auto-sync covers every platform (omitting one triggers a non-blocking warning on save/inspect).
3. **Version Awareness, Full-Package Snapshots & Changelog Discipline**:
   - **Prefer `world_extension` write actions over raw disk edits**: ALWAYS modify extension files (`templates/*`, `lib/*`, `manifest.json`, `SKILL.md`, `index.mjs`) through `world_extension(action="write_file" | "save_package" | "save")` so World computes a full-package SHA-256 snapshot (capturing ALL package files, `changedFiles`, and `manifest.version`) and supports full-package rollback. If you ever edited package files directly on disk, immediately call `world_extension(action="reload", name, note="<changelog>", bumpVersion="patch"|"minor"|"major")` to capture the snapshot cleanly.
   - **Always write a clear changelog `note` and bump semver**: On every meaningful feature, layout, or bugfix iteration, pass a concise human-readable `note` (e.g. `"add daily schedule summary and fix empty-history guard"`) and `bumpVersion: "patch" | "minor" | "major"` (or update `manifest.version` directly)—never leave opaque `"reload"` notes.
   - **Inspect history on demand**: Call `world_extension(action="revisions", name)` before major upgrades or when reporting version changes to users so you cite the exact semantic version, revision number, changed files, and changelog accurately.
4. **Always Verify via Multi-Step `dry_run`, `scopePolicy` & Persistent `logs`**: After `save`, `save_package`, `write_file`, or `scaffold`, confirm `dryRun.ok === true` and the expected `decision` before replying. Use `dry_run` with `steps` (sequential stateful KV checks), `mockSessionText` (mock `ctx.session.run`), `mockAttachment` (mock `ctx.downloadAttachment`), and `buttonId` (test `wext:` button callbacks). Configure per-scope whitelist/blacklist (`mode: "all" | "only" | "except"`) via `set_scope_policy` / `PATCH /extensions/:name` without editing plugin code, and inspect SQLite-persisted `logs` + `stats` (`totalSessionRuns`, `errorRuns`, `avgDurationMs`) via `action="logs"`.
5. **Privacy-Stripped Sharing & Safe Soft-Landing Import (`export_bundle` / `inspect_import` / `import_bundle`)**:
   - `export_bundle(name, format="json"|"zip")` strips all KV, `data/`, `.attachments/`, per-scope configs, and credentials into clean `.wext.json` / `.zip` bundles.
   - `inspect_import(bundle|jsonText|zipBase64|url)` runs zero-execution syntax + static security scanning (blocking `child_process`, `node:http`, `process.env`, `eval`/`Function`, and reserved commands).
   - `import_bundle(..., initialScopes?, overwrite?)` enforces safe soft-landing defaults (`mode: "restricted"` under Node `--permission` + `scopePolicy: { mode: "only", scopes: initialScopes ?? [] }`); external IM triggers require `extension_write` owner approval first.
6. **3-Tier Self-Modification Guard**:
   - `local_desktop`: `install_pack` / `import_bundle` / `save` / `save_package` / `write_file` / `scaffold` / `set_scope_policy` syntax-checks, hot-reloads, and auto-dry-runs immediately.
   - External IM (`trusted_controller`): may run `install_pack`, `set_config`, and `set_scope_policy` without code-write approval; custom code writes, `import_bundle`, & `delete` inspect/dry-run in isolation and create a local `extension_write` approval (`status: "approval_required"`) for owner confirmation in the Pending Center—unless the owner explicitly enabled global `trustedAutoApprove` on desktop (`Settings › Plugins › World` or the Pending Center), in which case trusted-controller actions execute immediately while preserving snapshots and approval history (`untrusted_member` remains strictly blocked).
   - `untrusted_member`: strictly limited to read-only actions (`capabilities`, `packs`, `logs`, `list`, `templates`, `read`, `list_files`, `read_file`, `get_config`, `data_files`, `commands`, `kv`, `dry_run`, `export_bundle`, `inspect_import`) plus `run` strictly for `anyone`-permission commands inside their own triggering `scopeKey` (zero privilege escalation, zero cross-scope execution).
7. **Curated Packs, Templates & CLI Parity**:
   - Curated packs (`action="packs"` / `install_pack`): `group-digest`, `feed-catcher`, `room-sense`, `point-checkin`.
   - Built-in templates (`action="templates"`): `point-checkin`, `keyword-reply`, `member-welcome`, `scheduled-digest`.
   - CLI: `penguin world ext capabilities|packs|install|logs|ls|templates|create|read|save|test|reload|revisions|rollback|toggle|mode|scope-policy|delete|commands|kv|files|config|data|export|import`.
