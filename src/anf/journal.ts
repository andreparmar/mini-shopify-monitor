// Durable check journal: one JSON line per check / alert / restart, on the Fly volume
// (data/journal/YYYY-MM-DD.jsonl, UTC days, kept 14 days, ~0.3 MB/day). Fly's own log
// buffer only keeps the last ~100 lines; this is what proves "nothing was missed".
//
//   node dist/anf/journal.js [hours]     summary of the last N hours (default 12)
//   (cli.py → A&F watches → "What happened? (monitor report)" runs this on Fly)

import fs from "fs";
import path from "path";

export type JournalEntry =
  | { t: number; k: "start" }
  // tick: start time of the check round — one combined request covers several watches,
  // so entries sharing a tick are ONE check.
  | { t: number; k: "online"; tick?: number; ok: true; ms: number; via: string; s: Record<string, [number, string]> }
  | { t: number; k: "online"; tick?: number; ok: false; err: string; blocked: boolean }
  | { t: number; k: "store"; ok: true; units: number; stores: number; missing?: string[] }
  | { t: number; k: "store"; ok: false; err: string; blocked: boolean }
  | { t: number; k: "alert"; kind: string; name: string; sizes: string[]; cart?: string }
  | { t: number; k: "health"; title: string };

export const KEEP_DAYS = 14;

function journalDir(): string {
  return path.join(process.cwd(), "data", "journal");
}

function dayFile(t: number): string {
  return path.join(journalDir(), `${new Date(t).toISOString().slice(0, 10)}.jsonl`);
}

let lastPrunedDay = "";
let warned = false;

// Never throws: a full disk or a permissions problem must not stop the monitor.
export function record(entry: JournalEntry): void {
  try {
    fs.mkdirSync(journalDir(), { recursive: true });
    fs.appendFileSync(dayFile(entry.t), JSON.stringify(entry) + "\n");
    const day = new Date(entry.t).toISOString().slice(0, 10);
    if (day !== lastPrunedDay) {
      lastPrunedDay = day;
      prune(entry.t);
    }
  } catch (err) {
    if (!warned) console.warn(`[anf][journal] couldn't write the check journal: ${(err as Error).message}`);
    warned = true;
  }
}

function prune(now: number): void {
  const cutoff = new Date(now - KEEP_DAYS * 86_400_000).toISOString().slice(0, 10);
  for (const f of fs.readdirSync(journalDir())) {
    if (/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f) && f.slice(0, 10) < cutoff) fs.rmSync(path.join(journalDir(), f), { force: true });
  }
}

