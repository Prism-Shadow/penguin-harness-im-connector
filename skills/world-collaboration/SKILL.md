---
name: world-collaboration
description: "Guide Penguin Agents through Day 0 IM/GitHub onboarding, the 4-quadrant World communication model, multi-group collaboration, dual-direction scriptable hook filters, and Router-Worker orchestration."
version: 2026.12.20.1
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

---

## 5. Router-Worker & Live Turn Control

Combine a lightweight `per_account` Router with isolated Worktree Workers for concurrent engineering and human-in-the-loop control:

1. **Triage in Router**: Bind the account (`per_account`) to a lightweight triage Session; emit `NO_REPLY` on noise.
2. **Hand Over to Isolated Worker (`world_handover_scope`)**:
   - Creates an isolated Worker Session (and optional Git worktree/branch) and installs an exact Pass-Through binding on the target `scopeKey` (e.g. a GitHub PR or topic thread) so subsequent human reviews route directly to the Worker.
   - Guarded by duplicate-dispatch protection (`worker_already_running`, override with `forceNew: true`) and concurrency cap (`maxConcurrentWorkers`, HTTP 429 `worker_concurrency_limit`).
   - Release and clean up after merge/completion with `world_handover_scope(action="release", cleanupWorktree=true)`.
3. **Human Decision Cards (`world_ask_user`)**:
   - Send 2–4 structured options (native buttons on Telegram/Discord; numbered fallback on QQ/Feishu/GitHub).
   - Enforces allowed respondents, idempotent single-resolution, expiration, and automatic resumption of the originating Session once answered.
4. **Live Session Relay (`world_relay_session` / `/relay`)**:
   - Atomically unbinds `fromScopeKey`, binds the same `sessionId` onto `toScopeKey`, and notifies both sides—ideal for prototyping in a private DM and handing off into a team channel with full AI memory intact.
5. **Turn Control & Real Telemetry (`/stop`, `/status`, `/sessions`, `world_stop_turn`)**:
   - `/stop` or `world_stop_turn` immediately aborts the active turn and releases the FIFO lock while preserving full Session context.
   - `turnProgressMode` supports `reaction` (`👀 -> ✅`), `live_edit` (in-place status card with a Stop button on Telegram/Discord), or `off`.
   - Use `world_guide(topic=...)` at runtime to retrieve concise CLI/tool recipes for `onboarding`, `multi_group`, `group_timing`, `router_worker`, or `cli_atoms`.
