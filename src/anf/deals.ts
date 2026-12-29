// A&F deal hunter: scans whole categories (e.g. all men's + men's clearance) or a search
// term and alerts on the best prices: new clearance/sale entries, markdowns, possible price
// errors, and new "extra % off in bag" promos, only when your size is actually in stock.
//
// Data: A&F's catalog API (the `category` / `searchResults` queries its own category and
// search pages use; verified live 2026-12-12). One request = 90 products with list price,
// sale/clearance price, app/member price and the in-bag promo text. Each deal is confirmed
// against the live stock API (exact price + your size in stock) before it's announced.
//
// Pacing: a scan is ~20 requests per category spaced 4–8 s apart, every 20–30 min by default.
// Light next to a shopper browsing, and it never touches the restock monitor's own requests.

import { AnfBlockedError, AnfClient } from "./http";
import { AnfParseError } from "./parse";
import { fetchCollectionsBatch, BATCH_MAX } from "./stockapi";
import { Health, Pacer, jitter, sleep } from "./monitor";
import { record as journal } from "./journal";
import { couponAdvice } from "./coupons";
import { loadState, saveState } from "../state";
import { sendAnfDealAlert, sendAnfDealStoreAlert, sendAnfPromoAlert, type AnfDealItem } from "../notifier";
import { readStoreLocation } from "./monitor";
import { searchStoreStock } from "./stores";
import { backEvent, backExpired, enrollBack, pickDue, type BackInfo, type BackWatch } from "./dealwatch";
import { lastCheck, registerDealsState } from "./hub";
import { hasLiveConfig, liveAnf, liveVersion } from "../liveconfig";
import { markPosts } from "../discord/posts";
import { dealHidden, huntPaused, quietNow } from "../discord/prefs";
import type { AnfCollection, AnfConfig, AnfDealHunt, AnfSku } from "./types";

export const CATALOG_BFF =
  "/api/bff/catalog?catalogId=10901&storeId=10051&langId=-1&brand=anf&store=a-us&currency=USD&country=US&urlRoot=/shop/us&storePreview=false&aemContentAuthoring=0";
const ORIGIN = "https://www.abercrombie.com";
const ROWS = 90; // the API's page size (bigger asks still return 90)
const MAX_PAGES = 30; // per category/search — a runaway guard (men's is ~19)
const MAX_CONFIRMS = 400; // deals confirmed against the stock API per scan (8 per request); the rest carry to the next scan
// The first scan baselines everything it finds as "sent", so it must check (and post) every
// deal, not just the first 400 — otherwise the rest would never be posted. Runaway guard only.
const FIRST_SCAN_MAX_CONFIRMS = 3000;
const SIZE_RECHECK_MS = 6 * 60 * 60_000; // a deal missing your size is looked at again after this
const FORGET_AFTER_MS = 30 * 24 * 60 * 60_000; // drop products not seen for a month
const DEFAULT_MIN_PCT = 60;
// Tuned 2026-12-14: low-unit markdowns (×1–×5) sold out within minutes of the ping, so
// steady-state scans (listing pages + a few confirms) run more often, and the fast lane
// also reads each section's NEWEST page (where items just moved to clearance land first).
const DEFAULT_RANGE_MIN: [number, number] = [10, 15];
const DEFAULT_FAST_MIN: [number, number] = [2, 4];
export type DealSort = "pricelow2high" | "newest";
const STATE_NAME = "anf-deals";
// "Back in your size" rechecks: stock-API requests (8 items each) per hunt per round. Caps
// the extra load on A&F; the most overdue watches (sold-out deals you were sent) go first.
const BACK_REQUESTS_PER_ROUND = 6;
const STORE_RECHECK_MS = 12 * 60 * 60_000; // one in-store look per item per 12 h
const SEND_GAP_MS = 2100; // between Discord messages (a webhook allows ~5 per 2 s, ~30/min per channel)

// ── Listing data ─────────────────────────────────────────────────────────────

export interface DealListing {
  productId: string;
  name: string;
  collectionId: string;
  kicId: string;
  pdpUrl: string; // absolute
  department: string; // "men's", "women's", "boys", "girls", …
  kids: boolean;
  original: number | null; // list price
  sale: number | null; // marked-down price (sale / promotion / clearance)
  member: number | null; // A&F app / member price, when it's lower
  memberLabel: string | null; // "Price In App", "Black Friday Price", …
  flag: string; // "regular" | "promotion" | "clearance"
  bagPct: number; // extra % off taken in the bag (0 = none)
  promo: string | null; // A&F's promo line, e.g. "Extra 15% Off In Bag"
}

// "$1,299.50" / "Was $35, now $17.50" (first amount) → number.
export function money(s: unknown): number | null {
  const m = String(s ?? "").match(/\$\s*([\d,]+(?:\.\d+)?)/) ?? String(s ?? "").match(/^\s*([\d,]+(?:\.\d+)?)\s*$/);
  return m ? Number(m[1].replace(/,/g, "")) : null;
}

