// Live settings editing — the Discord bot's commands and cli.py (through the admin API)
// both change the monitor's settings here.
//
// Every edit is: read the file fresh → change a copy → run the SAME validation the monitor
// runs at startup → write it atomically (old file kept as config.prev.json) → hand the
// validated settings to the running monitor (liveconfig.ts). Every loop reads them at the
// start of its next check: no restart, no gap in checking.
//
// Mutes, pauses and quiet hours live in the bot's prefs (src/discord/prefs.ts).

import crypto from "crypto";
import fs from "fs";
import path from "path";
import { liveConfigPath, validateConfig } from "./config";
import { hasLiveConfig, setLiveConfig } from "./liveconfig";
import type { MonitorConfig } from "./types";

const RESTART_DEBOUNCE_MS = 6_000;
const RESTART_MAX_WAIT_MS = 30_000;

export class SettingsConflictError extends Error {}

export function readSettingsText(): string {
  return fs.readFileSync(liveConfigPath(), "utf-8");
}

export function settingsRev(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex").slice(0, 16);
}

export function readSettings(): { config: MonitorConfig; rev: string } {
  const text = readSettingsText();
  return { config: JSON.parse(text) as MonitorConfig, rev: settingsRev(text) };
}

// Validates on a deep copy (validation fills defaults in place; the file keeps what was given).
export function checkSettings(config: MonitorConfig): void {
  validateConfig(JSON.parse(JSON.stringify(config)));
}

export function writeSettings(config: MonitorConfig, opts: { expectRev?: string; reason: string }): { rev: string } {
  checkSettings(config);
  const file = liveConfigPath();
  const current = fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : "";
  if (opts.expectRev && current && settingsRev(current) !== opts.expectRev) {
    throw new SettingsConflictError("the settings changed on the server since you loaded them — reload and try again");
  }
  const text = JSON.stringify(config, null, 2) + "\n";
  if (text === current) return { rev: settingsRev(text) };
  if (current) fs.writeFileSync(path.join(path.dirname(file), "config.prev.json"), current, "utf-8");
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text, "utf-8");
  fs.renameSync(tmp, file);
  console.log(`[settings] saved: ${opts.reason}`);
  applyLive(config, opts.reason);
  return { rev: settingsRev(text) };
}

// Read → change → validate → save. The mutator returns a short description of the change
// (shown to you), or throws a plain-English reason it can't be done.
export function updateSettings(mutate: (c: MonitorConfig) => string): string {
  const { config, rev } = readSettings();
  const what = mutate(config);
  writeSettings(config, { expectRev: rev, reason: what });
  return what;
}

// ── Factory reset ────────────────────────────────────────────────────────────

export const TEMPLATE_PATH = path.join(process.cwd(), "config.example.json");

// Settings back to the starting template. The current settings are kept twice: as
// config.prev.json (so "/settings undo" restores them) and as a dated backup file that no
// later change overwrites. The bot's name + avatar carry over (looks, not behaviour).
export function factoryResetSettings(templatePath = TEMPLATE_PATH, now = new Date()): { backup: string } {
  if (!fs.existsSync(templatePath)) throw new Error("the starting template (config.example.json) is missing on the server");
  const template = JSON.parse(fs.readFileSync(templatePath, "utf-8")) as MonitorConfig;
  const { config: current } = readSettings();
  if (template.anf && current.anf) {
    if (current.anf.discordUsername) template.anf.discordUsername = current.anf.discordUsername;
    if (current.anf.discordAvatarUrl) template.anf.discordAvatarUrl = current.anf.discordAvatarUrl;
  }
  const stamp = now.toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
  const backup = path.join(path.dirname(liveConfigPath()), `config.backup-${stamp}.json`);
  fs.writeFileSync(backup, readSettingsText(), "utf-8");
  writeSettings(template, { reason: "factory reset" });
  return { backup: path.basename(backup) };
}

// The running monitor picks it up on its next check. (Outside a running monitor — scripts,
// tests — there's nothing to apply to.)
function applyLive(config: MonitorConfig, reason: string): void {
  if (!hasLiveConfig()) return;
  try {
    setLiveConfig(validateConfig(JSON.parse(JSON.stringify(config))));
    console.log(`[settings] applied live: ${reason}`);
  } catch (err) {
    // Can't happen after checkSettings — but if it ever does, a clean restart is the safe way.
    console.error(`[settings] live apply failed (${(err as Error).message}) — restarting to apply`);
    scheduleRestart(reason);
  }
}

// ── Restart (only when asked: /restart, or the fallback above) ───────────────────────────────────────────────────────────

let restartTimer: NodeJS.Timeout | null = null;
let firstRequest = 0;
const pendingReasons: string[] = [];
let beforeExit: Array<() => Promise<void> | void> = [];

export function onBeforeRestart(fn: () => Promise<void> | void): void {
  beforeExit.push(fn);
}

export function restartPending(): boolean {
  return restartTimer !== null;
}

// Fly's restart policy ("always") brings the machine straight back; the new process reads
// the new settings. Tests and local runs set MONITOR_NO_RESTART=1.
export function scheduleRestart(reason: string): void {
  pendingReasons.push(reason);
  if (process.env.MONITOR_NO_RESTART === "1") return;
  const now = Date.now();
  if (!restartTimer) firstRequest = now;
  else clearTimeout(restartTimer);
  const wait = Math.max(0, Math.min(RESTART_DEBOUNCE_MS, firstRequest + RESTART_MAX_WAIT_MS - now));
  restartTimer = setTimeout(async () => {
    console.log(`[settings] restarting to apply: ${pendingReasons.join(" · ")}`);
    const hooks = beforeExit;
    beforeExit = [];
    await Promise.race([Promise.allSettled(hooks.map((h) => h())), new Promise((r) => setTimeout(r, 5_000))]);
    process.exit(0);
  }, wait);
}