export function readSince(sinceMs: number, now = Date.now()): JournalEntry[] {
  const out: JournalEntry[] = [];
  if (!fs.existsSync(journalDir())) return out;
  const firstDay = new Date(sinceMs).toISOString().slice(0, 10);
  const lastDay = new Date(now).toISOString().slice(0, 10);
  for (const f of fs.readdirSync(journalDir()).sort()) {
    const day = f.slice(0, 10);
    if (!f.endsWith(".jsonl") || day < firstDay || day > lastDay) continue;
    for (const line of fs.readFileSync(path.join(journalDir(), f), "utf8").split("\n")) {
      if (!line) continue;
      try {
        const e = JSON.parse(line) as JournalEntry;
        if (e.t >= sinceMs && e.t <= now) out.push(e);
      } catch {
        // a torn last line (restart mid-write) is skipped, never fatal
      }
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

const fmtTime = (t: number) => new Date(t).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit" });
const fmtDur = (ms: number) => (ms >= 3_600_000 ? `${(ms / 3_600_000).toFixed(1)}h` : ms >= 60_000 ? `${Math.round(ms / 60_000)}m` : `${Math.round(ms / 1000)}s`);

function pct(sorted: number[], p: number): number {
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : 0;
}

// Plain-English report. `gapWarnS`: an online gap longer than this is called out.
export function summarize(entries: JournalEntry[], sinceMs: number, now = Date.now(), gapWarnS = 180): string {
  const L: string[] = [];
  L.push(`A&F monitor report — ${fmtTime(sinceMs)} → ${fmtTime(now)} ET (${fmtDur(now - sinceMs)})`);
  if (!entries.length) return L.concat("", "No journal entries in this window (the journal started recording when this version was deployed).").join("\n");

  const starts = entries.filter((e) => e.k === "start");
  const online = entries.filter((e): e is Extract<JournalEntry, { k: "online" }> => e.k === "online");
  const okOnline = online.filter((e): e is Extract<JournalEntry, { k: "online"; ok: true }> => e.ok);
  const badOnline = online.filter((e): e is Extract<JournalEntry, { k: "online"; ok: false }> => !e.ok);
  const stores = entries.filter((e): e is Extract<JournalEntry, { k: "store" }> => e.k === "store");
  const okStores = stores.filter((e): e is Extract<JournalEntry, { k: "store"; ok: true }> => e.ok);
  const alerts = entries.filter((e): e is Extract<JournalEntry, { k: "alert" }> => e.k === "alert");
  const health = entries.filter((e): e is Extract<JournalEntry, { k: "health" }> => e.k === "health");

  // Coverage: gaps between successful check rounds, and from the last one to now.
  const okTimes = [...new Set(okOnline.map((e) => e.tick ?? e.t))].sort((a, b) => a - b);
  const failedRounds = new Set(badOnline.map((e) => e.tick ?? e.t)).size;
  const gaps: Array<{ from: number; ms: number }> = [];
  for (let i = 1; i < okTimes.length; i++) gaps.push({ from: okTimes[i - 1], ms: okTimes[i] - okTimes[i - 1] });
  if (okTimes.length) gaps.push({ from: okTimes[okTimes.length - 1], ms: now - okTimes[okTimes.length - 1] });
  const longest = gaps.reduce((a, g) => (g.ms > a.ms ? g : a), { from: 0, ms: 0 });
  const bigGaps = gaps.filter((g) => g.ms > gapWarnS * 1000);
  const latency = okOnline.map((e) => e.ms).sort((a, b) => a - b);

  // Stock seen for watched sizes.
  const seen = new Map<string, { max: number; firstIn?: number; lastIn?: number; statuses: Set<string> }>();
  for (const e of okOnline) {
    for (const [sku, [inv, status]] of Object.entries(e.s)) {
      const r = seen.get(sku) ?? { max: 0, statuses: new Set<string>() };
      r.max = Math.max(r.max, inv);
      r.statuses.add(status);
      if (inv > 0) {
        r.firstIn ??= e.t;
        r.lastIn = e.t;
      }
      seen.set(sku, r);
    }
  }

  L.push("");
  L.push(`Online checks: ${okTimes.length} succeeded · ${failedRounds} with a failure (${badOnline.filter((e) => e.blocked).length} blocked)`);
  if (latency.length) L.push(`  response time: typical ${pct(latency, 0.5)}ms · 95% under ${pct(latency, 0.95)}ms · slowest ${latency[latency.length - 1]}ms`);
  // Records only exist from when this journal began (or the monitor was running): say so,
  // and scope the verdict to what is actually covered — never claim coverage we can't show.
  const coveredFrom = okTimes.length && okTimes[0] - sinceMs > gapWarnS * 1000 ? okTimes[0] : null;
  if (coveredFrom) L.push(`  ℹ️ no checks recorded before ${fmtTime(coveredFrom)} (the journal began then, or the monitor wasn't running)`);
  if (okTimes.length) {
    L.push(`  first ${fmtTime(okTimes[0])} · last ${fmtTime(okTimes[okTimes.length - 1])} · longest gap ${fmtDur(longest.ms)}${longest.ms > gapWarnS * 1000 ? ` (from ${fmtTime(longest.from)})` : ""}`);
  }
  if (bigGaps.length) L.push(`  ⚠️ ${bigGaps.length} gap(s) over ${fmtDur(gapWarnS * 1000)} without a successful check: ${bigGaps.slice(0, 5).map((g) => `${fmtTime(g.from)} (${fmtDur(g.ms)})`).join(", ")}`);
  for (const e of badOnline.slice(-3)) L.push(`  recent failure ${fmtTime(e.t)}: ${e.err.slice(0, 120)}`);

  L.push("");
  L.push("Your sizes:");
  for (const [sku, r] of seen) {
    L.push(
      r.max > 0
        ? `  ${sku}: 🟢 IN STOCK seen — up to ${r.max} units, ${fmtTime(r.firstIn!)} → ${fmtTime(r.lastIn!)}`
        : `  ${sku}: 0 units in every check (${[...r.statuses].join("/")})`
    );
  }

  if (stores.length) {
    const missing = new Set(okStores.flatMap((e) => e.missing ?? []));
    L.push("");
    L.push(`In-store checks: ${okStores.length} succeeded · ${stores.length - okStores.length} failed · most units seen ${Math.max(0, ...okStores.map((e) => e.units))}`);
    if (missing.size) L.push(`  ⚠️ store(s) missing from A&F's list at times: ${[...missing].join(", ")}`);
  }

  L.push("");
  L.push(alerts.length ? `Alerts sent: ${alerts.length}` : "Alerts sent: none");
  for (const a of alerts) L.push(`  ${fmtTime(a.t)} ${a.kind} · ${a.name} · ${a.sizes.join(", ")}${a.cart ? ` · cart: ${a.cart}` : ""}`);
  if (health.length) L.push(`Health warnings: ${health.map((h) => `${fmtTime(h.t)} ${h.title}`).join(" · ")}`);
  if (starts.length) L.push(`Restarts: ${starts.length} (${starts.map((s) => fmtTime(s.t)).join(", ")})`);

  L.push("");
  const anyStock = [...seen.values()].some((r) => r.max > 0);
  const covered = okTimes.length > 0 && !bigGaps.length;
  L.push(
    covered
      ? anyStock
        ? "Verdict: monitoring was continuous, and stock WAS seen — see 'Your sizes' and 'Alerts sent'."
        : `Verdict: ✅ monitoring was continuous${coveredFrom ? ` from ${fmtTime(coveredFrom)}` : ""} (never more than ${fmtDur(longest.ms)} between successful checks) and your sizes never came back in stock — nothing was missed${coveredFrom ? " in that time" : ""}.`
      : okTimes.length
        ? "Verdict: ⚠️ there were gaps in monitoring (above) — a restock during a gap could have been missed."
        : "Verdict: ⚠️ no successful online checks in this window."
  );
  return L.join("\n");
}

if (require.main === module) {
  const hours = Math.max(1, Number(process.argv[2] ?? 12) || 12);
  const now = Date.now();
  const since = now - hours * 3_600_000;
  console.log(summarize(readSince(since, now), since, now));
}
