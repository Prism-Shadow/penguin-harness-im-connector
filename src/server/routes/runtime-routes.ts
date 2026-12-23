/**
 * World Live Runtime, Worker, Webhook & Auth Onboarding HTTP routes — thin registrar
 * delegating to the 4 focused sub-route modules:
 * - `./runtime-action-routes.ts`: `/runtime/status`, `/runtime/ingest`, `/runtime/explain`,
 *   `/runtime/deliveries`, `/runtime/outbox`, `/runtime/activity`, `/runtime/action`, `/runtime/send`
 * - `./worker-routes.ts`: `/runtime/handover`, `/runtime/workers/*`, `/runtime/sessions`,
 *   `/runtime/stop`, `/runtime/relay`, `/runtime/ask`, `/runtime/questions/*`
 * - `./webhook-routes.ts`: `/webhooks/github/:accountName` (plus exported `handleGitHubWebhookRequest`)
 * - `./auth-onboard-routes.ts`: `/auth/*`, `/guide`
 *
 * Strict DAG: ZERO imports from `./index.js`.
 */
import type { Hono } from "hono";
import type { AppEnv } from "@prismshadow/penguin-server/plugin";
import { registerAuthOnboardRoutes } from "./auth-onboard-routes.js";
import { registerRuntimeActionRoutes } from "./runtime-action-routes.js";
import { type RouteFallbackState, type WorldRouteDeps } from "./shared.js";
import { handleGitHubWebhookRequest, registerWebhookRoutes } from "./webhook-routes.js";
import { registerWorkerRoutes } from "./worker-routes.js";

export { handleGitHubWebhookRequest };

/** Registers all `/runtime/*`, `/webhooks/*`, `/auth/*`, and `/guide` endpoints. */
export function registerRuntimeRoutes(
  app: Hono<AppEnv>,
  deps: WorldRouteDeps,
  fallbackState: RouteFallbackState,
): void {
  registerRuntimeActionRoutes(app, deps);
  registerWorkerRoutes(app, deps);
  registerWebhookRoutes(app, deps);
  registerAuthOnboardRoutes(app, deps, fallbackState);
}
