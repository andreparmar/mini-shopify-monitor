// Things you change from Discord that apply INSTANTLY (no restart): muted items and words,
// paused hunts / deals / phone pings, quiet hours. Kept on the volume (state-bot-prefs.json).
//
// Safety rule: nothing here can silence a RESTOCK of a watched item completely — a muted
// item still gets restock alerts, and pausing the phone still posts to Discord.

import { loadState, saveState } from "../state";

const NAME = "bot-prefs";

export interface QuietHours {
  start: string; // "23:00"
  end: string; // "08:00"
  tz: string; // IANA
  keepPriceErrors: boolean; // a possible price error still pings @everyone
}

export interface Prefs {
  mutedProducts: Record<string, { until: number | null; name: string }>; // productId →
  mutedWords: Record<string, { until: number | null }>; // lowercase word/phrase →
  pausedHunts: Record<string, number>; // hunt name → until
  pause: { deals?: number; phone?: number }; // until
  quiet?: QuietHours;
}

let prefs: Prefs | null = null;

function load(): Prefs {
  if (prefs) return prefs;
  const p = loadState<Partial<Prefs>>(NAME);
  prefs = { mutedProducts: p.mutedProducts ?? {}, mutedWords: p.mutedWords ?? {}, pausedHunts: p.pausedHunts ?? {}, pause: p.pause ?? {}, ...(p.quiet ? { quiet: p.quiet } : {}) };
  return prefs;
}

function save(): void {
  saveState(NAME, load());
}

// For tests.
export function resetPrefs(p?: Prefs): void {
  prefs = p ?? { mutedProducts: {}, mutedWords: {}, pausedHunts: {}, pause: {} };
}

// Factory reset: every mute, pause and quiet hour gone (saved).
export function clearPrefs(): void {
  prefs = { mutedProducts: {}, mutedWords: {}, pausedHunts: {}, pause: {} };
  save();
}

const live = (until: number | null | undefined, now: number) => until === null || (until !== undefined && until > now);

export function getPrefs(now = Date.now()): Prefs {
  const p = load();
  let dirty = false;
  for (const [k, v] of Object.entries(p.mutedProducts)) if (!live(v.until, now)) (delete p.mutedProducts[k], (dirty = true));
  for (const [k, v] of Object.entries(p.mutedWords)) if (!live(v.until, now)) (delete p.mutedWords[k], (dirty = true));
  for (const [k, v] of Object.entries(p.pausedHunts)) if (v <= now) (delete p.pausedHunts[k], (dirty = true));
  for (const k of ["deals", "phone"] as const) if (p.pause[k] !== undefined && p.pause[k]! <= now) (delete p.pause[k], (dirty = true));
  if (dirty) save();
  return p;
}

export function productMuted(productId: string, now = Date.now()): boolean {
  return productId in getPrefs(now).mutedProducts;
}

// The muted word in this name, if any ("dress" mutes "Satin Midi Dress").
export function mutedWordIn(name: string, now = Date.now()): string | null {
  const n = name.toLowerCase();
  return Object.keys(getPrefs(now).mutedWords).find((w) => n.includes(w)) ?? null;
}

// A deal post for this item should be skipped (muted item, or a muted word in its name).
export function dealHidden(productId: string, name: string, now = Date.now()): string | null {
  if (productMuted(productId, now)) return "muted item";
  const w = mutedWordIn(name, now);
  return w ? `muted word "${w}"` : null;
}

export function huntPaused(huntName: string, now = Date.now()): boolean {
  const p = getPrefs(now);
  return (p.pause.deals ?? 0) > now || (p.pausedHunts[huntName] ?? 0) > now;
}

export function phonePaused(now = Date.now()): boolean {
  return (getPrefs(now).pause.phone ?? 0) > now;
}

function minutesOf(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

export function inQuietHours(q: QuietHours | undefined, now = new Date()): boolean {
  if (!q) return false;
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: q.tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const cur = Number(parts.find((p) => p.type === "hour")!.value) * 60 + Number(parts.find((p) => p.type === "minute")!.value);
  const s = minutesOf(q.start);
  const e = minutesOf(q.end);
  return s <= e ? cur >= s && cur < e : cur >= s || cur < e;
}

export function quietNow(now = new Date()): QuietHours | null {
  const q = getPrefs(now.getTime()).quiet;
  return q && inQuietHours(q, now) ? q : null;
}

// ── Changes ──────────────────────────────────────────────────────────────────

export function muteProduct(productId: string, name: string, until: number | null): void {
  load().mutedProducts[productId] = { until, name };
  save();
}

export function muteWord(word: string, until: number | null): void {
  load().mutedWords[word.toLowerCase().trim()] = { until };
  save();
}

// Removes a product id or a word. Returns what was removed (for the reply), or null.
export function unmute(key: string): string | null {
  const p = load();
  if (p.mutedProducts[key]) {
    const n = p.mutedProducts[key].name;
    delete p.mutedProducts[key];
    save();
    return n;
  }
  const w = key.toLowerCase().trim();
  if (p.mutedWords[w]) {
    delete p.mutedWords[w];
    save();
    return `"${w}"`;
  }
  return null;
}

export function pauseHunt(name: string, until: number): void {
  load().pausedHunts[name] = until;
  save();
}

export function setPause(what: "deals" | "phone", until: number | null): void {
  const p = load();
  if (until === null) delete p.pause[what];
  else p.pause[what] = until;
  save();
}

export function resumeHunt(name: string): boolean {
  const p = load();
  const had = name in p.pausedHunts;
  delete p.pausedHunts[name];
  save();
  return had;
}

export function setQuiet(q: QuietHours | null): void {
  const p = load();
  if (q) p.quiet = q;
  else delete p.quiet;
  save();
}
