/**
 * Route-health OBSERVER.
 *
 * Health only — no decision client in core. Verdicts/intent belong to pixel
 * (`pixel classify`) and to user-side plugins; this example just records 429s
 * and per-model availability so another extension can act on it.
 */
import { RouteHealth, parseBody } from "looper-core";

export function verdictKey(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

export function modelFromBody(raw: unknown): string | undefined {
  const b = parseBody(raw);
  if (!b || b.__sse || typeof b !== "object") return undefined;
  const model = (b as any).model;
  return typeof model === "string" && model.trim() ? model : undefined;
}

export default function router({ on, log, state, config, effect }: any) {
  const cfg: Record<string, any> = config || {};
  if (cfg.enabled === false) return;
  const models: string[] = Array.isArray(cfg.models) && cfg.models.length
    ? cfg.models.filter((m: unknown) => typeof m === "string")
    : [];
  const health = new RouteHealth({ log: (m: string) => log("[router:health]", m) });
  let lastBody: string | undefined;
  effect(() => log("[router] unloaded"));

  on("responseheaders", (msg: any) => {
    try {
      const status = msg.res?.status;
      if (status === 429) {
        const model: string = modelFromBody(lastBody) || models[0] || "unknown";
        if (health.note(model, status)) log("[router] 429 noted", model);
      }
    } catch (e) { log("[router] health fail-open", String(e).slice(0, 160)); }
    return { action: "pass" };
  }, "router:health");

  on("response", async (msg: any) => {
    try {
      const raw = typeof msg.res?.body === "string" ? msg.res.body : JSON.stringify(msg.res?.body || "");
      if (raw && raw !== "{}") lastBody = raw;
      const model = modelFromBody(raw) || models[0] || "unknown";
      if (health.note(model, raw)) log("[router] 429 noted", model);
      await state.set("router:observation", { model, key: verdictKey(raw.slice(0, 200)), available: health.filter(models), at: Date.now() });
    } catch (e) { log("[router] fail-open", String(e).slice(0, 200)); }
    return { action: "pass" };
  }, "router:observe");
}
