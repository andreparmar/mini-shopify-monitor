// Durable check journal: one JSON line per check / alert / restart, on the Fly volume
// (data/journal/YYYY-MM-DD.jsonl, UTC days, kept 14 days, ~0.3 MB/day). Fly's own log
// buffer only keeps the last ~100 lines; this is what proves "nothing was missed".
//
//   node dist/anf/journal.js [hours]     summary of the last N hours (default 12)
//   (cli.py → A&F watches → "What happened? (monitor report)" runs this on Fly)

import fs from "fs";
import path from "path";

export type JournalEntry =
  // watching: sku → "Home Alone Crew Sweatshirt L Regular" — what this run is meant to cover
  | { t: number; k: "start"; watching?: Record<string, string> }
  // tick: start time of the check round — one combined request covers several watches,
  // so entries sharing a tick are ONE check.
  // s: watched sizes A&F returned; unlisted: watched sizes A&F didn't list at all (item off the site)
  | { t: number; k: "online"; tick?: number; ok: true; ms: number; via: string; s: Record<string, [number, string]>; unlisted?: string[] }
  | { t: number; k: "online"; tick?: number; ok: false; err: string; blocked: boolean; skus?: string[] }
  | { t: number; k: "store"; ok: true; units: number; stores: number; missing?: string[]; skus?: string[] }
  | { t: number; k: "store"; ok: false; err: string; blocked: boolean }
  | { t: number; k: "alert"; kind: string; name: string; sizes: string[]; cart?: string }
  | { t: number; k: "health"; title: string }
  | { t: number; k: "search"; ok: true; term: string; results: number; matches: number; fresh: number }
  | { t: number; k: "search"; ok: false; term: string; err: string }
  // A watch added while running (the keyword search found a new listing).
  | { t: number; k: "watch"; watching: Record<string, string> };

