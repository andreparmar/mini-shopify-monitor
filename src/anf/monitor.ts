import { loadState, saveState } from "../state";
import {
  checkDiscordWebhook, describeStockChange, sendAnfDealAlert, discordWebhookFor, DiscordWebhookGoneError, postDiscord, sendAnfHealthAlert, sendAnfRestockAlert, sendAnfStockChangeAlert,
  type AnfDiscordOptions, type AnfStockChange,
} from "../notifier";
import { ago, buildSnapshotEmbed, dueSlot, stats, type CheckKind, type WatchStockLine } from "./stats";
import { AnfBlockedError, AnfClient } from "./http";
import { parsePdp, watchCovers, withGridPosition, type HiddenColorwayLookup } from "./parse";
import { AnfCollectionGoneError, BATCH_MAX, fetchCollection, fetchCollectionsBatch } from "./stockapi";
import { record as journal } from "./journal";
import { runAccountWatch } from "./accountwatch";
import { couponAdvice } from "./coupons";
import { matchesKeywords, searchListings, watchForListing, type SearchListing } from "./keywords";
import { searchStoreStock, type AnfStoreStock } from "./stores";
import { AnfAccount, AnfLoginRejectedError, decodeSession, readAccountCredentials, readAccountSession, RESYNC_HINT, type AnfSavedSession } from "./account";
import { lastCheck, latestWatchData, registerAccount, sharedAccount } from "./hub";
import { hasLiveConfig, liveAnf, liveVersion } from "../liveconfig";
import { markPosts } from "../discord/posts";
import { alertButtons } from "../discord/ids";
import { productMuted } from "../discord/prefs";
import type { AnfCartOutcome, AnfCartResult, AnfCollection, AnfColorway, AnfConfig, AnfSku, AnfStateMap, AnfWatch } from "./types";

const STATE_NAME = "anf";
const STORE_STATE_NAME = "anf-stores";
const DISCOVERED_STATE_NAME = "anf-discovered"; // items the keyword search found
const LEVELS_STATE_NAME = "anf-levels"; // productId → shortSku → units, for stock-change pings
const PRICES_STATE_NAME = "anf-watch-prices"; // productId → lowest price last seen
const MOVED_STATE_NAME = "anf-collections"; // productId → collection id A&F moved it to
const RELOCATE_EVERY_MS = 10 * 60_000; // how often to look up a product A&F seems to have moved
const UNLISTED_STATE_NAME = "anf-unlisted"; // watches A&F has taken off the site, and since when
const KEYWORD_RANGE: [number, number] = [240, 420]; // keyword search every 4–7 min (new listings, not stock)
type DiscoveredMap = Record<string, { seen: string[]; watches: AnfWatch[]; initialized: boolean }>; // by owning watch's productId
const FAILURES_BEFORE_HEALTH_ALERT = 2; // tell you fast when a check type stops working
const NON_BLOCK_RETRY_MS = 30_000; // retry spacing after a non-block failure (× failures in a row)
const RAMP_START = 3; // pace ×3 right after a block…
const RAMP_DECAY = 0.85; // …easing ×0.85 per clean check (back to normal in ~7)
const DEFAULT_STORE_INTERVAL_S = 120;
const STORE_DATA_FRESH_MS = 10 * 60_000; // attach store stock to online alerts if this recent
const AUTO_CART_TIMEOUT_MS = 25_000; // never hold a restock alert longer than this

// After a block/error, stop hitting that endpoint for a while instead of polling straight
// through it — hammering a soft block is how it becomes a hard IP ban.
const BACKOFF_BASE_MS = 2 * 60_000;
const BACKOFF_MAX_MS = 15 * 60_000;

export function backoffMs(consecutiveFailures: number, retryAfterSec: number | null): number {
  const exp = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, consecutiveFailures - 1));
  const serverAsked = retryAfterSec !== null ? retryAfterSec * 1000 : 0;
  return Math.max(exp, serverAsked);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// Randomized spacing (±25%) so checks never land on a fixed, machine-like rhythm.
export function jitter(ms: number, spread = 0.25): number {
  return Math.round(ms * (1 - spread + Math.random() * spread * 2));
}

// Human-like spacing between checks: each wait is drawn fresh from [min, max] seconds,
// leaning toward the short end (most refreshes come quickly, the odd one waits longer),
// and is never within ~8% of the previous wait — so no rhythm ever repeats.
export class Pacer {
  private last: number | null = null;

  constructor(readonly minS: number, readonly maxS: number, private readonly rand: () => number = Math.random) {
    if (!(minS > 0 && maxS > minS)) throw new Error(`invalid pace range ${minS}-${maxS}s`);
  }

  nextMs(): number {
    const span = this.maxS - this.minS;
    const gap = Math.max(3, span * 0.08); // minimum difference from the previous wait
    let s = this.minS;
    for (let i = 0; i < 8; i++) {
      s = this.minS + Math.min(this.rand(), this.rand()) * span; // density falls off toward max
      if (this.last === null || Math.abs(s - this.last) >= gap) break;
    }
    if (this.last !== null && Math.abs(s - this.last) < gap) {
      s = this.last + gap <= this.maxS ? this.last + gap : this.last - gap; // force a different wait
    }
    s = Math.min(this.maxS, Math.max(this.minS, s));
    this.last = s;
    return Math.round(s * 1000);
  }
}

export function paceRange(range: [number, number] | undefined, fallbackS: number): [number, number] {
  return range ?? [Math.round(fallbackS * 0.75), Math.round(fallbackS * 1.25)];
}

// ── Online (product page) ────────────────────────────────────────────────────

export interface WatchEvaluation {
  colorway: AnfColorway | undefined;
  matching: AnfSku[]; // every SKU the watch covers (any stock)
  newlyAvailable: AnfSku[]; // covered SKUs that just became buyable
  firstSighting: boolean; // none of the newly available SKUs were ever seen before
}

// Pure decision step: what changed for one watch between the saved state and this poll.
export function evaluateWatch(collection: AnfCollection, watch: AnfWatch, state: AnfStateMap): WatchEvaluation {
  const matching = collection.skus.filter((s) => watchCovers(s, watch));
  const newlyAvailable = matching.filter((s) => s.available && !state[s.shortSku]?.available);
  return {
    colorway: collection.colorways.find((c) => c.productId === watch.productId),
    matching,
    newlyAvailable,
    firstSighting: newlyAvailable.length > 0 && newlyAvailable.every((s) => !state[s.shortSku]),
  };
}

// ── In-store ─────────────────────────────────────────────────────────────────

export type StoreQtyMap = Record<string, number>; // "storeNumber:shortSku" -> units

export interface StoreEvaluation {
  watched: AnfStoreStock[]; // results limited to the watch's stores
  current: StoreQtyMap; // units now, per watched store × covered SKU (absent = 0)
  newlyInStore: AnfSku[]; // covered SKUs that just appeared (0 → >0) at any watched store
}

// Pure decision step for one watch's store results.
export function evaluateStores(
  results: AnfStoreStock[],
  watch: AnfWatch,
  covered: AnfSku[],
  previous: StoreQtyMap | undefined
): StoreEvaluation {
  const only = watch.stores?.storeNumbers ?? [];
  const watched = only.length ? results.filter((st) => only.includes(st.storeNumber)) : results;
  const current: StoreQtyMap = {};
  const newly = new Set<string>();
  for (const st of watched) {
    for (const sku of covered) {
      const qty = st.stock.find((x) => x.shortSku === sku.shortSku)?.quantity ?? 0;
      const key = `${st.storeNumber}:${sku.shortSku}`;
      if (qty > 0) current[key] = qty;
      if (qty > 0 && !((previous?.[key] ?? 0) > 0)) newly.add(sku.shortSku);
    }
  }
  return { watched, current, newlyInStore: covered.filter((s) => newly.has(s.shortSku)) };
}

// ── Shared helpers ───────────────────────────────────────────────────────────

// Centre of the store search: ANF_STORE_LOCATION="lat,lng" (set by the CLI, synced to
// Fly secrets). Kept out of config.json because the repo is public.
export function readStoreLocation(env = process.env): { latitude: number; longitude: number; label: string } | null {
  const m = (env.ANF_STORE_LOCATION ?? "").match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/);
  if (!m) return null;
  return { latitude: Number(m[1]), longitude: Number(m[2]), label: env.ANF_STORE_LOCATION_LABEL || "your location" };
}

function describeWatch(w: AnfWatch): string {
  const sizes = w.shortSkus?.length
    ? `${w.shortSkus.length} size(s)`
    : `${w.sizes.length ? w.sizes.join("/") : "all sizes"}${w.lengths.length ? ` × ${w.lengths.join("/")}` : ""}`;
  const stores = w.stores
    ? ` + in-store (${w.stores.storeNumbers.length ? `${w.stores.storeNumbers.length} picked` : `all within ${w.stores.radiusMiles} mi`})`
    : "";
  const discord = w.discord?.length ? ` + Discord ${w.discord.join(",")}` : "";
  const cart = w.autoCart ? " + auto-cart" : "";
  const kw = w.keywords ? ` + keyword search "${w.keywords.search}"` : "";
  const found = w.foundBy ? ` (found by keyword search for ${w.foundBy})` : "";
  return `${w.name} [${sizes}]${stores}${discord}${cart}${kw}${found}`;
}