export function bagPercent(promo: string | null | undefined): number {
  const m = /extra\s+(\d{1,2})\s*%\s*off\s+in\s+bag/i.exec(promo ?? "");
  return m ? Number(m[1]) : 0;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

// The lowest price you can actually pay, and how you get it.
export function bestPrice(l: Pick<DealListing, "original" | "sale" | "member" | "memberLabel" | "bagPct" | "flag">): { price: number; how: string } | null {
  const base = l.sale ?? l.original;
  if (base === null) return null;
  const afterBag = l.bagPct ? round2(base * (1 - l.bagPct / 100)) : base;
  if (l.member !== null && l.member < afterBag) return { price: l.member, how: l.memberLabel || "app price" };
  if (l.bagPct) return { price: afterBag, how: `${l.flag === "clearance" ? "clearance" : "sale"} ${fmt(base)} + extra ${l.bagPct}% off in bag` };
  return { price: base, how: l.sale !== null ? (l.flag === "clearance" ? "clearance" : "sale") : "regular price" };
}

export const fmt = (n: number) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;

export function percentOff(price: number, original: number | null): number {
  return original && original > 0 ? Math.max(0, Math.round((1 - price / original) * 100)) : 0;
}

const PRODUCT_FIELDS =
  "id name departmentName collection kic productPageUrl price { description originalPrice discountPrice discountText priceFlag variant } memberPrice { description discountText variant } promoMessaging { type message }";

// Sorted cheapest-first: if a scan is ever cut short, the best prices were already read.
export function buildCategoryQuery(categoryId: string, start: number, sort: DealSort = "pricelow2high"): string {
  return `query CategoryDeals { category(categoryId: ${JSON.stringify(categoryId)}, facet: [], filter: "", grouped: false, includeDisplayAfterSoldOut: false, kicIds: "", requestSocialProofData: false, rows: "${ROWS}", seqSlot: "1", sort: "${sort}", start: "${start}") { categoryId name productTotalCount pagination { totalPages } products { ${PRODUCT_FIELDS} } } }`;
}

export function buildDealSearchQuery(term: string, start: number, sort: DealSort = "pricelow2high"): string {
  return `query SearchDeals { searchResults(countryFulfillmentStore: "", departmentId: "", facet: [], filter: "", initialSearchTerm: "", productId: "", rows: "${ROWS}", searchTerm: ${JSON.stringify(term)}, sort: "${sort}", start: "${start}") { productTotalCount pagination { totalPages } products { ${PRODUCT_FIELDS} } } }`;
}

export function parseDealListing(p: any): DealListing | null {
  if (!p?.id || !p?.collection || !p?.productPageUrl) return null;
  const url = String(p.productPageUrl);
  const memberIsMember = p.memberPrice && (p.memberPrice.variant ?? "member") === "member";
  const promo = p.promoMessaging?.message ? String(p.promoMessaging.message) : null;
  return {
    productId: String(p.id),
    name: String(p.name ?? "").replace(/\s+/g, " ").trim(),
    collectionId: String(p.collection),
    kicId: String(p.kic ?? ""),
    pdpUrl: url.startsWith("http") ? url : `${ORIGIN}${url}`,
    department: String(p.departmentName ?? "").toLowerCase(),
    kids: /\/kids\//i.test(url),
    original: money(p.price?.originalPrice) ?? money(p.price?.description),
    sale: p.price?.discountPrice ? money(p.price.discountPrice) : null,
    member: memberIsMember ? money(p.memberPrice.description) : null,
    memberLabel: memberIsMember ? (p.memberPrice.discountText ?? null) : null,
    flag: String(p.price?.priceFlag ?? "regular"),
    bagPct: bagPercent(promo),
    promo,
  };
}

export function parseDealPage(json: any, root: "category" | "searchResults"): { name: string; totalPages: number; listings: DealListing[] } {
  const r = json?.data?.[root];
  if (!r || !Array.isArray(r.products)) {
    throw new AnfParseError(`${root} reply had no product list${json?.errors?.length ? `: ${json.errors[0]?.message}` : ""}`);
  }
  return {
    name: String(r.name ?? ""),
    totalPages: Math.max(1, Number(r.pagination?.totalPages) || 1),
    listings: r.products.map(parseDealListing).filter((l: DealListing | null): l is DealListing => l !== null),
  };
}

// ── Which listings are deals ─────────────────────────────────────────────────

export function huntCovers(hunt: AnfDealHunt, l: DealListing): boolean {
  if (hunt.departments?.length && !hunt.departments.some((d) => l.department === d.toLowerCase())) return false;
  if (!hunt.departments?.length && l.kids && !(hunt.categories?.length)) return false; // a bare search skips kids
  const name = l.name.toLowerCase();
  if (hunt.include?.length && !hunt.include.some((w) => name.includes(w.toLowerCase()))) return false;
  if (hunt.exclude?.some((w) => name.includes(w.toLowerCase()))) return false;
  return true;
}

export type DealKind = "PRICE ERROR" | "PRICE DROP" | "NEW DEAL" | "DEAL";

export interface DealMemory {
  price: number; // best price at the last scan
  low: number; // lowest best price ever seen
  seen: number; // last scan it was in
  alerted?: number; // price you were last told about
  sizeMiss?: { price: number; at: number }; // your size wasn't in stock at this price
  back?: BackWatch; // "back in your size" watch (dealwatch.ts)
}

export interface DealCandidate {
  listing: DealListing;
  price: number;
  how: string;
  pct: number;
  kind: DealKind;
  was: number | null; // previous scan's price, when it dropped
  lowest: boolean; // lowest price this hunt has ever seen for it
  errorBy?: "deep" | "cheap" | "halved"; // why it's a possible price error
}

// A price halving between scans only reads as a possible price error when it's also this
// deep. 2026-12-23: A&F's overnight sale took regular items ~50% off at once ($75 → $35),
// and every one was flagged PRICE ERROR with @everyone. That's a sale, not an error.
const HALVED_ERROR_MIN_PCT = 75;
// This many deals dropping 40%+ in one scan = A&F started a sale (a "wave"): halvings are
// plain PRICE DROPs, per-item "price fell" @everyones are off, and one @everyone says so.
export const SALE_WAVE_MIN = 8;
const MAX_EVERYONE_PER_SCAN = 3; // past this, the rest post without @everyone

const KIND_RANK: Record<AnfDealItem["kind"], number> = { "PRICE ERROR": 0, "TARGET HIT": 1, "PRICE DROP": 2, "BACK IN SIZE": 3, "NEW DEAL": 3, DEAL: 4 };

// Pure: the deals worth confirming this scan. `memory` is this hunt's product memory.
export function findDeals(hunt: AnfDealHunt, listings: DealListing[], memory: Record<string, DealMemory>, now = Date.now()): DealCandidate[] {
  const minPct = hunt.minPercentOff ?? DEFAULT_MIN_PCT;
  const out: DealCandidate[] = [];
  for (const l of listings) {
    const best = bestPrice(l);
    if (!best) continue;
    const { price, how } = best;
    const pct = percentOff(price, l.original);
    const prev = memory[l.productId];
    // A price error looks like: 85%+ off, under $3, or the price halving between two scans
    // to 75%+ off. A halving to 50–74% off is A&F's normal sale pattern, not an error.
    const pe = hunt.priceErrors;
    const errorBy = pe === false ? undefined : pct >= (pe?.percentOff ?? 85) ? "deep" : price < (pe?.under ?? 3) ? "cheap" : prev !== undefined && price <= prev.price * 0.5 && pct >= HALVED_ERROR_MIN_PCT ? "halved" : undefined;
    const errorish = errorBy !== undefined;
    const qualifies = pct >= minPct || (hunt.maxPrice !== undefined && price <= hunt.maxPrice);
    if (!qualifies && !errorish) continue;
    if (prev?.alerted !== undefined && price >= prev.alerted * 0.97) continue; // already told you at this price
    if (prev?.sizeMiss && prev.sizeMiss.price === price && now - prev.sizeMiss.at < SIZE_RECHECK_MS) continue;
    const dropped = prev !== undefined && price < prev.price * 0.97;
    out.push({
      listing: l,
      price,
      how,
      pct,
      kind: errorish ? "PRICE ERROR" : prev === undefined ? "NEW DEAL" : dropped ? "PRICE DROP" : "DEAL",
      was: dropped ? prev.price : null,
      lowest: prev === undefined || price < prev.low,
      ...(errorBy ? { errorBy } : {}),
    });
  }
  return out.sort((a, b) => KIND_RANK[a.kind] - KIND_RANK[b.kind] || b.pct - a.pct || a.price - b.price);
}

// A sale wave: many deals fell 40%+ since the last scan at once. Returns how many, and when
// it's a wave, turns halving-based "price errors" into PRICE DROPs (in place).
export function applySaleWave(candidates: DealCandidate[]): number {
  const n = candidates.filter((c) => c.was !== null && c.price <= c.was * 0.6).length;
  if (n < SALE_WAVE_MIN) return 0;
  for (const c of candidates) if (c.errorBy === "halved") c.kind = "PRICE DROP";
  return n;
}

// @everyone limits for one scan: in a wave, no per-item "price fell" pings (one wave ping
// instead, on the best deal); and never more than MAX_EVERYONE_PER_SCAN in total.
export function limitEveryone<T extends { everyone?: string | null; kind?: string }>(sorted: T[], wave: number): T[] {
  let pinged = 0;
  for (const it of sorted) {
    if (wave && it.everyone?.startsWith("price fell")) it.everyone = null;
    if (it.everyone && ++pinged > MAX_EVERYONE_PER_SCAN) it.everyone = null;
  }
  // The wave ping rides on the first post (unless that one is a real possible price error).
  if (wave && sorted.length && sorted[0].kind !== "PRICE ERROR") {
    if (!sorted[0].everyone && pinged >= MAX_EVERYONE_PER_SCAN) {
      const last = [...sorted].reverse().find((x) => x.everyone);
      if (last) last.everyone = null; // keep the total within the cap
    }
    sorted[0].everyone = `A&F sale just started — ${wave} items marked down at once`;
  }
  return sorted;
}

// Why a deal pings @everyone, or null. Only when the hunt has `everyone` set, never on the
// first scan (that one posts everything already on sale), and only for: a possible price
// error, a deal at/over the hunt's % off, or a price that fell by the hunt's drop % since
// the last scan.
export function everyoneReason(hunt: AnfDealHunt, d: Pick<AnfDealItem, "kind" | "pct" | "price" | "was">, initialized: boolean): string | null {
  const e = hunt.everyone;
  if (!e || !initialized) return null;
  if (d.kind === "PRICE ERROR") return hunt.priceErrors && hunt.priceErrors.ping === false ? null : `possible price error · ${d.pct}% off`;
  const drop = d.was ? Math.round((1 - d.price / d.was) * 100) : 0;
  if (e.drop !== undefined && d.was && drop >= e.drop) return `price fell ${drop}% (${fmt(d.was)} → ${fmt(d.price)})`;
  if (e.percentOff !== undefined && d.pct >= e.percentOff) return `${d.pct}% off`;
  return null;
}

// Bottoms, by name: A&F names them "… Pant", "… Jean", "… Short", "… Jogger", "… Skirt"…
// "Short-Sleeve Tee" is a top, so "short" only counts when "sleeve" doesn't follow it.
const BOTTOM_WORDS = /\b(pants?|sweatpants?|trousers?|chinos?|jeans?|jeggings?|joggers?|leggings?|shorts?(?![- ]?sleeve)|boardshorts?|skirts?|skorts?|trunks?|bottoms?|culottes?|overalls?)\b/i;
export function isBottom(name: string): boolean {
  return BOTTOM_WORDS.test(name);
}

// The sizes a hunt wants for this item: bottoms can have their own list.
export function huntSizesFor(hunt: AnfDealHunt, name: string): string[] {
  return (hunt.bottomSizes?.length && isBottom(name) ? hunt.bottomSizes : hunt.sizes ?? []).map((s) => s.toUpperCase());
}

// Your sizes of one product, in stock or not (any size when the hunt names none).
export function yourSkus(hunt: AnfDealHunt, productId: string, col: AnfCollection, name = ""): AnfSku[] {
  const own = col.skus.filter((s) => s.productId === productId);
  const sizes = huntSizesFor(hunt, name);
  const lengths = hunt.lengths ?? [];
  const hasLengths = own.some((s) => s.length);
  return own.filter(
    (s) => (sizes.length === 0 || sizes.includes(s.size.toUpperCase())) && (!hasLengths || lengths.length === 0 || (s.length !== null && lengths.includes(s.length)))
  );
}

// Your sizes of one product that are in stock.
export function sizesInStock(hunt: AnfDealHunt, productId: string, col: AnfCollection, name = ""): AnfSku[] {
  return yourSkus(hunt, productId, col, name).filter((s) => s.available);
}

// The stock API's own price for these sizes (+ the in-bag promo), or `fallback`.
export function livePriceOf(skus: AnfSku[], bagPct: number, fallback: number): number {
  const live = Math.min(...skus.map((s) => money(s.price) ?? Infinity));
  return Number.isFinite(live) ? (bagPct ? round2(live * (1 - bagPct / 100)) : live) : fallback;
}

export const sizeText = (s: AnfSku) => (s.length ? `${s.size} ${s.length}` : s.size);

export function backInfoOf(l: DealListing, how: string): BackInfo {
  return { name: l.name, collectionId: l.collectionId, pdpUrl: l.pdpUrl, kicId: l.kicId, original: l.original, bagPct: l.bagPct, how };
}

// ── Runner ───────────────────────────────────────────────────────────────────

export interface HuntState {
  products: Record<string, DealMemory>;
  initialized: boolean;
  lastFullAt?: number; // start of the last full scan (a product missing from it was sold out)
  backReady?: boolean; // deals sent before "back in your size" existed are enrolled
  sources?: string; // the sections/search this baseline was built from (see huntSourcesKey)
}

// What a hunt scans. When it changes (a section added, a new search), the hunt goes back to
// a first scan: what's already on sale in the new section posts quietly (no @everyone), and
// anything already posted is skipped (it keeps its `alerted` price).
export function huntSourcesKey(h: AnfDealHunt): string {
  return JSON.stringify([[...(h.categories ?? [])].sort(), h.search?.trim().toLowerCase() ?? "", [...(h.departments ?? [])].sort()]);
}
export interface DealsState {
  hunts: Record<string, HuntState>;
  promos: Record<string, number>; // promo text (lowercase) → last seen
  promosInitialized?: boolean;
}

export async function runAnfDeals(initial: AnfConfig): Promise<void> {
  // Hunts, rules and scan speeds are read fresh every round: a change from Discord / cli.py
  // applies on the next scan (no restart). With no hunts it idles.
  const cfg = (): AnfConfig => (hasLiveConfig() ? liveAnf() : initial);
  const config = { get discordUsername() { return cfg().discordUsername; }, get discordAvatarUrl() { return cfg().discordAvatarUrl; } };
  const client = new AnfClient(); // its own session; the restock monitor's is untouched
  const health = new Health("deal hunt");
  const state = loadState<DealsState>(STATE_NAME);
  state.hunts ??= {};
  state.promos ??= {};
  registerDealsState(() => state);
  const fullRange = () => cfg().dealIntervalRangeMinutes ?? DEFAULT_RANGE_MIN;
  const fastRangeOf = () => (cfg().dealFastLaneMinutes === false ? null : (cfg().dealFastLaneMinutes || DEFAULT_FAST_MIN));
  let describedFor = -1;
  const describe = (why: string) => {
    if (describedFor === liveVersion()) return;
    describedFor = liveVersion();
    const hunts = cfg().deals ?? [];
    const range = fullRange();
    const fr = fastRangeOf();
    if (!hunts.length) console.log(`[anf][deals] ${why} — no deal hunts (idle)`);
    else console.log(`[anf][deals] ${why} — ${hunts.length} hunt(s), a full scan every ${range[0]}–${range[1]} min${fr ? `, cheapest + newest items every ${fr.join("–")} min` : ""}: ${hunts.map(describeHunt).join(" · ")}`);
  };
  describe("Starting");

  const discordOpts = (hunt: AnfDealHunt) => ({ labels: hunt.discord ?? [], username: config.discordUsername, avatarUrl: config.discordAvatarUrl });

  const fetchAll = async (src: { kind: "category" | "search"; id: string }, first: boolean, maxPages = MAX_PAGES, sort: DealSort = "pricelow2high"): Promise<DealListing[]> => {
    const referer = src.kind === "category" ? `${ORIGIN}/shop/us` : `${ORIGIN}/shop/us/search?searchTerm=${encodeURIComponent(src.id)}`;
    const root = src.kind === "category" ? "category" : "searchResults";
    const all: DealListing[] = [];
    let total = 1;
    for (let page = 0; page < Math.min(total, maxPages); page++) {
      if (!first || page > 0) await sleep(jitter(4500, 0.33)); // 3–6 s between pages
      const query = src.kind === "category" ? buildCategoryQuery(src.id, page * ROWS, sort) : buildDealSearchQuery(src.id, page * ROWS, sort);
      const opName = src.kind === "category" ? "CategoryDeals" : "SearchDeals";
      const res = parseDealPage(await client.postJson(CATALOG_BFF, { operationName: opName, variables: {}, query }, referer, opName), root);
      total = res.totalPages;
      all.push(...res.listings);
    }
    return all;
  };

  // Full scan: every page. Fast lane (between full scans): only page 1 of each section —
  // the 90 CHEAPEST, since pages are sorted low→high — which is exactly where a price
  // error or a deep new markdown lands, so those surface in minutes, not half an hour.
  const scanHunt = async (hunt: AnfDealHunt, isFirstHunt: boolean, fast = false): Promise<void> => {
    const sourcesKey = huntSourcesKey(hunt);
    const prior = state.hunts[hunt.name];
    if (prior && prior.sources !== sourcesKey) {
      if (prior.initialized) console.log(`[anf][deals] "${hunt.name}": sections changed — the next full scan posts what's already on sale there (quietly)`);
      prior.initialized = false;
      prior.sources = sourcesKey;
    }
    if (fast && !state.hunts[hunt.name]?.initialized) return; // the full scan sets the baseline first
    const t0 = Date.now();
    const sources = [
      ...(hunt.categories ?? []).map((id) => ({ kind: "category" as const, id })),
      ...(hunt.search ? [{ kind: "search" as const, id: hunt.search }] : []),
    ];
    const byId = new Map<string, DealListing>();
    let first = isFirstHunt;
    for (const src of sources) {
      for (const l of await fetchAll(src, first, fast ? 1 : MAX_PAGES)) if (!byId.has(l.productId)) byId.set(l.productId, l);
      first = false;
      // Fast lane: also the section's newest page — items that just moved into clearance.
      if (fast) for (const l of await fetchAll(src, false, 1, "newest")) if (!byId.has(l.productId)) byId.set(l.productId, l);
    }
    const listings = [...byId.values()].filter((l) => huntCovers(hunt, l));
    const hs = (state.hunts[hunt.name] ??= { products: {}, initialized: false, sources: sourcesKey });
    const now = Date.now();

    // New "extra % off in bag" style promos, site-wide (once per promo; again if it returns after 2 days).
    const promosNow = new Map<string, { text: string; count: number }>();
    for (const l of byId.values()) {
      if (!l.promo) continue;
      const k = l.promo.toLowerCase();
      promosNow.set(k, { text: l.promo, count: (promosNow.get(k)?.count ?? 0) + 1 });
    }
    for (const [k, { text, count }] of fast ? [] : promosNow) {
      const last = state.promos[k];
      if (state.promosInitialized && (last === undefined || now - last > 2 * 24 * 60 * 60_000)) {
        console.log(`[anf][deals] NEW PROMO "${text}" on ${count} item(s)`);
        journal({ t: now, k: "alert", kind: "NEW PROMO", name: text, sizes: [`${count} items`] });
        await sendAnfPromoAlert(text, count, hunt.name, discordOpts(hunt)).catch((err) => console.error(`[anf][ERROR] promo alert failed: ${(err as Error).message}`));
      }
      state.promos[k] = now;
    }
    if (!fast) state.promosInitialized = true;

    const candidates = hs.initialized ? findDeals(hunt, listings, hs.products, now) : [];
    const wave = applySaleWave(candidates);
    if (wave) console.log(`[anf][deals] "${hunt.name}": sale wave — ${wave} items fell 40%+ since the last scan (posted as price drops, one @everyone)`);
    // A first scan posts everything on sale — except what was already posted at this price.
    const firstRunBest = hs.initialized
      ? []
      : findDeals(hunt, listings, {}, now).filter((c) => {
          const sentAt = hs.products[c.listing.productId]?.alerted;
          return sentAt === undefined || c.price < sentAt * 0.97;
        });
    const atThreshold = (hs.initialized ? candidates : firstRunBest).length;

    // Confirm the top deals against the live stock API: exact price, and your size in stock.
    const toConfirm = hs.initialized ? candidates.slice(0, MAX_CONFIRMS) : firstRunBest.slice(0, FIRST_SCAN_MAX_CONFIRMS);
    const confirmed: Array<{ c: DealCandidate; skus: AnfSku[]; col: AnfCollection }> = [];
    for (let i = 0; i < toConfirm.length; i += BATCH_MAX) {
      const chunk = toConfirm.slice(i, i + BATCH_MAX);
      await sleep(jitter(5000, 0.33));
      const res = await fetchCollectionsBatch(
        client,
        chunk.map((c) => ({ key: c.listing.productId, collectionId: c.listing.collectionId, productId: c.listing.productId, hidden: () => undefined })),
        chunk[0].listing.pdpUrl
      );
      for (const c of chunk) {
        const col = res.get(c.listing.productId)?.col;
        if (!col) continue; // unreadable now — it's still a candidate next scan
        const skus = sizesInStock(hunt, c.listing.productId, col, c.listing.name);
        const mem = (hs.products[c.listing.productId] ??= { price: c.price, low: c.price, seen: now });
        if (skus.length === 0) {
          mem.sizeMiss = { price: c.price, at: now };
          // Watched for your size coming back (a sent deal keeps its longer window).
          mem.back = enrollBack(mem.back, { price: c.price, posted: false, had: false, info: backInfoOf(c.listing, c.how) }, now);
          continue;
        }
        // The stock API's own price for these sizes (+ the in-bag promo): never announce a price A&F won't charge.
        const livePrice = livePriceOf(skus, c.listing.bagPct, c.price);
        if (livePrice > c.price * 1.03 && !(c.listing.member !== null && c.listing.member <= c.price)) {
          console.log(`[anf][deals] ${c.listing.name}: list said ${fmt(c.price)}, stock API says ${fmt(livePrice)} — skipped`);
          continue;
        }
        confirmed.push({ c, skus, col });
      }
    }

    // "Back in your size" bookkeeping (full scans: the whole section was read).
    if (!fast) {
      for (const l of listings) {
        const mem = hs.products[l.productId];
        const best = bestPrice(l);
        if (!mem || !best) continue;
        // Deals sent before this existed: watch them too (first check only records the state).
        if (!hs.backReady && !mem.back && mem.alerted !== undefined && best.price <= mem.alerted * 1.03) {
          mem.back = enrollBack(undefined, { price: best.price, posted: !mem.sizeMiss, had: null, info: backInfoOf(l, best.how) }, now);
        }
        if (!mem.back) continue;
        mem.back.info = backInfoOf(l, best.how);
        // Missing from the last full scan (sold out in every size) and listed again: look now.
        if (hs.lastFullAt && mem.seen < hs.lastFullAt && mem.back.had === false) mem.back.checked = 0;
      }
      hs.backReady = hs.initialized || hs.backReady;
      hs.lastFullAt = t0;
    }

    // Remember every listing's price (after the candidates were judged against the old ones).
    for (const l of listings) {
      const best = bestPrice(l);
      if (!best) continue;
      const mem = hs.products[l.productId];
      hs.products[l.productId] = { ...mem, price: best.price, low: Math.min(mem?.low ?? best.price, best.price), seen: now };
    }
    if (!fast) for (const [id, m] of Object.entries(hs.products)) if (now - m.seen > FORGET_AFTER_MS) delete hs.products[id];

    const items: Array<AnfDealItem & { productId: string }> = confirmed.map(({ c, skus, col }) => {
      const cw = col.colorways.find((x) => x.productId === c.listing.productId);
      return {
        productId: c.listing.productId,
        kind: hs.initialized ? c.kind : "DEAL",
        name: cw?.name || c.listing.name,
        color: cw?.color ?? "",
        pdpUrl: c.listing.pdpUrl,
        collectionId: c.listing.collectionId,
        kicId: cw?.kicId || c.listing.kicId,
        imageUrl: cw?.imageUrl || (c.listing.kicId ? `https://img.abercrombie.com/is/image/anf/${c.listing.kicId}_prod1.jpg?policy=product-large` : ""),
        price: c.price,
        original: c.listing.original,
        pct: c.pct,
        how: c.how,
        was: c.was,
        lowest: hs.initialized && c.lowest && c.was !== null,
        sizes: skus.map((s) => `${s.length ? `${s.size} ${s.length}` : s.size} ×${s.inventory}`),
        coupon: couponAdvice(c.price),
        everyone: everyoneReason(hunt, { kind: hs.initialized ? c.kind : "DEAL", pct: c.pct, price: c.price, was: c.was }, hs.initialized),
      };
    });

    // Discord only (owner's choice: the phone stays for restocks, and ntfy's daily cap is
    // kept for them). One message per deal, every deal in your sizes, best first. Each is
    // marked sent on its own, so a failed send is retried next scan without repeats.
    const toSend = limitEveryone(
      [...items].sort((a, b) => Number(!!b.everyone) - Number(!!a.everyone) || KIND_RANK[a.kind] - KIND_RANK[b.kind] || b.pct - a.pct),
      wave
    );
    let sent = 0;
    const quiet = quietNow();
    for (const it of toSend) {
      // Muted from Discord (🙈 Not for me / /mute): counted as told, so it never re-posts.
      const hidden = dealHidden(it.productId, it.name);
      if (hidden) {
        hs.products[it.productId].alerted = it.price;
        console.log(`[anf][deals] ${it.name}: not posted (${hidden})`);
        continue;
      }
      // Quiet hours: posts still go, without waking anyone (a possible price error can still ping).
      if (quiet && it.everyone && !(quiet.keepPriceErrors && it.kind === "PRICE ERROR")) it.everyone = null;
      if (sent > 0) await sleep(SEND_GAP_MS);
      try {
        await sendAnfDealAlert(hunt.name, it, !hs.initialized, discordOpts(hunt), it.productId);
        const m = hs.products[it.productId];
        m.alerted = it.price;
        const src = confirmed.find((x) => x.c.listing.productId === it.productId)!.c;
        m.back = enrollBack(m.back, { price: it.price, posted: true, had: true, info: backInfoOf(src.listing, src.how) }, Date.now());
        journal({ t: Date.now(), k: "alert", kind: it.kind, name: it.name, sizes: [`${fmt(it.price)} (${it.pct}% off)`, ...it.sizes] });
        sent++;
      } catch (err) {
        console.error(`[anf][ERROR] deal alert failed for ${it.name} — retrying next scan:`, err);
      }
    }
    if (!hs.initialized) {
      // First scan: everything already on sale is the baseline — from now on only NEW deals,
      // markdowns and price errors alert (no flood of what's been sitting in clearance).
      // Only what was actually checked: anything past the guard stays a candidate for next scan.
      for (const c of toConfirm) hs.products[c.listing.productId].alerted ??= c.price;
      hs.initialized = true;
    }
    saveState(STATE_NAME, state);
    if (fast && sent === 0) return; // the fast lane only logs when it finds something
    console.log(
      `[anf][deals]${fast ? "[fast]" : ""} "${hunt.name}": ${listings.length} products in ${Math.round((Date.now() - t0) / 1000)}s · ${atThreshold} deal(s) at your threshold · ${toConfirm.length} checked for your size · ${sent} sent`
    );
  };

  // "Back in your size": recheck the most overdue watched deals (a few stock-API requests
  // per round). Your size returning → BACK IN SIZE post. A deal you were sent selling out
  // online → one look at your stores (when the hunt has some).
  const storeLocation = readStoreLocation();
  const recheckBack = async (hunt: AnfDealHunt): Promise<void> => {
    const hs = state.hunts[hunt.name];
    if (!hs?.initialized) return;
    let now = Date.now();
    const watched: Array<{ id: string; mem: DealMemory; back: BackWatch }> = [];
    for (const [id, mem] of Object.entries(hs.products)) {
      if (!mem.back) continue;
      if (backExpired(mem.back, mem.price, now)) delete mem.back;
      else watched.push({ id, mem, back: mem.back });
    }
    const due = pickDue(watched, now, BACK_REQUESTS_PER_ROUND * BATCH_MAX);
    let backs = 0;
    let soldOut = 0;
    for (let i = 0; i < due.length; i += BATCH_MAX) {
      const chunk = due.slice(i, i + BATCH_MAX);
      await sleep(jitter(4000, 0.33));
      const res = await fetchCollectionsBatch(
        client,
        chunk.map((w) => ({ key: w.id, collectionId: w.back.info.collectionId, productId: w.id, hidden: () => undefined })),
        chunk[0].back.info.pdpUrl
      );
      now = Date.now();
      for (const w of chunk) {
        const b = w.back;
        b.checked = now;
        const col = res.get(w.id)?.col;
        if (!col) continue; // unreadable now — next time
        const skus = sizesInStock(hunt, w.id, col, b.info.name);
        // The lowest live price for your sizes: list (+ in-bag promo) or the app/member price.
        const member = Math.min(...skus.map((s) => money(s.memberPrice) ?? Infinity));
        const price = skus.length ? Math.min(livePriceOf(skus, b.info.bagPct, b.price), member) : b.price;
        if (skus.length && price > b.price * 1.03) {
          if (b.posted) markPosts(w.id, { type: "priceup", price: fmt(price) });
          delete w.mem.back; // back in stock, but no longer at the deal price
          continue;
        }
        const ev = backEvent(b, skus.length > 0, now);
        b.had = skus.length > 0;
        if (ev === "soldout") markPosts(w.id, { type: "soldout" });
        if (ev === "back" && dealHidden(w.id, b.info.name)) {
          delete w.mem.back; // you said "not for me"
          continue;
        }
        if (ev === "back") {
          markPosts(w.id, { type: "back" });
          const cw = col.colorways.find((x) => x.productId === w.id);
          const pct = percentOff(price, b.info.original);
          const item: AnfDealItem = {
            kind: "BACK IN SIZE",
            name: cw?.name || b.info.name,
            color: cw?.color ?? "",
            pdpUrl: b.info.pdpUrl,
            collectionId: b.info.collectionId,
            kicId: cw?.kicId || b.info.kicId,
            imageUrl: cw?.imageUrl || (b.info.kicId ? `https://img.abercrombie.com/is/image/anf/${b.info.kicId}_prod1.jpg?policy=product-large` : ""),
            price,
            original: b.info.original,
            pct,
            how: b.info.how,
            was: null,
            lowest: false,
            sizes: skus.map((s) => `${sizeText(s)} ×${s.inventory}`),
            coupon: couponAdvice(price),
            everyone: everyoneReason(hunt, { kind: "BACK IN SIZE", pct, price, was: null }, true),
            sentBefore: b.posted,
          };
          try {
            if (backs + soldOut > 0) await sleep(SEND_GAP_MS);
            await sendAnfDealAlert(hunt.name, item, false, discordOpts(hunt), w.id);
            b.lastAlert = now;
            b.posted = true;
            b.until = Math.max(b.until, now + 7 * 24 * 60 * 60_000);
            w.mem.alerted = price;
            delete w.mem.sizeMiss;
            journal({ t: now, k: "alert", kind: "BACK IN SIZE", name: item.name, sizes: [`${fmt(price)} (${pct}% off)`, ...item.sizes] });
            backs++;
          } catch (err) {
            b.had = false; // retried at the next check
            console.error(`[anf][ERROR] back-in-size alert failed for ${item.name}:`, err);
          }
        } else if (ev === "soldout" && hunt.stores && storeLocation && !(b.storeChecked && now - b.storeChecked < STORE_RECHECK_MS)) {
          b.storeChecked = now;
          soldOut++;
          try {
            await checkStoresForDeal(hunt, w.id, col, b);
          } catch (err) {
            if (err instanceof AnfBlockedError) throw err;
            console.error(`[anf][ERROR] in-store look for ${b.info.name} failed: ${(err as Error).message}`);
          }
        }
      }
    }
    saveState(STATE_NAME, state);
    if (due.length) console.log(`[anf][deals][back] "${hunt.name}": ${due.length} of ${watched.length} watched deal(s) rechecked · ${backs} back in your size`);
  };

  // A deal you were sent just sold out online in your size: is it at one of your stores?
  const checkStoresForDeal = async (hunt: AnfDealHunt, productId: string, col: AnfCollection, b: BackWatch): Promise<void> => {
    const mine = yourSkus(hunt, productId, col, b.info.name);
    if (!mine.length || !storeLocation || !hunt.stores) return;
    await sleep(jitter(3000, 0.33));
    const results = await searchStoreStock(
      client,
      { latitude: storeLocation.latitude, longitude: storeLocation.longitude, radiusMiles: hunt.stores.radiusMiles, shortSkus: mine.map((s) => s.shortSku) },
      b.info.pdpUrl
    );
    const only = hunt.stores.storeNumbers;
    const stores = only.length ? results.filter((st) => only.includes(st.storeNumber)) : results;
    const rows: Array<{ store: (typeof stores)[number]; size: string; qty: number }> = [];
    for (const st of [...stores].sort((a, c) => a.distanceMiles - c.distanceMiles)) {
      for (const sku of mine) {
        const qty = st.stock.find((x) => x.shortSku === sku.shortSku)?.quantity ?? 0;
        if (qty > 0) rows.push({ store: st, size: sizeText(sku), qty });
      }
    }
    if (!rows.length) {
      console.log(`[anf][deals][back] ${b.info.name}: sold out online in your size, none at your stores`);
      return;
    }
    const cw = col.colorways.find((x) => x.productId === productId);
    await sendAnfDealStoreAlert(
      hunt.name,
      {
        name: cw?.name || b.info.name,
        color: cw?.color ?? "",
        pdpUrl: b.info.pdpUrl,
        collectionId: b.info.collectionId,
        kicId: cw?.kicId || b.info.kicId,
        imageUrl: cw?.imageUrl || "",
        price: b.price,
        original: b.info.original,
        pct: percentOff(b.price, b.info.original),
      },
      rows,
      discordOpts(hunt),
      productId
    );
    journal({ t: Date.now(), k: "alert", kind: "IN STORE", name: b.info.name, sizes: rows.map((r) => `${r.store.name} ${r.size} ×${r.qty}`) });
  };

  const tick = async (fast: boolean) => {
    describe("Settings changed");
    let firstHunt = true;
    for (const hunt of cfg().deals ?? []) {
      if (health.paused(hunt.name)) continue;
      if (huntPaused(hunt.name)) continue; // paused from Discord (/hunt pause, /pause deals)
      try {
        await scanHunt(hunt, firstHunt, fast);
        await recheckBack(hunt);
        await health.ok(hunt.name);
        lastCheck[`deals:${hunt.name}`] = Date.now();
      } catch (err) {
        await health.failed(hunt.name, err, client, `deal hunt "${hunt.name}"`);
        if (err instanceof AnfBlockedError) break; // a block: stop this round, back off
      }
      firstHunt = false;
    }
  };

  await sleep(jitter(90_000)); // let the restock monitor settle first
  let range = fullRange();
  let pacer = new Pacer(range[0] * 60, range[1] * 60);
  let fastRange = fastRangeOf();
  let fastPacer = fastRange ? new Pacer(fastRange[0] * 60, fastRange[1] * 60) : null;
  let nextFull = 0;
  let seenVersion = liveVersion();
  for (;;) {
    // New scan speeds apply from the next wait; a changed hunt list gets a full scan now.
    if (liveVersion() !== seenVersion) {
      seenVersion = liveVersion();
      const r = fullRange();
      if (r[0] !== range[0] || r[1] !== range[1]) (range = r), (pacer = new Pacer(r[0] * 60, r[1] * 60)), (nextFull = Math.min(nextFull, Date.now() + pacer.nextMs()));
      const f = fastRangeOf();
      if (JSON.stringify(f) !== JSON.stringify(fastRange)) (fastRange = f), (fastPacer = f ? new Pacer(f[0] * 60, f[1] * 60) : null);
    }
    if (!(cfg().deals ?? []).length) {
      await sleep(60_000);
      continue;
    }
    const full = Date.now() >= nextFull;
    try {
      await tick(!full);
    } catch (err) {
      console.error("[anf][ERROR] deal hunt crashed:", err);
    }
    if (full) nextFull = Date.now() + pacer.nextMs();
    // Wait for the next scan — but wake early when the settings change (new hunt → scan it now).
    const untilFull = Math.max(0, nextFull - Date.now());
    const wait = fastPacer ? Math.min(fastPacer.nextMs(), untilFull) : untilFull;
    const v = liveVersion();
    const huntsKey = JSON.stringify((cfg().deals ?? []).map(huntSourcesKey));
    for (let waited = 0; waited < wait; waited += 5_000) {
      await sleep(Math.min(5_000, wait - waited));
      if (liveVersion() !== v) {
        if (JSON.stringify((cfg().deals ?? []).map(huntSourcesKey)) !== huntsKey) nextFull = 0; // a hunt added / its sections changed
        break;
      }
    }
  }
}

export function describeHunt(h: AnfDealHunt): string {
  const where = [...(h.categories ?? []).map((c) => h.categoryNames?.[c] ?? CATEGORY_NAMES[c] ?? `category ${c}`), ...(h.search ? [`search "${h.search}"`] : [])].join(" + ");
  const rule = [`${h.minPercentOff ?? DEFAULT_MIN_PCT}%+ off`, ...(h.maxPrice !== undefined ? [`or ≤ ${fmt(h.maxPrice)}`] : [])].join(" ");
  const sizes =
    (h.sizes?.length ? ` in ${h.sizes.join("/")}` : " any size") +
    (h.bottomSizes?.length ? ` (bottoms ${h.bottomSizes.join("/")})` : "") +
    (h.lengths?.length && (h.sizes?.length || h.bottomSizes?.length) ? ` ${h.lengths.join("/")}` : "");
  const stores = h.stores ? ` · in-store when sold out (${h.stores.storeNumbers.length ? `${h.stores.storeNumbers.length} stores` : `within ${h.stores.radiusMiles} mi`})` : "";
  return `${h.name}: ${where}, ${rule}${sizes}${stores}`;
}

// Known A&F category ids (from the live site, 2026-12-12).
export const CATEGORY_NAMES: Record<string, string> = {
  "12202": "men's",
  "12204": "men's clearance",
  "12835": "men's new arrivals",
  "6570709": "men's tops",
  "12203": "women's",
  "12205": "women's clearance",
  "12266": "women's new arrivals",
};
