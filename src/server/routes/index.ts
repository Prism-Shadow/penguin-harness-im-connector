/**
 * World Management HTTP API (`/api/world/...`) & Real-Time Webhooks (`/api/world/webhooks/...`).
 *
 * Thin barrel assembling the 4 modular route domains:
 * - `./overview-routes.ts`: `/overview`, `/accounts/*`
 * - `./binding-filter-routes.ts`: `/bindings/*`, `/filters/*`, `/messages`, `/scopes/*`, `/cursors`
 * - `./runtime-routes.ts`: `/runtime/*`, `/auth/*`, `/webhooks/*`, `/guide`
 * - `./approval-routes.ts`: `/approvals/*`
 */
import { Hono } from "hono";
import type { AppEnv } from "@prismshadow/penguin-server/plugin";
import { registerApprovalRoutes } from "./approval-routes.js";
import { registerBindingFilterRoutes } from "./binding-filter-routes.js";
import { registerExtensionRoutes } from "./extension-routes.js";
import { registerOverviewRoutes } from "./overview-routes.js";
import {
  handleGitHubWebhookRequest,
  registerRuntimeRoutes,
} from "./runtime-routes.js";
import {
  createRouteFallbackState,
  type WorldRouteDeps,
  type WorldRoutesDeps,
} from "./shared.js";

export type { WorldRouteDeps, WorldRoutesDeps };

/** Mounted at `/api/world` (`auth: "user"`, order 283). */
export function worldRoutes(deps: WorldRouteDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    try {
      const origin = new URL(c.req.url).origin;
      if (origin && origin !== "null") {
        deps.controller?.observeServerOrigin(origin);
      }
    } catch {
      // ignore malformed request URL
    }
    await next();
  });

  const fallbackState = createRouteFallbackState();

  registerOverviewRoutes(app, deps, fallbackState);
  registerRuntimeRoutes(app, deps, fallbackState);
  registerBindingFilterRoutes(app, deps);
  registerExtensionRoutes(app, deps);
  registerApprovalRoutes(app, deps);

  return app;
}

/**
 * Unauthenticated (HMAC-SHA256 verified) World Webhook routes.
 * Mounted at `/api/world/webhooks` with `auth: "none"` (order 282).
 */
export function worldWebhookRoutes(deps: WorldRouteDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.post("/github/:accountName", (c) => handleGitHubWebhookRequest(c, deps));
  return app;
}