export function watchKey(w: AnfWatch): string {
  return `${w.productId}|${(w.shortSkus ?? []).join(",")}|${w.sizes.join(",")}|${w.lengths.join(",")}`;
}

export async function safeHealthAlert(title: string, body: string): Promise<void> {
  try {
    await sendAnfHealthAlert(title, body);
    stats.healthPush();
    journal({ t: Date.now(), k: "health", title });
  } catch (err) {
    console.error(`[anf][ERROR] health alert failed: ${(err as Error).message}`);
  }
}

// While checks keep failing, remind again this often — one alert at the start of a long
// outage is too easy to miss (2026-12-11: 29 h blind after a single 4:31 AM alert).
export const STILL_FAILING_REMIND_MS = 3 * 60 * 60_000;

// Tracks consecutive failures + backoff for one endpoint: a notice when it starts failing,
// a reminder every few hours while it keeps failing, and one when it recovers.
export class Health {
  private failures = new Map<string, number>();
  private failingSince = new Map<string, number>();
  private lastReminder = new Map<string, number>();
  private pausedUntil = new Map<string, number>();
  // Pace multiplier after a block: right after one clears, checks run RAMP_START× slower,
  // easing back to normal over ~7 clean checks. Snapping straight back to full speed is
  // what turns one soft block into the next one.
  private ramp = 1;
  private blockedThisTick = false;
  private okThisTick = false;

  constructor(private readonly what: string) {}

  // Called once per loop tick; returns the multiplier for the wait before the next tick.
  nextPaceFactor(): number {
    if (this.blockedThisTick) this.ramp = RAMP_START;
    else if (this.okThisTick && this.ramp > 1) this.ramp = this.ramp * RAMP_DECAY < 1.05 ? 1 : this.ramp * RAMP_DECAY;
    this.blockedThisTick = this.okThisTick = false;
    return this.ramp;
  }

  paused(key: string): boolean {
    return Date.now() < (this.pausedUntil.get(key) ?? 0);
  }

  async failed(key: string, err: unknown, client: AnfClient, label = key): Promise<void> {
    const n = (this.failures.get(key) ?? 0) + 1;
    this.failures.set(key, n);
    if (n === 1) this.failingSince.set(key, Date.now());
    const blocked = err instanceof AnfBlockedError;
    if (blocked) this.blockedThisTick = true;
    stats.checkFailed(this.what as CheckKind, blocked);
    // A real block backs off (2→4→8→15 min) so a soft block never becomes an IP ban. A
    // network blip / 5xx / odd reply isn't a block: retry soon (30s, 60s, …) so a passing
    // error can't open a multi-minute hole where a restock could slip by.
    const wait = blocked ? backoffMs(n, (err as AnfBlockedError).retryAfterSec) : Math.min(backoffMs(n, null), jitter(NON_BLOCK_RETRY_MS * n));
    this.pausedUntil.set(key, Date.now() + wait);
    console.error(
      `[anf][${this.what}] ${blocked ? "BLOCKED" : "FAILED"} (${n}x) ${label}: ${(err as Error).message} — pausing ${Math.round(wait / 1000)}s`
    );
    if (blocked) client.reset(); // don't keep riding a burned session
    if (n === FAILURES_BEFORE_HEALTH_ALERT) {
      await safeHealthAlert(
        `A&F ${this.what} checks failing — ${label}`,
        `${n} ${this.what} checks in a row failed for ${label} — its alerts are paused until it recovers.\n${(err as Error).message}`
      );
      this.lastReminder.set(key, Date.now());
    } else if (n > FAILURES_BEFORE_HEALTH_ALERT && Date.now() - (this.lastReminder.get(key) ?? 0) >= STILL_FAILING_REMIND_MS) {
      const hours = (Date.now() - (this.failingSince.get(key) ?? Date.now())) / 3_600_000;
      await safeHealthAlert(
        `STILL failing: A&F ${this.what} checks — ${label}`,
        `Not working for ${hours < 1 ? `${Math.round(hours * 60)} min` : `${hours.toFixed(1)} h`} (${n} checks in a row) — no alerts for it until this is fixed.\n${(err as Error).message}`
      );
      this.lastReminder.set(key, Date.now());
    }
  }

  async ok(key: string): Promise<void> {
    this.okThisTick = true;
    stats.checkOk(this.what as CheckKind);
    if ((this.failures.get(key) ?? 0) >= FAILURES_BEFORE_HEALTH_ALERT) {
      await safeHealthAlert(`A&F ${this.what} checks recovered`, `${this.what} checks are working again — alerts resumed.`);
    }
    this.failures.set(key, 0);
    this.failingSince.delete(key);
    this.lastReminder.delete(key);
    this.pausedUntil.delete(key);
  }
}

const dollars = (v: unknown): number | null => {
  const m = /\$?\s*([\d,]+(?:\.\d+)?)/.exec(String(v ?? ""));
  return m ? Number(m[1].replace(/,/g, "")) : null;
};
const dollarText = (n: number) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;

// The lowest price you can pay for a product right now (sale or app/member price).
export function lowestPrice(skus: AnfSku[]): number | null {
  const all = skus.flatMap((s) => [dollars(s.price), dollars(s.memberPrice)]).filter((n): n is number => n !== null && n > 0);
  return all.length ? Math.min(...all) : null;
}

// Price change on a watched item worth a message: a markdown, or crossing your target.
// The first price seen is only a baseline — unless it's already at/under your target.
export function watchPriceEvent(prev: number | undefined, price: number, target?: number): { kind: "PRICE DROP" | "TARGET HIT"; was: number | null } | null {
  const hitsTarget = target !== undefined && price <= target;
  if (prev === undefined) return hitsTarget ? { kind: "TARGET HIT", was: null } : null;
  if (price >= prev - 0.009) return null;
  return { kind: hitsTarget && prev > target! ? "TARGET HIT" : "PRICE DROP", was: prev };
}

// Sizes whose unit count differs from the last check. No baseline yet (first check of a
// product, or a fresh install) → nothing: the first look sets the baseline silently.
export function stockChanges(before: Record<string, number> | undefined, own: AnfSku[]): AnfStockChange[] {
  if (!before) return [];
  return own
    .filter((s) => before[s.shortSku] !== s.inventory)
    .map((s) => ({ sku: s, before: s.shortSku in before ? before[s.shortSku] : null, after: s.inventory }));
}

function discordFor(config: AnfConfig, w: AnfWatch, col: AnfCollection | undefined): AnfDiscordOptions | undefined {
  if (!w.discord?.length) return undefined;
  return {
    labels: w.discord,
    username: config.discordUsername,
    avatarUrl: config.discordAvatarUrl,
    allSkus: col?.skus.filter((s) => s.productId === w.productId),
  };
}

// Tracks the fast stock API. Failures never stop alerts (the page fallback takes over);
// this only tells you once when the fast path is down and once when it's back.
class ApiHealth {
  private failures = new Map<string, number>();

  async note(key: string, err: unknown): Promise<void> {
    const n = (this.failures.get(key) ?? 0) + 1;
    this.failures.set(key, n);
    console.warn(`[anf][online] fast stock API not used (${n}x): ${(err as Error).message} — using the product page`);
    if (n === FAILURES_BEFORE_HEALTH_ALERT) {
      await safeHealthAlert(
        "A&F fast stock check is down",
        "Using the slower product-page fallback — restock alerts still work, just a bit slower.\n" + (err as Error).message
      );
    }
  }

  async ok(key: string): Promise<void> {
    if ((this.failures.get(key) ?? 0) >= FAILURES_BEFORE_HEALTH_ALERT) {
      await safeHealthAlert("A&F fast stock check recovered", "Back on the fast backend stock check.");
    }
    this.failures.set(key, 0);
  }
}

// ── Page-blocked fallback ────────────────────────────────────────────────────

// Details for hidden colorways (not in the API's products[]): what the CLI saved on the
// watch when you added it, else what an earlier product-page read found.
export function hiddenFromWatches(watches: AnfWatch[], pageCol?: AnfCollection): HiddenColorwayLookup {
  return (productId) => {
    const w = watches.find((x) => x.productId === productId);
    if (w) return { name: w.name, color: w.color ?? "", kicId: w.kicId ?? "", pdpUrl: w.pdpUrl, imageUrl: w.imageUrl ?? "" };
    const c = pageCol?.colorways.find((x) => x.productId === productId);
    return c ? { name: c.name, color: c.color, kicId: c.kicId, pdpUrl: c.pdpUrl, imageUrl: c.imageUrl, gender: c.gender } : undefined;
  };
}