export const KEEP_DAYS = 14;
const STORE_GAP_WARN_MS = 15 * 60_000; // in-store checks run every ~2–4 min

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
  const latency = okOnline.map((e) => e.ms).sort((a, b) => a - b);

  // Per size — coverage is judged for EVERY watched size, so one healthy watch can never
  // hide another that wasn't being checked.
  const lastStart = [...starts].reverse().find((e) => e.watching && Object.keys(e.watching).length);
  const added = entries.filter((e): e is Extract<JournalEntry, { k: "watch" }> => e.k === "watch");
  const addedSinceStart = added.filter((e) => !lastStart || e.t >= lastStart.t);
  const names: Record<string, string> = Object.assign({}, ...starts.map((e) => e.watching ?? {}), ...added.map((e) => e.watching));
  type SkuInfo = { checks: number[]; max: number; firstIn?: number; lastIn?: number; statuses: Set<string>; unlistedFrom?: number; failures: number };
  const info = new Map<string, SkuInfo>();
  const get = (sku: string) => {
    let r = info.get(sku);
    if (!r) info.set(sku, (r = { checks: [], max: 0, statuses: new Set<string>(), failures: 0 }));
    return r;
  };
  for (const e of okOnline) {
    const tick = e.tick ?? e.t;
    for (const [sku, [inv, status]] of Object.entries(e.s)) {
      const r = get(sku);
      r.checks.push(tick);
      r.max = Math.max(r.max, inv);
      r.statuses.add(status);
      r.unlistedFrom = undefined; // listed again
      if (inv > 0) {
        r.firstIn ??= e.t;
        r.lastIn = e.t;
      }
    }
    for (const sku of e.unlisted ?? []) {
      const r = get(sku);
      r.checks.push(tick); // checked, and A&F didn't list it
      r.unlistedFrom ??= tick;
    }
  }
  for (const e of badOnline) for (const sku of e.skus ?? []) get(sku).failures++;
  // Sizes this run is meant to watch (from the latest start); fall back to every size seen.
  const watched = lastStart?.watching
    ? [...new Set([...Object.keys(lastStart.watching), ...addedSinceStart.flatMap((e) => Object.keys(e.watching))])]
    : [...info.keys()];
  for (const sku of watched) get(sku);

  const skuGaps = new Map<string, { longest: number; from: number; big: Array<{ from: number; ms: number }> }>();
  for (const sku of watched) {
    const ticks = [...new Set(info.get(sku)!.checks)].sort((x, y) => x - y);
    const g: Array<{ from: number; ms: number }> = [];
    for (let i = 1; i < ticks.length; i++) g.push({ from: ticks[i - 1], ms: ticks[i] - ticks[i - 1] });
    if (ticks.length) g.push({ from: ticks[ticks.length - 1], ms: now - ticks[ticks.length - 1] });
    else g.push({ from: Math.max(sinceMs, okTimes[0] ?? sinceMs), ms: now - Math.max(sinceMs, okTimes[0] ?? sinceMs) });
    const top = g.reduce((x, y) => (y.ms > x.ms ? y : x), { from: 0, ms: 0 });
    skuGaps.set(sku, { longest: top.ms, from: top.from, big: g.filter((x) => x.ms > gapWarnS * 1000) });
  }

  L.push("");
  L.push(`Check rounds: ${okTimes.length} succeeded · ${failedRounds} with a failure (${badOnline.filter((e) => e.blocked).length} blocked)`);
  if (latency.length) L.push(`  response time: typical ${pct(latency, 0.5)}ms · 95% under ${pct(latency, 0.95)}ms · slowest ${latency[latency.length - 1]}ms`);
  // Records only exist from when this journal began (or the monitor was running): say so,
  // and scope the verdict to what is actually covered — never claim coverage we can't show.
  const coveredFrom = okTimes.length && okTimes[0] - sinceMs > gapWarnS * 1000 ? okTimes[0] : null;
  if (coveredFrom) L.push(`  ℹ️ no checks recorded before ${fmtTime(coveredFrom)} (the journal began then, or the monitor wasn't running)`);
  for (const e of badOnline.slice(-3)) L.push(`  recent failure ${fmtTime(e.t)}: ${e.err.slice(0, 120)}`);

  L.push("");
  L.push("Each watched size:");
  for (const sku of watched) {
    const r = info.get(sku)!;
    const gp = skuGaps.get(sku)!;
    const label = names[sku] ? `${names[sku]} (${sku})` : sku;
    L.push(`  ${label}`);
    L.push(
      r.max > 0
        ? `    🟢 IN STOCK seen — up to ${r.max} units, ${fmtTime(r.firstIn!)} → ${fmtTime(r.lastIn!)}`
        : r.statuses.size
          ? `    0 units in every check (${[...r.statuses].join("/")})`
          : "    no stock reading in this window"
    );
    if (r.unlistedFrom) L.push(`    ⓘ not listed on A&F since ${fmtTime(r.unlistedFrom)} — still checked every round`);
    L.push(
      gp.big.length
        ? `    ⚠️ NOT checked for ${fmtDur(gp.longest)} (from ${fmtTime(gp.from)})${r.failures ? ` — ${r.failures} failed check(s)` : ""}`
        : `    checked ${new Set(r.checks).size} times · never more than ${fmtDur(gp.longest)} apart`
    );
  }

  const storeGappy: string[] = [];
  if (stores.length) {
    const missing = new Set(okStores.flatMap((e) => e.missing ?? []));
    L.push("");
    L.push(`In-store checks: ${okStores.length} succeeded · ${stores.length - okStores.length} failed · most units seen ${Math.max(0, ...okStores.map((e) => e.units))}`);
    if (missing.size) L.push(`  ⚠️ store(s) missing from A&F's list at times: ${[...missing].join(", ")}`);
    // Per size where recorded (older entries didn't list sizes: they count for every in-store size).
    const storeSkus = [...new Set(okStores.flatMap((e) => e.skus ?? []))];
    const buckets = storeSkus.length ? storeSkus : ["every in-store size"];
    for (const sku of buckets) {
      const ticks = okStores.filter((e) => !e.skus || sku === "every in-store size" || e.skus.includes(sku)).map((e) => e.t).sort((x, y) => x - y);
      let worst = { from: 0, ms: 0 };
      for (let i = 1; i < ticks.length; i++) if (ticks[i] - ticks[i - 1] > worst.ms) worst = { from: ticks[i - 1], ms: ticks[i] - ticks[i - 1] };
      if (ticks.length && now - ticks[ticks.length - 1] > worst.ms) worst = { from: ticks[ticks.length - 1], ms: now - ticks[ticks.length - 1] };
      if (worst.ms > STORE_GAP_WARN_MS) {
        storeGappy.push(names[sku] ?? sku);
        L.push(`  ⚠️ ${names[sku] ?? sku}: no in-store check for ${fmtDur(worst.ms)} (from ${fmtTime(worst.from)})`);
      }
    }
  }

  const searches = entries.filter((e): e is Extract<JournalEntry, { k: "search" }> => e.k === "search");
  if (searches.length) {
    const okS = searches.filter((e): e is Extract<JournalEntry, { k: "search"; ok: true }> => e.ok);
    const terms = [...new Set(searches.map((e) => e.term))];
    const lastOk = okS.length ? okS[okS.length - 1].t : null;
    L.push("");
    L.push(`Keyword search (${terms.map((x) => `"${x}"`).join(", ")}): ${okS.length} searches · ${searches.length - okS.length} failed · new listings found: ${okS.reduce((a, e) => a + e.fresh, 0)}`);
    if (lastOk && now - lastOk > 30 * 60_000) L.push(`  ⚠️ no successful keyword search for ${fmtDur(now - lastOk)}`);
  }

  L.push("");
  L.push(alerts.length ? `Alerts sent: ${alerts.length}` : "Alerts sent: none");
  for (const a of alerts) L.push(`  ${fmtTime(a.t)} ${a.kind} · ${a.name} · ${a.sizes.join(", ")}${a.cart ? ` · cart: ${a.cart}` : ""}`);
  if (health.length) L.push(`Health warnings: ${health.map((h) => `${fmtTime(h.t)} ${h.title}`).join(" · ")}`);
  if (starts.length) L.push(`Restarts: ${starts.length} (${starts.map((s) => fmtTime(s.t)).join(", ")})`);

  L.push("");
  const anyStock = watched.some((sku) => info.get(sku)!.max > 0);
  const gappy = watched.filter((sku) => skuGaps.get(sku)!.big.length);
  L.push(
    !okTimes.length
      ? "Verdict: ⚠️ no successful online checks in this window."
      : gappy.length || storeGappy.length
        ? `Verdict: ⚠️ gaps in checking (above): ${[...gappy.map((sku) => `${names[sku] ?? sku} online`), ...storeGappy.map((n) => `${n} in-store`)].join(", ")} — a restock during a gap could have been missed.`
        : anyStock
          ? "Verdict: every watched size was checked continuously, and stock WAS seen — see above and 'Alerts sent'."
          : `Verdict: ✅ every watched size was checked continuously${coveredFrom ? ` from ${fmtTime(coveredFrom)}` : ""} and none came back in stock — nothing was missed${coveredFrom ? " in that time" : ""}.`
  );
  return L.join("\n");
}

if (require.main === module) {
  const hours = Math.max(1, Number(process.argv[2] ?? 12) || 12);
  const now = Date.now();
  const since = now - hours * 3_600_000;
  console.log(summarize(readSince(since, now), since, now));
}
