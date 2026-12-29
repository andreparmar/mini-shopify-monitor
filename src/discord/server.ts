// The monitor's one public web address (https://<app>.fly.dev):
//   POST /interactions   — Discord delivers every button click / command here (signed)
//   GET  /healthz        — Fly's health check
//   GET|PUT /admin/config — cli.py reads/saves the live settings (MONITOR_ADMIN_TOKEN only)
// Anything unsigned or unauthorised is refused before it reaches any code that acts.

import crypto from "crypto";
import http from "http";
import { readSettingsText, settingsRev, SettingsConflictError, writeSettings } from "../settings";
import type { MonitorConfig } from "../types";
import { onButton, onModal } from "./actions";
import { onAutocomplete, onCommand, onSelect } from "./commands";
import { EPHEMERAL, T, finish, followup, problem, userOf, type Interaction, type Out } from "./interact";
import { verifyDiscordRequest } from "./verify";
import { activeHooks } from "./hooks";

const MAX_BODY = 1024 * 1024;

export interface BotRuntime {
  key: crypto.KeyObject | null; // Discord's verify key (null until the bot is set up)
  allowed: Set<string>; // user ids allowed to use buttons/commands
}

export const runtime: BotRuntime = { key: null, allowed: new Set() };

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("too big"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, { "Content-Type": typeof body === "string" ? "text/plain" : "application/json", "Cache-Control": "no-store" });
  res.end(text);
}

// ── Interactions ─────────────────────────────────────────────────────────────

async function route(i: Interaction): Promise<Out> {
  switch (i.type) {
    case 2:
      return onCommand(i);
    case 3:
      return i.data?.component_type === 3 ? onSelect(i) : onButton(i);
    case 4:
      return onAutocomplete(i);
    case 5:
      return onModal(i);
    default:
      return { now: { type: T.MESSAGE, data: { content: "Not supported.", flags: EPHEMERAL } } };
  }
}

export async function answer(i: Interaction): Promise<{ type: number; data?: any }> {
  if (i.type === 1) return { type: T.PONG };
  const who = userOf(i)?.id;
  if (!who || !runtime.allowed.has(who)) {
    if (i.type === 4) return { type: T.AUTOCOMPLETE, data: { choices: [] } };
    return { type: T.MESSAGE, data: { content: "🔒 Only the monitor's owner can use these.", flags: EPHEMERAL } };
  }
  const what = i.type === 2 ? `/${i.data?.name}` : i.type === 3 ? `button ${String(i.data?.custom_id ?? "").split("|")[0]}` : i.type === 5 ? "form" : "";
  if (what) console.log(`[discord] ${what}`);
  let out: Out;
  try {
    out = await route(i);
  } catch (err) {
    return { type: T.MESSAGE, data: { content: problem(err), flags: EPHEMERAL, allowed_mentions: { parse: [] } } };
  }
  if ("now" in out) return out.now;
  const mode = out.defer;
  const run = out.run;
  // A short head start, so Discord has our "thinking…" answer before the result edits it.
  setTimeout(async () => {
    try {
      await finish(i, await run(), mode);
    } catch (err) {
      console.warn(`[discord] ${what} failed: ${(err as Error).message.slice(0, 300)}`);
      try {
        if (mode === "update") await followup(i, { content: problem(err) });
        else await finish(i, { message: { content: problem(err), components: [], embeds: [] } }, mode);
      } catch (e2) {
        console.warn(`[discord] couldn't report the failure: ${(e2 as Error).message.slice(0, 200)}`);
      }
    }
  }, 300);
  return mode === "update" ? { type: T.DEFER_UPDATE } : { type: T.DEFER_MESSAGE, data: mode === "ephemeral" ? { flags: EPHEMERAL } : {} };
}

// ── Admin API for cli.py ─────────────────────────────────────────────────────

let badAdminAt = 0;
function adminOk(req: http.IncomingMessage): boolean {
  const want = process.env.MONITOR_ADMIN_TOKEN?.trim();
  if (!want || want.length < 24) return false;
  const got = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
  const a = crypto.createHash("sha256").update(got).digest();
  const b = crypto.createHash("sha256").update(want).digest();
  return crypto.timingSafeEqual(a, b);
}

async function admin(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  if (!adminOk(req)) {
    // Slow down guessing; never say whether the token exists.
    const wait = Math.max(0, badAdminAt + 2000 - Date.now());
    badAdminAt = Date.now() + wait;
    await new Promise((r) => setTimeout(r, wait + 500));
    return send(res, 401, { error: "unauthorized" });
  }
  if (req.method === "GET") {
    const text = readSettingsText();
    return send(res, 200, { rev: settingsRev(text), config: JSON.parse(text), botLabels: activeHooks().filter((h) => h.managed).map((h) => h.label) });
  }
  if (req.method === "PUT") {
    let body: { rev?: string; config?: MonitorConfig };
    try {
      body = JSON.parse((await readBody(req)).toString("utf8"));
    } catch {
      return send(res, 400, { error: "not JSON" });
    }
    if (!body.config || typeof body.config !== "object") return send(res, 400, { error: "send { rev, config }" });
    try {
      const { rev } = writeSettings(body.config, { expectRev: body.rev, reason: "saved from cli.py" });
      return send(res, 200, { rev, applied: "live" });
    } catch (err) {
      if (err instanceof SettingsConflictError) return send(res, 409, { error: err.message, rev: settingsRev(readSettingsText()) });
      return send(res, 400, { error: (err as Error).message });
    }
  }
  return send(res, 405, { error: "GET or PUT" });
}

// ── Server ───────────────────────────────────────────────────────────────────

export function startServer(port = Number(process.env.PORT) || 8080): http.Server {
  const server = http.createServer(async (req, res) => {
    const url = (req.url ?? "/").split("?")[0];
    try {
      if (url === "/healthz") return send(res, 200, { ok: true, uptime: Math.round(process.uptime()) });
      if (url === "/admin/config") return await admin(req, res);
      if (url === "/interactions" && req.method === "POST") {
        if (!runtime.key) return send(res, 503, "bot not ready");
        const raw = await readBody(req);
        if (!verifyDiscordRequest(runtime.key, req.headers["x-signature-ed25519"] as string, req.headers["x-signature-timestamp"] as string, raw)) {
          return send(res, 401, "invalid request signature");
        }
        const out = await answer(JSON.parse(raw.toString("utf8")) as Interaction);
        return send(res, 200, out);
      }
      return send(res, 404, "not found");
    } catch (err) {
      console.error(`[server] ${req.method} ${url} failed: ${(err as Error).message}`);
      if (!res.headersSent) send(res, 500, "error");
    }
  });
  server.keepAliveTimeout = 65_000; // longer than Fly's proxy idle timeout
  server.listen(port, "0.0.0.0", () => console.log(`[server] listening on :${port} (Discord buttons, health check, settings sync)`));
  server.on("error", (err) => console.error(`[server] ${err.message}`));
  return server;
}