const PAGE_RETRY_BASE_MS = 5 * 60_000;
const PAGE_RETRY_MAX_MS = 30 * 60_000;

// ── Auto-cart ────────────────────────────────────────────────────────────────

export interface CartAccount {
  addToBag(shortSkus: string[], pdpUrl: string, quantity?: number): Promise<AnfCartOutcome[]>;
}

// Adds the newly available SKUs to your bag before the alert goes out. Never throws and
// never takes longer than timeoutMs: the alert always sends, saying exactly what happened.
export async function autoCart(
  account: CartAccount | null,
  unavailableReason: string,
  skus: AnfSku[],
  pdpUrl: string,
  timeoutMs = AUTO_CART_TIMEOUT_MS
): Promise<AnfCartResult> {
  if (!account) return { outcomes: [], error: unavailableReason };
  let timer: NodeJS.Timeout | undefined;
  try {
    const outcomes = await Promise.race([
      account.addToBag(skus.map((s) => s.shortSku), pdpUrl, 1),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`A&F didn't answer within ${Math.round(timeoutMs / 1000)}s — check your bag`)), timeoutMs);
      }),
    ]);
    return { outcomes };
  } catch (err) {
    return { outcomes: [], error: (err as Error).message };
  } finally {
    clearTimeout(timer);
  }
}

// Auto-cart account. Signs in ONCE at startup, then leaves the account alone — no
// periodic "still signed in?" checks — until a watched item restocks. At the restock,
// addToBag() checks the session (one quick call), signs in again only if A&F dropped it,
// and adds. A failed startup sign-in isn't retried on a timer; the restock tries again.
// Wrong credentials stop sign-in for good (AnfAccount remembers the rejection, so the
// account can't get locked). Any failure only adds a "Couldn't add" line to the restock
// alert, which always goes out.
async function startAccount(config: AnfConfig): Promise<{ account: AnfAccount | null; reason: () => string }> {
  const wanted = config.watches.filter((w) => w.autoCart);
  if (wanted.length === 0) {
    console.log("[anf][account] auto-cart off — no watch has it on (cli.py → A&F watches → Auto-cart for a watch)");
    return { account: null, reason: () => "auto-cart is off for this watch" };
  }

  const creds = readAccountCredentials();
  const rawSession = readAccountSession();
  let saved: AnfSavedSession | undefined;
  if (rawSession) {
    try {
      saved = decodeSession(rawSession);
    } catch (err) {
      console.error(`[anf][account] ${(err as Error).message} — ignoring it`);
      await safeHealthAlert("A&F auto-cart: saved session unreadable", `${(err as Error).message}. ${RESYNC_HINT[0].toUpperCase()}${RESYNC_HINT.slice(1)}.`);
    }
  }
  if (!creds && !saved) {
    const reason = "no A&F session or sign-in on the server";
    console.error(`[anf][account] auto-cart OFF — ${reason}`);
    await safeHealthAlert("A&F auto-cart is OFF", `${reason}. Fix: cli.py → A&F watches → A&F account → Sign in on this Mac → send to Fly.`);
    return { account: null, reason: () => reason };
  }

  const account = new AnfAccount(creds, saved);
  const source = saved ? `the session from your Mac (saved ${new Date(saved.savedAt).toISOString().slice(0, 16).replace("T", " ")} UTC)` : "email + password";
  // In the background: monitoring starts right away, and a restock that lands mid-check
  // simply joins the same attempt (AnfAccount shares one in-flight sign-in).
  void account
    .ensureSignedIn()
    .then((hadToSignIn) =>
      console.log(
        `[anf][account] auto-cart on for ${wanted.length} watch(es) — signed in (account ${account.userId}) using ${hadToSignIn ? "email + password" : source}; no more account calls until an item restocks`
      )
    )
    .catch(async (err) => {
      const msg = (err as Error).message;
      if (err instanceof AnfLoginRejectedError) {
        console.error(`[anf][account] auto-cart OFF — ${msg}`);
        await safeHealthAlert("A&F auto-cart is OFF", `${msg}\nFix it in cli.py → A&F watches → A&F account → Set email + password. (Not retrying, so the account can't get locked.)`);
        return;
      }
      console.error(`[anf][account] startup check failed: ${msg} — will try again when an item restocks`);
      await safeHealthAlert("A&F auto-cart isn't signed in", `Restock alerts still work. It tries again when an item restocks; if that fails too, the alert says so and you add it yourself.\n${msg}`);
    });
  return {
    account,
    reason: () => account.rejectedReason ?? "not signed in to your A&F account",
  };
}

// ── Discord ──────────────────────────────────────────────────────────────────

// Startup check of every Discord webhook in use (read-only GET — posts nothing), so a
// deleted or mistyped webhook is caught now, not when a restock alert fails to go out.
async function verifyDiscordWebhooks(labels: string[]): Promise<void> {
  for (const label of labels) {
    const hook = discordWebhookFor(label);
    if (!hook) {
      console.error(`[anf][discord] DISCORD_WEBHOOK_${label} is not set on the server`);
      await safeHealthAlert("Discord webhook missing", `DISCORD_WEBHOOK_${label} isn't set on the server, so Discord alerts for it are off. Add it in cli.py. Your phone alerts are unaffected.`);
      continue;
    }
    const r = await checkDiscordWebhook(hook);
    if (r.ok) console.log(`[anf][discord] ${label} webhook OK ("${r.name}")`);
    else if (r.gone) {
      console.error(`[anf][discord] ${label} webhook is gone or invalid (${r.reason})`);
      await safeHealthAlert("Discord webhook not working", `DISCORD_WEBHOOK_${label}: Discord says it's gone or invalid (${r.reason}) — re-add it in cli.py. Your phone alerts are unaffected.`);
    } else console.warn(`[anf][discord] couldn't check ${label} webhook right now (${r.reason}) — will find out on the next send`);
  }
}

// ── Snapshot reports ─────────────────────────────────────────────────────────

// Twice-daily auto-cart session check (one read-only "am I signed in?" call — never a
// sign-in). A signed-out session is otherwise only discovered at a restock, too late to
// fix, so it also sends a health push telling you to re-sync from the Mac.
export async function accountStatusLine(
  account: Pick<AnfAccount, "isSignedIn" | "savedSessionAt" | "rejectedReason"> | null,
  alert: (title: string, body: string) => Promise<void> = safeHealthAlert
): Promise<string | undefined> {
  if (!account) return undefined; // auto-cart off — no line
  if (account.rejectedReason) return `🔴 Off — ${account.rejectedReason}`;
  const saved = account.savedSessionAt ? ` (session from your Mac, saved ${ago(Date.now() - account.savedSessionAt)} ago)` : "";
  try {
    if (await account.isSignedIn()) return `🟢 Signed in${saved} — restocks go straight to your bag`;
    console.error(`[anf][account] snapshot check: A&F says the session is signed out`);
    await alert("A&F auto-cart is signed out", `Restock alerts still work, but items won't be added to your bag. Fix: ${RESYNC_HINT}.`);
    return `🔴 Signed out${saved} — ${RESYNC_HINT}`;
  } catch (err) {
    console.error(`[anf][account] snapshot check failed: ${(err as Error).message.split("\n")[0]}`);
    return `🟡 Couldn't check right now (${(err as Error).message.split("\n")[0].slice(0, 120)}) — will check again next snapshot`;
  }
}

function stockLinesFor(
  w: AnfWatch,
  col: AnfCollection | undefined,
  stores: AnfStoreStock[] | undefined
): WatchStockLine {
  if (!col) return { name: w.name, lines: ["no successful check yet"] };
  const only = w.stores?.storeNumbers ?? [];
  const watched = stores ? (only.length ? stores.filter((st) => only.includes(st.storeNumber)) : stores) : undefined;
  const lines = col.skus
    .filter((s) => watchCovers(s, w))
    .map((s) => {
      const online = s.available ? (s.orderNote ?? `${s.inventory} online`) : "online sold out";
      if (!w.stores) return `${s.label.replace(" X ", " ")} — ${online}`;
      const units = watched ? watched.reduce((a, st) => a + (st.stock.find((x) => x.shortSku === s.shortSku)?.quantity ?? 0), 0) : null;
      return `${s.label.replace(" X ", " ")} — ${online} · stores ${units ?? "?"}`;
    });
  return { name: w.name, lines };
}

