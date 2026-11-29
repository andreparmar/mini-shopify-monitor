import fs from "fs";
import path from "path";
import type { StateMap } from "./types";

function stateFile(storeName: string): string {
  return path.join(process.cwd(), "data", `state-${storeName}.json`);
}

// Missing file = first run ({}). A file that exists but won't parse is NOT silently treated
// as empty: it's kept aside as .corrupt-<time> (so nothing is lost) and the monitor
// re-learns from the next check.
export function loadState<T = StateMap>(storeName: string): T {
  const file = stateFile(storeName);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf-8");
  } catch {
    return {} as T; // first run
  }
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    const aside = `${file}.corrupt-${Date.now()}`;
    fs.renameSync(file, aside);
    console.error(`[state] ${path.basename(file)} was unreadable (${(err as Error).message}) — moved to ${path.basename(aside)}, starting fresh`);
    return {} as T;
  }
}

// Write-then-rename: a restart mid-write (every deploy sends SIGINT) can never leave a
// half-written state file behind — the old file stays until the new one is complete.
export function saveState<T = StateMap>(storeName: string, state: T): void {
  const file = stateFile(storeName);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), "utf-8");
  fs.renameSync(tmp, file);
}
