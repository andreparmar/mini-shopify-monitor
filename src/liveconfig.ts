// The settings the running monitor uses RIGHT NOW. Every loop reads them at the start of
// each check, so a change made from Discord or cli.py applies on the next check — no
// restart, no gap in checking, nothing lost. (settings.ts saves a change, then calls
// setLiveConfig with the validated result.)

import type { MonitorConfig } from "./types";
import type { AnfConfig } from "./anf/types";

let current: MonitorConfig | null = null;
let version = 0;
const listeners: Array<(next: MonitorConfig, prev: MonitorConfig | null) => void> = [];

export function setLiveConfig(next: MonitorConfig): void {
  const prev = current;
  current = next;
  version++;
  for (const fn of listeners) {
    try {
      fn(next, prev);
    } catch (err) {
      console.error("[settings] a live-reload listener failed:", err);
    }
  }
}

export function liveConfig(): MonitorConfig {
  if (!current) throw new Error("settings not loaded yet");
  return current;
}

export function hasLiveConfig(): boolean {
  return current !== null;
}

// The A&F part (an empty one if there is none, so loops can idle instead of crashing).
export function liveAnf(): AnfConfig {
  return current?.anf ?? { intervalSeconds: 45, watches: [] };
}

export function liveVersion(): number {
  return version;
}

export function onConfigChange(fn: (next: MonitorConfig, prev: MonitorConfig | null) => void): void {
  listeners.push(fn);
}