function startSnapshotReports(
  settings: () => AnfConfig,
  watchList: () => AnfWatch[],
  latest: Map<string, AnfCollection>,
  latestStores: Map<string, { at: number; stores: AnfStoreStock[] }>,
  onlineRangeOf: () => [number, number],
  storeRangeOf: () => [number, number] | null,
  account: AnfAccount | null
): void {
  const sent = new Set<string>();
  let pending: { key: string; since: number; account?: string } | null = null;
  const first = settings().report;
  if (first) console.log(`[anf][report] snapshots at ${first.times.join(", ")} ${first.timezone} → Discord ${first.discord.join(", ")}`);

  const tick = async () => {
    const config = settings();
    const cfg = config.report;
    if (!cfg) {
      pending = null;
      return;
    }
    const onlineRange = onlineRangeOf();
    const storeRange = storeRangeOf();
    const now = new Date();
    const due = dueSlot(now, cfg, sent);
    if (due && (!pending || pending.key !== due)) pending = { key: due, since: Date.now() };
    if (!pending) return;
    if (Date.now() - pending.since > 30 * 60_000) {
      console.error(`[anf][report] gave up on the ${pending.key} snapshot after 30 min of Discord failures`);
      sent.add(pending.key);
      pending = null;
      return;
    }
    // Once per snapshot (not per Discord retry): is the auto-cart session still signed in?
    if (pending.account === undefined) pending.account = await accountStatusLine(account ?? (config.watches.some((w) => w.autoCart) ? sharedAccount().account : null));
    const embed = buildSnapshotEmbed(
      stats.snapshot(),
      watchList().map((w) => stockLinesFor(w, latest.get(w.pdpUrl), latestStores.get(watchKey(w))?.stores)),
      { online: `${onlineRange[0]}–${onlineRange[1]}s`, store: storeRange ? `${storeRange[0]}–${storeRange[1]}s` : null },
      Date.now(),
      pending.account
    );
    const payload = {
      username: config.discordUsername || "Abercrombie & Fitch",
      ...(config.discordAvatarUrl ? { avatar_url: config.discordAvatarUrl } : {}),
      allowed_mentions: { parse: [] },
      ...embed,
      components: alertButtons("report"),
    };
    let delivered = 0;
    let gone = 0;
    for (const label of cfg.discord) {
      const hook = discordWebhookFor(label);
      if (!hook) {
        console.error(`[anf][report] DISCORD_WEBHOOK_${label} is not set — snapshot not sent there`);
        continue;
      }
      try {
        await postDiscord(hook, payload);
        delivered++;
      } catch (err) {
        if (err instanceof DiscordWebhookGoneError) {
          gone++; // permanent — retrying every minute can't fix it (the startup check alerts you)
          console.error(`[anf][report] Discord ${label}: ${err.message}`);
        } else {
          console.error(`[anf][report] Discord ${label} failed: ${(err as Error).message} — retrying next minute`);
        }
      }
    }
    if (delivered === 0 && gone > 0 && gone === cfg.discord.filter((l) => discordWebhookFor(l)).length) {
      sent.add(pending.key); // every webhook is gone: give up on this snapshot instead of retrying for 30 min
      pending = null;
      return;
    }
    if (delivered > 0) {
      console.log(`[anf][report] snapshot ${pending.key} sent to ${delivered} webhook(s)`);
      sent.add(pending.key);
      pending = null;
      stats.reset(); // the next snapshot covers the time since this one
    }
  };
  setInterval(() => void tick().catch((err) => console.error("[anf][report] crashed:", err)), 60_000);
}

// What A&F actually returned, on every check's log line: the raw fields for each watched
// size, plus the whole collection's size count and total units. Other colorways sell all
// day, so that total moving between checks is visible proof the data is live.
export function replyProof(watched: AnfSku[], collection: AnfCollection): string {
  const raw = watched.map((s) => `${s.shortSku} inventory=${s.inventory} "${s.inventoryStatus}"`).join(", ");
  const units = collection.skus.reduce((a, s) => a + Math.max(0, s.inventory), 0);
  return `A&F says ${raw} · collection: ${collection.skus.length} sizes, ${units.toLocaleString("en-US")} units`;
}

// The sizes saved on a watch (shortSkus + "L Regular"-style labels from the CLI), as SKUs
// with unknown stock — enough to ask stores about them and to label an alert.
export function skusFromWatch(w: AnfWatch): AnfSku[] {
  return (w.shortSkus ?? []).map((shortSku, i) => {
    const label = w.sizeLabels?.[i] ?? "";
    const [size, ...rest] = label.split(" ");
    return {
      shortSku, productId: w.productId, size: size || "", length: rest.length ? rest.join(" ") : null,
      label: label.replace(" ", " X "), inventory: 0, inventoryStatus: "", available: false, orderNote: null,
      price: "", originalPrice: null, memberPrice: null, memberLabel: null,
    };
  });
}

export function colorwayFromWatch(w: AnfWatch): AnfColorway {
  return {
    productId: w.productId, name: w.name, color: w.color ?? "", kicId: w.kicId ?? "", storeItemNumber: null, webItemNumber: null,
    pdpUrl: w.pdpUrl, imageUrl: w.imageUrl ?? "", gender: null, hidden: true, collectionId: w.collectionId,
  };
}

// ── Self-healing + outside watchdog ──────────────────────────────────────────

// A check loop that stops completing ticks (something awaited forever) would mean silent
// misses. Every request has a timeout, so a tick never legitimately takes more than a
// couple of minutes; if a loop goes quiet for WATCHDOG_STALL_MS (+ its longest wait),
// tell you and exit — Fly's restart policy brings the monitor straight back.
const WATCHDOG_STALL_MS = 8 * 60_000;

export function stalledLoops(lastTickDone: Map<string, number>, maxWaitSec: Record<string, number>, startedAt: number, now = Date.now()): string[] {
  return Object.entries(maxWaitSec)
    .filter(([label]) => lastTickDone.has(label) || now - startedAt > WATCHDOG_STALL_MS * 2)
    .filter(([label, waitSec]) => now - (lastTickDone.get(label) ?? startedAt) > WATCHDOG_STALL_MS + waitSec * 1000)
    .map(([label]) => label);
}

function startWatchdog(lastTickDone: Map<string, number>, maxWaitSec: () => Record<string, number>): void {
  const startedAt = Date.now();
  const timer = setInterval(async () => {
    const stuck = stalledLoops(lastTickDone, maxWaitSec(), startedAt).filter((l) => l === "online" || lastTickDone.has(l));
    if (!stuck.length) return;
    clearInterval(timer);
    console.error(`[anf][watchdog] ${stuck.join(" + ")} checks stopped completing — restarting the monitor`);
    await Promise.race([
      safeHealthAlert("A&F monitor restarted itself", `The ${stuck.join(" + ")} checks stopped completing, so the monitor restarted to recover. No action needed unless this repeats.`),
      sleep(10_000),
    ]);
    process.exit(1);
  }, 60_000);
  timer.unref();
}

// Outside dead-man's switch (optional): set HEALTHCHECK_URL (e.g. a free healthchecks.io
// check) and every successful online check pings it, at most every 5 min. If the pings
// stop — the server is down, hung, or every check is failing — the service alerts you.
// It's the one alarm that still works when this whole process is dead.
let lastHeartbeat = 0;
async function heartbeat(): Promise<void> {
  const url = process.env.HEALTHCHECK_URL?.trim();
  if (!url || Date.now() - lastHeartbeat < 5 * 60_000) return;
  lastHeartbeat = Date.now();
  try {
    await fetch(url, { signal: AbortSignal.timeout(10_000) });
  } catch (err) {
    console.warn(`[anf][heartbeat] ping failed: ${(err as Error).message}`);
  }
}

// ── Runner ───────────────────────────────────────────────────────────────────

