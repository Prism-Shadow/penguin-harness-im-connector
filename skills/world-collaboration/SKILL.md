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
| **1. Active Pull** | No | `world_list_scopes`, `world_get_history`, `world_cursor` (`ls` / `history --since-seq` / `cursor`) | Pull remote history (Discord/Feishu/GitHub) or opt-in local cache (`retainHistory: true`). Never fabricate unavailable history. |
| **2. Active Push / Action** | No | `world_send_message`, `world_call_action` (`call send` / `call reply` / `call <action>`) | Explicitly send messages, files, reactions, or GitHub PR/Issue actions to any `scopeKey`. Protected by `sendChecked` anti-drift verification and trust policy. |
| **3. Passive Inbound Hook** (`World -> Session`) | Yes | `world_manage_binding` (`on: off\|mention\|all`), `world_manage_filters` (`direction: "inbound"`) | Routes inbound events into a bound Session, binding minimal-granularity `origin` (`scopeKey`, `chatId`, `threadId`, `replyToMessageId`). Supports `drop` / `defer` / `dispatch` + `debounce`. |
| **4. Passive Outbound Hook** (`Session -> World`) | Yes | `NO_REPLY`, `world_manage_filters` (`direction: "outbound"`) | Delivers public assistant replies back along `origin`. Strips thinking/tool logs, honors `NO_REPLY` silent exit, and runs fail-closed outbound scripts (`onError: "drop"`). |

**Precision Pass-Through Rule**: An exact enabled binding (e.g. `github/<bot>/repo/<owner>/<repo>/pr/42`) strictly overrides an account-level `per_account` default binding. Removing the exact binding automatically falls back to the account Router.

---

## 3. Multi-Group Patterns & Safety Invariants

- **Parallel Isolation (`per_channel`, default)**: Each group/topic/PR binds to its own `sessionId` for 100% isolated context and full cross-session concurrency.
- **Collect & Broadcast**: Set source groups to silent capture (`on: "off"`, `retainHistory: true`), read deltas via Quadrant 1 (`world_get_history` + `world_cursor`), and publish summaries via Quadrant 2 (`world_send_message`) without needing a passive binding on the target group.
- **Cross-Group Sharing & High-Risk Actions**: Cross-group data transfer (`cross_group_share`), group reopen (`group_reopen`), external file send (`file_send`), and GitHub PR merge (`github_pr_merge`) require explicit human approval via `world_request_approval`—confirmed ONLY on `local_desktop` or a `trusted_controller`'s private chat (never in a public group).
- **Per-Session FIFO Serialization**: Same `sessionId` dispatches run strictly one turn at a time with a single active watcher and `triggerOrigin`, eliminating duplicate replies, cross-group leaks, and TOCTOU privilege escalation.
- **Desktop Output Sync**: `syncDesktopOutput` defaults to `false` so local desktop conversations never accidentally broadcast to IM groups unless explicitly enabled.

---

## 4. Dual-Direction Scriptable Hook Filters

Use `world_manage_filters` (or `binding` `inboundFilter` / `outboundFilter`) for custom routing and redaction without modifying core code. Wildcard/scope rules run first, followed by binding-specific rules; any `drop` short-circuits immediately.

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

## 5. 定时增量汇总无人值守配方（`world cursor` + 主动收发闭环）

Use this idempotent recipe in cron jobs, automation schedules, or autonomous Agent runs to collect updates from silent source groups (`on: "off"`, `retainHistory: true`) and publish digests to a target report channel—guaranteeing **zero duplicate broadcasts** and **100% no-op** when no new messages arrived.

### Step-by-Step Flow (① Active Pull → Summarize → ② Active Push → Advance Cursor)

1. **Read current watermark (`cursor get`)**: Fetch the last processed sequence number (`cursorSeq`, default `0` if unset).
2. **Pull incremental delta (① Active Pull)**: Query messages strictly after `cursorSeq` using `history --since-seq <seq>` (alias `--after-seq <seq>`) or `world_get_history(scopeKey, sinceSeq)`.
3. **Zero-delta short-circuit**: If `messages.length === 0`, exit immediately without invoking any summary or outbound send (100% idempotent no-op).
4. **Summarize & Publish (② Active Push)**: Summarize ONLY the delta messages and explicitly broadcast to `<targetScopeKey>` via `call send` / `world_send_message` (no passive binding required on the target channel).
5. **Advance watermark (`cursor set`)**: Persist `latestSeq` ONLY AFTER delivery succeeds, so transient errors safely retry on the next tick without skipping messages.

