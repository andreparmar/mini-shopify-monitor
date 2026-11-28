import fs from "fs";
import path from "path";
import type { StateMap } from "./types";

function stateFile(storeName: string): string {
  return path.join(process.cwd(), "data", `state-${storeName}.json`);
}

export function loadState<T = StateMap>(storeName: string): T {
  const file = stateFile(storeName);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const raw = fs.readFileSync(file, "utf-8");
    return JSON.parse(raw) as T;
  } catch {
    return {} as T;
  }
}

export function saveState<T = StateMap>(storeName: string, state: T): void {
  const file = stateFile(storeName);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(state, null, 2), "utf-8");
}