export async function runAnf(initial: AnfConfig): Promise<void> {
  // The settings right now: every check reads them, so a change from Discord / cli.py applies
  // on the next check (liveconfig.ts) — no restart.
  const cfg = (): AnfConfig => (hasLiveConfig() ? liveAnf() : initial);
  // Items the keyword search found earlier (kept on the volume, never in config.json).
  const discovered = loadState<DiscoveredMap>(DISCOVERED_STATE_NAME);
  // A&F sometimes moves a product to another product group: where it went (see relocate).
  const moved = loadState<Record<string, string>>(MOVED_STATE_NAME);
  const storeLocation = readStoreLocation();

  // What's being watched, built from the current settings (+ found items + moved groups).
  let watches: AnfWatch[] = [];
  let byUrl = new Map<string, AnfWatch[]>();
  let storeWatches: AnfWatch[] = [];
  let builtFor = -1;
  let warnedNoLocation = false;
  const verified = new Set<string>();
  const buildWatches = (c: AnfConfig): AnfWatch[] => {
    const list = c.watches.map((w) => ({ ...w }));
    // A found item follows its parent watch's CURRENT settings (stores, auto-cart, phone).
    for (const parent of c.watches.filter((w) => w.keywords)) {
      for (const saved of discovered[parent.productId]?.watches ?? []) {
        if (list.some((x) => x.productId === saved.productId)) continue;
        const { stores: _old, stockChanges: _sc, phone: _ph, ...rest } = saved;
        list.push({
          ...rest,
          ...(parent.stores ? { stores: parent.stores } : {}),
          ...(parent.stockChanges === false ? { stockChanges: false } : {}),
          ...(parent.phone === false ? { phone: false } : {}),
          autoCart: parent.keywords!.autoCart ?? false,
        });
      }
    }
    for (const w of list) if (moved[w.productId]) w.collectionId = moved[w.productId];
    return list;
  };
  const refresh = (): void => {
    if (builtFor === liveVersion()) return;
    const first = builtFor === -1;
    const before = new Set(watches.map(watchKey));
    const c = cfg();
    watches = buildWatches(c);
    byUrl = new Map();
    for (const w of watches) byUrl.set(w.pdpUrl, [...(byUrl.get(w.pdpUrl) ?? []), w]);
    storeWatches = storeLocation ? watches.filter((w) => w.stores) : [];
    builtFor = liveVersion();
    if (!storeLocation && watches.some((w) => w.stores) && !warnedNoLocation) {
      warnedNoLocation = true;
      console.error("[anf][ERROR] in-store watches configured but ANF_STORE_LOCATION is not set — in-store checks disabled");
      void safeHealthAlert("A&F in-store checks are OFF", "Some watches have in-store stores, but ANF_STORE_LOCATION isn't set on the server. Re-run the store setup in cli.py and sync to Fly.");
    }
    const labels = [...new Set([...watches.flatMap((w) => w.discord ?? []), ...(c.report?.discord ?? []), ...(c.deals ?? []).flatMap((h) => h.discord ?? []), ...(c.accountAlerts?.discord ?? [])])].filter((l) => !verified.has(l));
    for (const l of labels) verified.add(l);
    if (labels.length) void verifyDiscordWebhooks(labels);
    journal({ t: Date.now(), k: first ? "start" : "watch", watching: Object.fromEntries(watches.flatMap((w) => (w.shortSkus ?? []).map((sku, i) => [sku, `${w.name} ${w.sizeLabels?.[i] ?? ""}`.trim()]))) });
    if (first) {
      const o = onlineRange();
      const st = storeRange();
      console.log(
        `[anf] Starting — ${watches.length} watch(es): online every ${o[0]}–${o[1]}s` +
          (storeWatches.length ? `, in-store every ${st[0]}–${st[1]}s near ${storeLocation!.label}` : "") +
          (c.cacheBust ? ", cache-bust on" : "")
      );
      for (const w of watches) console.log(`[anf]   • ${describeWatch(w)}`);
    } else {
      const added = watches.filter((w) => !before.has(watchKey(w)));
      const gone = before.size - (watches.length - added.length);
      console.log(`[anf] settings changed — now ${watches.length} watch(es)${added.length ? `, added: ${added.map((w) => w.name).join(", ")}` : ""}${gone > 0 ? `, ${gone} removed/changed` : ""}${storeWatches.length ? ` · ${storeWatches.length} with in-store` : ""}`);
    }
  };
  const onlineRange = (): [number, number] => paceRange(cfg().intervalRangeSeconds, cfg().intervalSeconds);
  const storeRange = (): [number, number] => paceRange(cfg().storeIntervalRangeSeconds, cfg().storeIntervalSeconds ?? DEFAULT_STORE_INTERVAL_S);

  const client = new AnfClient(); // one browser-like session shared by both loops
  const state = loadState<AnfStateMap>(STATE_NAME);
  const storeState = loadState<Record<string, StoreQtyMap>>(STORE_STATE_NAME);
  const onlineHealth = new Health("online");
  const storeHealth = new Health("in-store");
  // watch key → when A&F stopped listing it. Kept on the volume: a restart must not re-send
  // the "taken off the site" push, and "since" stays the real time.
  const unlistedSince = new Map<string, number>(Object.entries(loadState<Record<string, number>>(UNLISTED_STATE_NAME)));
  const saveUnlisted = () => saveState(UNLISTED_STATE_NAME, Object.fromEntries(unlistedSince));
  // Last-seen units of every size of each watched product (kept on the volume, so a restart
  // never pings old changes and never misses one made while it was down).
  const levels = loadState<Record<string, Record<string, number>>>(LEVELS_STATE_NAME);
  let levelsDirty = false;
  // Lowest price of each watched product at the last check (price-drop / target alerts).
  const prices = loadState<Record<string, number>>(PRICES_STATE_NAME);
  let pricesDirty = false;

  // Product-page metadata (names, photos, hidden colorways) per URL, refreshed every 30 min.
  const pageMeta = new Map<string, { col: AnfCollection; at: number }>();
  // While a product page is bot-challenged, stop re-requesting it every check (5→30 min).
  const pageRetry = new Map<string, { at: number; fails: number }>();
  const apiHealth = new ApiHealth();
  // Latest page data per URL — the store loop needs each watch's SKUs, name and photo.
  const latest = new Map<string, AnfCollection>();
  // Latest store results per watch — attached to online alerts while fresh.
  const latestStores = new Map<string, { at: number; stores: AnfStoreStock[] }>();

  refresh();
  const acct = await startAccount(cfg());
  registerAccount(acct.account);
  // Auto-cart turned on later (from Discord) works too: the shared account is made on demand.
  const cartAccount = (): { account: CartAccount | null; reason: string } => {
    const a = acct.account ?? sharedAccount().account;
    return { account: a, reason: a ? "" : acct.reason() === "auto-cart is off for this watch" ? sharedAccount().whyNot : acct.reason() };
  };
  // Coupons + bag: always running; it idles while it's off in the settings.
  void runAccountWatch(cfg).catch((err) => console.error("[anf][ERROR] account watch crashed:", err));

  const collectionIdFor = (url: string, watches: AnfWatch[]) =>
    watches.find((w) => w.collectionId)?.collectionId ?? pageMeta.get(url)?.col.collectionId;

  // A&F sometimes moves a product into a different product group (same product id and SKUs,
  // new collection id) — the old group then answers "no such collection" or simply no longer
  // has it. Find the product again through A&F's search and follow it, instead of going blind.
  // Seen live 2026-12-11: Home Alone (64219319) moved 728608 → 718691.
  const lastRelocate = new Map<string, number>(); // productId → last lookup
  const relocate = async (watches: AnfWatch[], url: string): Promise<string | null> => {
    const w = watches[0];
    if (Date.now() - (lastRelocate.get(w.productId) ?? 0) < RELOCATE_EVERY_MS) return null;
    lastRelocate.set(w.productId, Date.now());
    const current = collectionIdFor(url, watches);
    const terms = [...new Set([w.keywords?.search, w.name].filter((t): t is string => !!t && t.trim().length >= 3))];
    for (const term of terms) {
      let found: SearchListing | undefined;
      try {
        found = (await searchListings(client, term)).find((l) => l.productId === w.productId);
      } catch (err) {
        console.warn(`[anf][online] couldn't look ${w.name} up in A&F's search (${(err as Error).message.split("\n")[0]})`);
        return null;
      }
      if (!found) continue;
      if (found.collectionId === current) return null; // still where we look: nothing to follow
      for (const x of watches) if (x.productId === w.productId) x.collectionId = found.collectionId;
      moved[w.productId] = found.collectionId;
      saveState(MOVED_STATE_NAME, moved);
      pageMeta.delete(url);
      console.log(`[anf][online] A&F moved ${w.name} to another product group (${current} → ${found.collectionId}) — following it`);
      await safeHealthAlert(`A&F moved ${w.name}`, `A&F put it in a different product group on its site (${current} → ${found.collectionId}). The monitor found it and is checking it there now. Nothing to do.`);
      return found.collectionId;
    }
    console.warn(`[anf][online] ${w.name} isn't in A&F's search under "${terms.join('" or "')}" — can't tell where it moved; trying again in ${RELOCATE_EVERY_MS / 60_000} min`);
    return null;
  };

  const onlineTick = async () => {
    refresh();
    const tickStart = Date.now();
    const ts = new Date(tickStart).toISOString();

    // One combined request for every watch (≤ BATCH_MAX collections each), so a check costs
    // one request however many watches there are. Anything that doesn't come back clean
    // drops to that watch's own request below — the combined path can only add, never lose.
    const batched = new Map<string, { col?: AnfCollection; err?: unknown; ms: number }>();
    const batchable = [...byUrl].filter(([url, ws]) => !onlineHealth.paused(url) && collectionIdFor(url, ws));
    for (let i = 0; i < batchable.length; i += BATCH_MAX) {
      const chunk = batchable.slice(i, i + BATCH_MAX);
      const t0 = Date.now();
      try {
        const res = await fetchCollectionsBatch(
          client,
          chunk.map(([url, ws]) => ({ key: url, collectionId: collectionIdFor(url, ws)!, productId: ws[0].productId, hidden: hiddenFromWatches(ws, pageMeta.get(url)?.col) })),
          chunk[0][0]
        );
        for (const [key, r] of res) batched.set(key, { ...r, ms: Date.now() - t0 });
      } catch (err) {
        if (err instanceof AnfBlockedError) {
          for (const [url] of chunk) batched.set(url, { err, ms: Date.now() - t0 }); // a block: each watch backs off
        } else {
          console.warn(`[anf][online] combined check failed (${(err as Error).message.split("\n")[0]}) — checking each watch on its own`);
        }
      }
    }

    let individual = 0;
    for (const [url, watches] of byUrl) {
      if (onlineHealth.paused(url)) continue;

      let collection: AnfCollection;
      let cacheNote = "";
      let via = "api";
      let checkMs: number | null = null; // set when the combined request answered for this watch
      const checkStart = Date.now();
      try {
        const meta = pageMeta.get(url); // set only if the product page was ever read
        const collectionId = collectionIdFor(url, watches);
        const b = batched.get(url);
        if (b?.err instanceof AnfBlockedError) throw b.err;
        if (b?.col) {
          collection = b.col;
          cacheNote = ` (api ${b.ms}ms${batchable.length > 1 ? `, 1 request for ${batchable.length} watches` : ""})`;
          via = batchable.length > 1 ? "batch" : "api";
          checkMs = b.ms;
          await apiHealth.ok(url);
        } else {
          if (b?.err) console.warn(`[anf][online] combined reply unusable for ${watches[0].name} (${(b.err as Error).message}) — checking it on its own`);
          if (individual++ > 0) await sleep(jitter(3000)); // own requests stay spaced out

          // The product page: only needed to learn a collection id the watch doesn't have
          // saved, or as the fallback if the API reply is unusable. Challenged → wait before
          // trying it again (5 → 10 → 20 → 30 min) instead of hitting it every check.
          const readPage = async (why: string): Promise<AnfCollection> => {
            const retry = pageRetry.get(url);
            if (retry && Date.now() < retry.at) throw new AnfBlockedError("product page still challenged (waiting before retrying it)", 403);
            try {
              const page = await client.getPage(cfg().cacheBust ? withGridPosition(url) : url);
              const col = parsePdp(page.html);
              pageMeta.set(url, { col, at: Date.now() });
              if (retry) console.log(`[anf][online] product page readable again: ${url}`);
              pageRetry.delete(url);
              cacheNote = ` (page${why ? ` — ${why}` : ""}, ${page.ageSec !== null ? `age ${page.ageSec}s, ` : ""}${page.xCache ?? "?"})`;
              via = "page";
              return col;
            } catch (pageErr) {
              if (pageErr instanceof AnfBlockedError) {
                const fails = (retry?.fails ?? 0) + 1;
                pageRetry.set(url, { at: Date.now() + Math.min(PAGE_RETRY_MAX_MS, PAGE_RETRY_BASE_MS * 2 ** (fails - 1)), fails });
                console.warn(`[anf][online] product page challenged (${fails}x): ${url}`);
              }
              throw pageErr;
            }
          };

          if (!collectionId) {
            // Old watch without a saved collection id: one page read teaches it, then the API takes over.
            collection = await readPage("learning the collection id");
          } else {
            try {
              // Stock, sizes, prices, names and photos — all from A&F's backend API (~7 KB,
              // live, never CDN-cached). Hidden colorways' details come from the watch.
              const hidden = hiddenFromWatches(watches, meta?.col);
              const readApi = (cid = collectionId) => fetchCollection(client, cid, watches[0].productId, url, hidden);
              const t0 = Date.now();
              // A one-off error gets one quick retry before it counts. A block is never retried.
              collection = await readApi().catch(async (apiErr) => {
                if (apiErr instanceof AnfBlockedError) throw apiErr;
                if (apiErr instanceof AnfCollectionGoneError) {
                  const newId = await relocate(watches, url); // A&F moved it: follow it
                  if (newId) return readApi(newId);
                }
                console.warn(`[anf][online] stock API hiccup (${(apiErr as Error).message}) — retrying once`);
                await sleep(jitter(3000));
                return readApi();
              });
              cacheNote = ` (api ${Date.now() - t0}ms)`;
              await apiHealth.ok(url);
            } catch (apiErr) {
              if (apiErr instanceof AnfBlockedError) throw apiErr; // a block is handled by the normal backoff below
              await apiHealth.note(url, apiErr);
              try {
                collection = await readPage("API reply unusable");
              } catch (pageErr) {
                // Page blocked too: report the API's error (not a block → retried soon).
                throw pageErr instanceof AnfBlockedError ? apiErr : pageErr;
              }
            }
          }
        }
      } catch (err) {
        journal({
          t: Date.now(), k: "online", tick: tickStart, ok: false, err: (err as Error).message.split("\n")[0].slice(0, 300),
          blocked: err instanceof AnfBlockedError, skus: watches.flatMap((w) => w.shortSkus ?? []),
        });
        await onlineHealth.failed(url, err, client, watches.map((w) => w.name).join(" + "));
        continue;
      }
      await onlineHealth.ok(url);
      void heartbeat();
      stats.onlineSource(cacheNote.startsWith(" (api"));
      latest.set(url, collection);
      latestWatchData.set(url, { col: collection, at: Date.now() });
      lastCheck.online = Date.now();
      {
        const s: Record<string, [number, string]> = {};
        for (const sku of collection.skus) if (watches.some((w) => watchCovers(sku, w))) s[sku.shortSku] = [sku.inventory, sku.inventoryStatus];
        // Watched sizes A&F didn't list at all this check (item taken off the site).
        const unlisted = watches.flatMap((w) => (w.shortSkus ?? []).filter((sku) => !(sku in s)));
        journal({ t: Date.now(), k: "online", tick: tickStart, ok: true, ms: checkMs ?? Date.now() - checkStart, via, s, ...(unlisted.length ? { unlisted } : {}) });
      }

      const restockSkus = new Set<string>(); // sizes the loud restock alert covers this check
      for (const watch of watches) {
        const ev = evaluateWatch(collection, watch, state);
        const key = watchKey(watch);
        for (const s of ev.newlyAvailable) restockSkus.add(s.shortSku);

        if (ev.matching.length === 0) {
          // Not in its product group's reply. First: did A&F just move it to another group?
          // (looked up in A&F's search, at most every 10 min) → follow it from the next round.
          if (await relocate(watches, url)) {
            console.log(`[anf][${ts}] online ${watch.name} — found in another product group; checking it there from the next round`);
            continue;
          }
          // Otherwise A&F took it off the site. That isn't an outage: keep checking at full
          // pace — re-listing is exactly the moment to catch — and say so once.
          const since = unlistedSince.get(key) ?? Date.now();
          if (!unlistedSince.has(key)) {
            unlistedSince.set(key, since);
            saveUnlisted();
            console.warn(`[anf][${ts}] ${watch.name} — A&F took it off the site (not in its product group anymore); still checking every round`);
            await safeHealthAlert(
              `A&F took ${watch.name} off the site`,
              `It's no longer listed (not in its product group, not in search). The monitor keeps checking every ${onlineRange()[0]}–${onlineRange()[1]}s and alerts the moment it's back${watch.stores ? "; in-store checks continue" : ""}. Nothing to do.`
            );
          } else {
            console.log(`[anf][${ts}] online ${watch.name} — not listed on A&F (since ${new Date(since).toISOString().slice(0, 16).replace("T", " ")} UTC) · still watching${cacheNote}`);
          }
          continue;
        }
        if (unlistedSince.has(key)) {
          unlistedSince.delete(key);
          saveUnlisted();
          console.log(`[anf][${ts}] ${watch.name} — back on A&F's site`);
          await safeHealthAlert(`${watch.name} is back on A&F`, `It's listed again. ${ev.newlyAvailable.length ? "It's in stock — see the restock alert." : "Still sold out — the monitor alerts the moment a size comes in stock."}`);
        }

        let alerted = true;
        if (ev.newlyAvailable.length > 0 && ev.colorway) {
          const fresh = latestStores.get(key);
          const stores = watch.stores && fresh && Date.now() - fresh.at < STORE_DATA_FRESH_MS ? fresh.stores : undefined;
          // Into your bag first, so it's already there when you tap the alert.
          let cart: AnfCartResult | undefined;
          if (watch.autoCart) {
            const t0 = Date.now();
            const ca = cartAccount();
            cart = await autoCart(ca.account, ca.reason, ev.newlyAvailable, watch.pdpUrl);
            const what = cart.error ?? cart.outcomes.map((o) => `${o.shortSku} ${o.status}${o.status === "failed" ? ` (${o.reason})` : ""}`).join(", ");
            console.log(`[anf][cart] ${watch.name} — ${what} (${Date.now() - t0}ms)`);
          }
          try {
            await sendAnfRestockAlert(
              ev.colorway, ev.newlyAvailable, ev.firstSighting ? "IN STOCK" : "RESTOCK", "", stores, discordFor(cfg(), watch, collection), cart, watch.phone !== false
            );
            journal({
              t: Date.now(), k: "alert", kind: ev.firstSighting ? "IN STOCK" : "RESTOCK", name: watch.name,
              sizes: ev.newlyAvailable.map((s) => `${s.label} (${s.shortSku}) ×${s.inventory}`),
              ...(cart ? { cart: cart.error ?? cart.outcomes.map((o) => `${o.shortSku} ${o.status}`).join(", ") } : {}),
            });
          } catch (err) {
            alerted = false;
            console.error(`[anf][ERROR] restock alert failed for ${watch.name}:`, err);
          }
        }

        // Every watched size just sold out → the restock posts say so (with how long it lasted).
        if (ev.matching.some((s) => state[s.shortSku]?.available) && !ev.matching.some((s) => s.available)) markPosts(watch.productId, { type: "soldout" });

        for (const sku of ev.matching) {
          // If the alert didn't go out, leave newly-available SKUs marked unavailable so
          // the next poll retries the alert instead of silently swallowing the restock.
          if (!alerted && ev.newlyAvailable.includes(sku)) continue;
          state[sku.shortSku] = { available: sku.available, inventory: sku.inventory };
        }

        const summary = ev.matching.map((s) => `${s.label}: ${s.available ? (s.orderNote ?? s.inventory) : "sold out"}`).join(" · ");
        console.log(`[anf][${ts}] online ${watch.name} — ${summary}${cacheNote} · ${replyProof(ev.matching, collection)}`);
      }

      // Stock-change pings: every size of each watched product, not only the watched ones.
      for (const pid of new Set(watches.map((w) => w.productId))) {
        const own = collection.skus.filter((s) => s.productId === pid);
        if (own.length === 0) continue; // not listed right now: keep the last levels
        const owner = watches.find((w) => w.productId === pid)!;
        const now = Object.fromEntries(own.map((s) => [s.shortSku, s.inventory]));
        const before = levels[pid];
        const changes = stockChanges(before, own).filter((c) => !restockSkus.has(c.sku.shortSku));
        if (changes.length && watches.some((w) => w.productId === pid && w.stockChanges !== false) && !productMuted(pid)) {
          const colorway = collection.colorways.find((c) => c.productId === pid) ?? colorwayFromWatch(owner);
          try {
            await sendAnfStockChangeAlert(colorway, changes, own, discordFor(cfg(), owner, collection), owner.phone !== false);
            journal({ t: Date.now(), k: "alert", kind: "STOCK CHANGE", name: owner.name, sizes: changes.map(describeStockChange) });
          } catch (err) {
            console.error(`[anf][ERROR] stock-change ping failed for ${owner.name} — retrying next check:`, err);
            continue; // keep the old levels so the next check re-sends it
          }
        }
        if (!before || stockChanges(before, own).length || Object.keys(before).length !== own.length) {
          levels[pid] = now;
          levelsDirty = true;
        }
      }

      // Price watch (Discord only): any markdown on a watched item, and your target price.
      for (const pid of new Set(watches.map((w) => w.productId))) {
        const own = collection.skus.filter((s) => s.productId === pid);
        const price = lowestPrice(own);
        if (price === null) continue;
        const owner = watches.find((w) => w.productId === pid)!;
        const target = watches.find((w) => w.productId === pid && w.targetPrice !== undefined)?.targetPrice;
        const prev = prices[pid];
        const ev = watchPriceEvent(prev, price, target);
        if (ev) {
          const d = discordFor(cfg(), owner, collection);
          const colorway = collection.colorways.find((c) => c.productId === pid) ?? colorwayFromWatch(owner);
          const original = Math.max(...own.map((x) => dollars(x.originalPrice ?? x.price) ?? 0)) || null;
          const mine = own.filter((x) => watches.some((w) => w.productId === pid && watchCovers(x, w)));
          const inStock = mine.filter((x) => x.available);
          if (!d?.labels.length) {
            console.warn(`[anf][price] ${owner.name} ${ev.kind} ${prev ?? "?"} → ${price} — no Discord on this watch, not sent`);
          } else if (productMuted(pid)) {
            console.log(`[anf][price] ${owner.name} ${ev.kind} ${prev ?? "?"} → ${price} — muted from Discord, not sent`);
          } else {
            try {
              await sendAnfDealAlert(`your watch`, {
                kind: ev.kind, name: colorway.name, color: colorway.color, pdpUrl: colorway.pdpUrl, collectionId: colorway.collectionId ?? collectionIdFor(url, watches) ?? "",
                kicId: colorway.kicId, imageUrl: colorway.imageUrl, price, original, pct: original ? Math.round((1 - price / original) * 100) : 0,
                how: ev.kind === "TARGET HIT" ? `at or under your ${dollarText(target!)} target` : "markdown on a watched item",
                was: ev.was, lowest: false,
                sizes: inStock.length ? inStock.map((x) => `${x.length ? `${x.size} ${x.length}` : x.size} ×${x.inventory}`) : [`your size${mine.length > 1 ? "s" : ""}: sold out`],
                coupon: couponAdvice(price),
              }, false, d, pid);
              journal({ t: Date.now(), k: "alert", kind: ev.kind, name: owner.name, sizes: [`${dollarText(price)}${ev.was !== null ? ` (was ${dollarText(ev.was)})` : ""}`] });
            } catch (err) {
              console.error(`[anf][ERROR] price alert failed for ${owner.name} — retrying next check:`, (err as Error).message);
              continue; // keep the old price so it's re-sent
            }
          }
        }
        if (prev !== price) {
          prices[pid] = price;
          pricesDirty = true;
        }
      }
    }
    saveState(STATE_NAME, state);
    if (pricesDirty) {
      saveState(PRICES_STATE_NAME, prices);
      pricesDirty = false;
    }
    if (levelsDirty) {
      saveState(LEVELS_STATE_NAME, levels);
      levelsDirty = false;
    }
  };

  // A picked store missing from A&F's reply would otherwise read as "nothing there" forever
  // (closed, delisted, or outside the radius) — tell you instead of going quiet.
  const storeMissing = new Map<string, number>(); // storeNumber → checks in a row missing
  const checkPickedStores = async (watches: AnfWatch[], results: AnfStoreStock[]): Promise<string[]> => {
    const missingNow: string[] = [];
    const present = new Set(results.map((r) => r.storeNumber));
    const picked = new Map<string, string>(); // storeNumber → name
    for (const w of watches) for (const n of w.stores?.storeNumbers ?? []) picked.set(n, w.stores?.storeNames?.[n] ?? `store #${n}`);
    for (const [n, name] of picked) {
      const was = storeMissing.get(n) ?? 0;
      if (present.has(n)) {
        if (was >= FAILURES_BEFORE_HEALTH_ALERT) {
          console.log(`[anf][in-store] ${name} is back in A&F's store list`);
          await safeHealthAlert("A&F store back", `${name} is back in A&F's store list — in-store alerts for it work again.`);
        }
        storeMissing.delete(n);
        continue;
      }
      storeMissing.set(n, was + 1);
      missingNow.push(name);
      console.warn(`[anf][in-store] ${name} is missing from A&F's store list (${was + 1}x)`);
      if (was + 1 === FAILURES_BEFORE_HEALTH_ALERT) {
        await safeHealthAlert(
          "A&F store missing",
          `${name} isn't in A&F's store list anymore (closed, or outside your radius?), so in-store alerts for it can't fire. Check it in cli.py → A&F watches.`
        );
      }
    }
    return missingNow;
  };

  const storeTick = async () => {
    refresh();
    if (!storeWatches.length) return;
    const ts = new Date().toISOString();
    // One store query per location, covering every SKU of every watch at that location.
    const groups = new Map<string, AnfWatch[]>();
    for (const w of storeWatches) {
      const g = `within ${w.stores!.radiusMiles} mi`;
      groups.set(g, [...(groups.get(g) ?? []), w]);
    }

    let first = true;
    for (const [group, watches] of groups) {
      if (storeHealth.paused(group)) continue;

      // Store stock is asked for by size (SKU), so it never depends on the online check: use
      // the online data's details when it has this item, else the sizes saved on the watch
      // (an item A&F took off the site can still turn up in a store).
      const coveredByWatch = new Map<AnfWatch, { colorway: AnfColorway; skus: AnfSku[] }>();
      for (const w of watches) {
        const col = latest.get(w.pdpUrl);
        const fromCol = col?.skus.filter((s) => watchCovers(s, w)) ?? [];
        const skus = fromCol.length ? fromCol : skusFromWatch(w);
        const colorway = col?.colorways.find((c) => c.productId === w.productId) ?? colorwayFromWatch(w);
        if (skus.length) coveredByWatch.set(w, { colorway, skus });
        else console.warn(`[anf][in-store] ${w.name} has no saved sizes and no online data yet — skipping it this round`);
      }
      if (coveredByWatch.size === 0) continue;

      if (!first) await sleep(jitter(3000));
      first = false;

      const allSkus = [...new Set([...coveredByWatch.values()].flatMap((c) => c.skus.map((s) => s.shortSku)))];
      const loc = storeLocation!;
      let results: AnfStoreStock[];
      try {
        results = await searchStoreStock(
          client,
          { latitude: loc.latitude, longitude: loc.longitude, radiusMiles: watches[0].stores!.radiusMiles, shortSkus: allSkus },
          watches[0].pdpUrl
        );
      } catch (err) {
        journal({ t: Date.now(), k: "store", ok: false, err: (err as Error).message.split("\n")[0].slice(0, 300), blocked: err instanceof AnfBlockedError });
        await storeHealth.failed(group, err, client, `in-store (${watches.map((w) => w.name).join(" + ")})`);
        continue;
      }
      await storeHealth.ok(group);
      lastCheck.store = Date.now();
      const missingStores = await checkPickedStores(watches, results);
      let storeUnits = 0;

      for (const [w, { colorway, skus }] of coveredByWatch) {
        const key = watchKey(w);
        latestStores.set(key, { at: Date.now(), stores: results });
        const ev = evaluateStores(results, w, skus, storeState[key]);

        let alerted = true;
        if (ev.newlyInStore.length > 0) {
          try {
            await sendAnfRestockAlert(colorway, ev.newlyInStore, "IN STORE", "", ev.watched, discordFor(cfg(), w, latest.get(w.pdpUrl)), undefined, w.phone !== false);
            journal({ t: Date.now(), k: "alert", kind: "IN STORE", name: w.name, sizes: ev.newlyInStore.map((s) => `${s.label} (${s.shortSku})`) });
          } catch (err) {
            alerted = false;
            console.error(`[anf][ERROR] in-store alert failed for ${w.name}:`, err);
          }
        }
        // On a failed send keep the old snapshot, so the next store check retries the alert.
        if (alerted) storeState[key] = ev.current;

        const units = Object.values(ev.current).reduce((a, b) => a + b, 0);
        storeUnits += units;
        console.log(`[anf][${ts}] in-store ${w.name} — ${units} unit(s) across ${ev.watched.length} watched store(s)`);
      }
      journal({ t: Date.now(), k: "store", ok: true, units: storeUnits, stores: results.length, skus: allSkus, ...(missingStores.length ? { missing: missingStores } : {}) });
    }
    saveState(STORE_STATE_NAME, storeState);
  };

  const lastTickDone = new Map<string, number>();
  // Pacing follows the settings too: a changed check speed applies from the next wait.
  const loop = (tick: () => Promise<void>, range: () => [number, number], label: string, health: Health) => {
    let pacer = new Pacer(range()[0], range()[1]);
    const run = async () => {
      try {
        await tick();
      } catch (err) {
        console.error(`[anf][ERROR] ${label} tick crashed:`, err);
      }
      lastTickDone.set(label, Date.now());
      const r = range();
      if (r[0] !== pacer.minS || r[1] !== pacer.maxS) pacer = new Pacer(r[0], r[1]);
      const factor = health.nextPaceFactor();
      const wait = Math.round(pacer.nextMs() * factor);
      if (factor > 1) console.log(`[anf][${label}] easing back in after a block — next check in ${Math.round(wait / 1000)}s (×${factor.toFixed(1)} pace)`);
      setTimeout(run, wait);
    };
    return run;
  };
  // Longest legitimate wait = the range max × the post-block slowdown.
  startWatchdog(lastTickDone, () => ({ online: onlineRange()[1] * RAMP_START, "in-store": storeRange()[1] * RAMP_START }));

  // ── Keyword search: catch the item if A&F re-lists it as a new product ─────────
  const searchHealth = new Health("keyword search");
  const keywordTick = async () => {
    refresh();
    for (const parent of watches.filter((w) => w.keywords)) {
      const kw = parent.keywords!;
      const key = `search:${parent.productId}`;
      if (searchHealth.paused(key)) continue;
      let results: SearchListing[];
      try {
        results = await searchListings(client, kw.search);
      } catch (err) {
        journal({ t: Date.now(), k: "search", ok: false, term: kw.search, err: (err as Error).message.split("\n")[0].slice(0, 300) });
        await searchHealth.failed(key, err, client, `keyword search "${kw.search}"`);
        continue;
      }
      await searchHealth.ok(key);
      const entry = (discovered[parent.productId] ??= { seen: [], watches: [], initialized: false });
      const matching = results.filter((l) => matchesKeywords(l, kw) && l.productId !== parent.productId);
      const fresh = matching.filter((l) => !entry.seen.includes(l.productId) && !watches.some((w) => w.productId === l.productId));
      const kidsSkipped = kw.includeKids ? 0 : results.filter((l) => l.kids && matchesKeywords({ ...l, kids: false }, kw)).length;
      console.log(
        `[anf][search] "${kw.search}": ${results.length} results · ${matching.length} match${kidsSkipped ? ` (${kidsSkipped} kids' item(s) skipped)` : ""} · ${fresh.length} new`
      );
      journal({ t: Date.now(), k: "search", ok: true, term: kw.search, results: results.length, matches: matching.length, fresh: fresh.length });

      // First run with many existing matches: one summary instead of a burst of pushes.
      const quietFirstRun = !entry.initialized && fresh.length > 3;
      for (const l of fresh) {
        let col: AnfCollection | undefined;
        try {
          const r = await fetchCollectionsBatch(client, [{ key: l.productId, collectionId: l.collectionId, productId: l.productId, hidden: hiddenFromWatches([]) }], l.pdpUrl);
          col = r.get(l.productId)?.col;
          if (!col) throw r.get(l.productId)?.err ?? new Error("no collection data");
        } catch (err) {
          console.warn(`[anf][search] couldn't read ${l.name} (${(err as Error).message.split("\n")[0]}) — will retry next search`);
          continue; // not marked seen → retried
        }
        const { watch, skus } = watchForListing(parent, l, col, kw.autoCart ?? false);
        const cw = col.colorways.find((c) => c.productId === l.productId);
        const shown = skus.length ? skus : col.skus.filter((x) => x.productId === l.productId);
        if (!quietFirstRun && cw && shown.length) {
          let cart: AnfCartResult | undefined;
          const avail = skus.filter((x) => x.available);
          if (watch.autoCart && avail.length) {
            const ca = cartAccount();
            cart = await autoCart(ca.account, ca.reason, avail, watch.pdpUrl);
          }
          try {
            await sendAnfRestockAlert(cw, shown, "NEW LISTING", "", undefined, discordFor(cfg(), watch, col), cart, parent.phone !== false);
          } catch (err) {
            console.error(`[anf][ERROR] new-listing alert failed for ${l.name}:`, err);
            continue; // not marked seen → the next search retries the alert
          }
          journal({ t: Date.now(), k: "alert", kind: "NEW LISTING", name: watch.name, sizes: shown.filter((x) => x.available).map((x) => `${x.label} (${x.shortSku}) ×${x.inventory}`) });
        }
        console.log(`[anf][search] NEW LISTING ${watch.name} (${l.productId}, collection ${l.collectionId}) — now watching ${watch.sizeLabels?.join(", ") || "all sizes"}`);
        entry.seen.push(l.productId);
        entry.watches.push(watch);
        watches.push(watch);
        if (watch.stores && storeLocation) storeWatches.push(watch); // in-store from the next store check
        byUrl.set(watch.pdpUrl, [...(byUrl.get(watch.pdpUrl) ?? []), watch]);
        latest.set(watch.pdpUrl, col);
        for (const x of skus) state[x.shortSku] = { available: x.available, inventory: x.inventory }; // already announced
        journal({ t: Date.now(), k: "watch", watching: Object.fromEntries(skus.map((x) => [x.shortSku, `${watch.name} ${x.length ? `${x.size} ${x.length}` : x.size}`])) });
      }
      if (quietFirstRun) {
        await safeHealthAlert(
          `Keyword search on: ${fresh.length} listings match "${kw.search}"`,
          `Now watching them for ${parent.sizeLabels?.join(", ") || parent.sizes.join("/") || "your sizes"}: ${fresh.map((l) => l.name).slice(0, 10).join(", ")}${fresh.length > 10 ? "…" : ""}. You'll get alerts for restocks and any NEW listing.`
        );
      }
      entry.initialized = true;
      saveState(DISCOVERED_STATE_NAME, discovered);
      saveState(STATE_NAME, state);
    }
  };
  // Every loop always runs and idles while it has nothing to do — so turning something on
  // later (a keyword search, in-store checks, snapshots) works without a restart.
  setTimeout(loop(keywordTick, () => KEYWORD_RANGE, "keyword search", searchHealth), jitter(20_000, 0.5));
  await loop(onlineTick, onlineRange, "online", onlineHealth)();
  // Offset the first store check so the two loops don't fire in lockstep.
  setTimeout(loop(storeTick, storeRange, "in-store", storeHealth), jitter(15_000, 0.5));
  startSnapshotReports(cfg, () => watches, latest, latestStores, onlineRange, () => (storeWatches.length ? storeRange() : null), acct.account);
}