### Copy-Ready CLI Recipe (`penguin world --server`)

```bash
SERVER="${PENGUIN_SERVER_URL:-http://127.0.0.1:7378}"
CONSUMER="daily-digest"
SOURCE_SCOPE="qq/1906706705/group/10001"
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
DIGEST=$(printf '%s' "$DELTA_JSON" | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); const lines = (d.messages ?? []).map(m => `- ${m.senderLabel || m.senderId}: ${m.body}`); console.log(`【增量汇总】新增 ${lines.length} 条消息：\n` + lines.join("\n"));')

# 5. ② Active Push: broadcast summary to target channel, then advance cursor
penguin world --server "$SERVER" call send "$TARGET_SCOPE" --text "$DIGEST"
penguin world --server "$SERVER" cursor set "$CONSUMER" "$SOURCE_SCOPE" --seq "$LATEST_SEQ" --json
```

### Equivalent Agent Tool Sequence (Autonomous Scheduled Prompt)

```text
1. world_cursor(action="get", consumer="daily-digest", scopeKey="<sourceScopeKey>") -> lastSeq (default 0)
2. world_get_history(scopeKey="<sourceScopeKey>", sinceSeq=lastSeq, limit=200) -> { messages, latestSeq }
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
   - `/stop`, `world_stop_turn`, or clicking a `⏹ 停止` (`wstop:`) button on Telegram/Discord/Feishu immediately aborts the active turn and releases the FIFO lock while preserving full Session context.
   - `turnProgressMode` supports `reaction` (`👀 -> ✅`), `live_edit` (in-place status message/card with a Stop button on Telegram/Discord/Feishu, plus automatic delete/recall via `feishu.message.delete` on outbound drop or `NO_REPLY`), or `off`.
   - **Feishu Native Enhancements**: supports `live_edit` interactive progress cards + `⏹ 停止` fast-path + auto-recall (`feishu.message.delete`), group member name lookup (`feishu.chat.members`), parent `quotedMessage` context, root topic title (`topicLabel`), rich-text (`post`) multi-image staging, `merge_forward` expansion, and `open_id` (`ou_*`) proactive owner DM fallback for approval cards.
   - Use `world_guide(topic=...)` at runtime to retrieve concise CLI/tool recipes for `onboarding`, `multi_group`, `group_timing`, `router_worker`, or `cli_atoms`.


---

## 7. 编写 World 扩展插件（`world_extension`）

Use `world_extension` to create, test, hot-reload, rollback, and manage **zero-dependency ESM `.mjs` extensions** running in World's persistent isolated ExtensionHost worker. Extensions handle slash commands (`/签到`), keyword auto-replies, non-message notices (`member_join`), cron/interval schedules, and outbound redaction with **0 LLM Tokens** on direct replies.

### Standard Zero-Dep ESM Module Format

Every extension lives under `<dataRoot>/world-extensions/<name>.mjs` and exports a single default object:

```js
export default {
  name: "my-checkin",
  title: "每日签到积分",
  version: "1.0.0",
  description: "零 Token 处理 /签到 并记录个人累计积分",
  hooks: ["onCommand", "onEvent", "onSchedule", "onBeforeSend"], // optional; auto-inferred from exported methods
  commands: [
    {
      name: "签到",
      aliases: ["checkin", "qd"],
      usage: "/签到",
      description: "每日签到领取 +10 积分",
      permission: "anyone", // "anyone" | "trusted_owner" | "private_only"
    },
  ],
  schedules: [
    { id: "hourly-digest", intervalMs: 3600000, description: "每小时汇总" }, // or cron: "0 9 * * *"
  ],

  // 1) Slash command handler: `cmd` carries `{ name, rawVerb, rawArgs, args, senderId, senderLabel, scopeKey, platform, chatKind, chatId, text, event }`
  async onCommand(cmd, ctx, event) {
    const userId = cmd.senderId || "anonymous";
    const score = Number((await ctx.kv.get("score:" + userId)) || 0) + 10;
    await ctx.kv.set("score:" + userId, score);
    return ctx.reply(`✅ ${cmd.senderLabel || userId} 签到成功！当前积分：${score}`);
  },

  // 2) Pre-gate message / notice / reaction handler (`event.kind`: message | notice | reaction | interaction | schedule)
  async onEvent(event, ctx) {
    if (event.kind === "notice" && event.subType === "member_join") {
      return { action: "reply", text: `🎉 欢迎 ${event.senderLabel || "新朋友"} 入群！` };
    }
    return { action: "next" };
  },

  // 3) Scheduled job handler (`sch`: `{ id, scheduleId, scopeKey, triggeredAt }`)
  async onSchedule(sch, ctx) {
    if (!sch.scopeKey || sch.scopeKey === "*") return { action: "next" };
    const hist = await ctx.readHistory(sch.scopeKey, { limit: 10 });
    ctx.log("digest count:", hist.messages?.length ?? 0);
    return { action: "next" };
  },

  // 4) Outbound fail-closed hook (`payload`: `{ scopeKey, platform, sessionId, bindingName, source, text, markdown, origin }`)
  async onBeforeSend(payload, ctx) {
    if (payload.text.includes("INTERNAL_DRAFT")) return { action: "drop", reason: "draft_blocked" };
    return { action: "next" };
  },
};
```

### Available `ctx` Runtime APIs

- `ctx.reply(text, opts?)`: Returns `{ action: "reply", text, markdown?, replyToOrigin?, reason? }` for immediate **0-Token** response.
- `ctx.kv.get(key, scopeKey?)` / `ctx.kv.set(key, value, scopeKey?)` / `ctx.kv.del(key, scopeKey?)` / `ctx.kv.list(prefix?, scopeKey?)`: Extension-isolated SQLite KV store (ephemeral in `dry_run`, never mutates live data).
- `ctx.readHistory(scopeKey, { limit })`: Reads retained local scope history.
- `ctx.waitNextMessage({ timeoutMs, scopeKey?, senderId? })`: Suspends the current multi-step extension flow until the user's next message arrives without blocking other users.
- `ctx.handoffToAgent(prompt, opts?)`: Escalates from 0-Token code into the AI Agent with a prepared prompt (`{ action: "handoff", prompt }`).
- `ctx.send(scopeKey, text, opts?)`: Proactively sends a message to a target scope (logged without sending in `dry_run`).
- `ctx.fetch(url, init?)`: Outbound HTTP fetch (blocked with `EXTENSION_RESTRICTED_NETWORK` when `mode: "restricted"`).
- `ctx.log(...args)`: Writes structured logs captured in `dry_run` output and runtime diagnostics.

### Golden Rules & Workflow

1. **Zero External Dependencies**: NEVER import npm packages (`axios`, `lodash`, etc.). Use ONLY pure JavaScript or Node built-ins (`node:crypto`, `node:url`, etc.).
2. **Never Override Reserved System Commands**: `/stop`, `/status`, `/sessions`, `/relay`, `/confirm`, and `/help` are strictly reserved by the runtime and cannot be shadowed by extensions.
3. **0-Token Fast Path**: Return `{ action: "reply", text }` or call `ctx.reply(text)` whenever deterministic code can answer immediately; return `{ action: "next" }` to fall through untouched.
4. **Always Verify via `dry_run`**: After `world_extension(action="save", ...)` or `action="scaffold"`, ALWAYS inspect or run `world_extension(action="dry_run", name=..., text=...)` to confirm `ok: true` and expected `decision` BEFORE replying to the user.
5. **Security & Approval Guard**:
   - `local_desktop`: `save` / `scaffold` immediately runs `node --check`, hot-reloads, and auto-dry-runs.
   - External IM chat (`trusted_controller`): `save` / `scaffold` / `delete` syntax-checks + dry-runs in isolation and creates a local `extension_write` approval (`status: "approval_required"`) for human confirmation in「待处理中心」.
   - `untrusted_member`: strictly limited to read-only actions (`list`, `templates`, `read`, `commands`, `kv`, `dry_run`).
   - Built-in templates (`world_extension(action="templates")`): `point-checkin`, `keyword-reply`, `member-welcome`, `scheduled-digest`.
   - CLI parity: `penguin world ext ls|templates|create|read|save|test|reload|revisions|rollback|toggle|mode|delete|commands|kv`.
