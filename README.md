# `@penguinharness/world`

Standalone full-stack PenguinHarness plugin (`Server` · `Web` · `CLI` · `Skills`) connecting PenguinHarness agents to external messaging and collaboration platforms (**QQ**, **Discord**, **Telegram**, **Feishu**, **WeChat**, and **GitHub**) through the World 4-quadrant model (Active Pull / Active Push & Actions / Passive Inbound Hook / Passive Outbound Hook).

## Architecture (8 Acyclic Layers)

- `src/shared/` (**L0**): Pure types, Scope/Binding/Filter/Approval/Worker vocabulary, and structural host ports (`zero IO`, `zero DOM`).
- `src/storage/` (**L1**): Independent SQLite database (`<paths.root>/world-plugin.db` via Node 24 `node:sqlite`) with automatic read-only, idempotent first-boot migration from legacy `<paths.root>/web.db` + `0o600` credential/webhook-secret vaults.
- `src/transports/` (**L2**): Modular 6-platform live transports (`qq/`, `discord/`, `telegram/`, `github/`, `feishu/`, `wechat/`).
- `src/capabilities/` (**L3**): Declarative platform manifests, setup diagnostics, compatibility checks, and capability matrix.
- `src/engine/` (**L4**): `WorldLiveController`, FIFO per-session turn dispatcher, symmetric Inbound/Outbound script filters, `sendChecked` drift guard, IM control commands, approvals & GitHub 405/409 rebase recovery, interactive questions, and Git worktree workers.
- `src/agent/` (**L5**): 18 canonical World Agent tools + 3-tier `HostToolGuard` member sandbox (`chat_only` / `workspace_readonly` / `inherit`).
- `src/server/` & `src/index.ts` (**L6**): `@Module` `WorldPluginModule` (mounts `/api/world` + HMAC-SHA256 `/api/world/webhooks`, registers tools & guard on `globalThis` Symbol registry, full `effect()` teardown) + `WorldPlugin` card/skill metadata.
- `src/cli/` (**L7**): `ShippedCommandsModule` plugin entry (`penguin world ...` — zero-config local Penguin Server auto-discovery with explicit `--server` / `PENGUIN_SERVER_URL` override).
- `src/web/` (**L8**): Pure `@prismshadow/penguin-web-plugin` + `@prismshadow/penguin-ui` Dock panel (`WebAppModule.serverModules` gated) + chat-inline `world_onboard` card.
- `skills/world-collaboration/`: Agent skill covering Day 0 onboarding, 4-quadrant recipes, dual filters, and Router-Worker handovers.
- `legacy-preview/`: Archived early external preview harness & compatibility suite preserved for reference.

## Build & Test

```bash
pnpm run typecheck
pnpm run build     # generates ifaces.json, cli-ifaces.json & self-contained dist/index.js
pnpm test
```

When developing against a sibling PenguinHarness checkout (`feat/world-plugin-host`):

```bash
PENGUIN_DEV_PLUGINS=/path/to/penguin-harness-im-connector node scripts/stage-dev-plugins.mjs
```
