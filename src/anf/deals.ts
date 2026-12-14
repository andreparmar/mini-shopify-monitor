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
import { sendAnfDealAlert, sendAnfPromoAlert, type AnfDealItem } from "../notifier";
import type { AnfCollection, AnfConfig, AnfDealHunt, AnfSku } from "./types";

const CATALOG_BFF =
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
}

export interface DealCandidate {
  listing: DealListing;
  price: number;
  how: string;
  pct: number;
  kind: DealKind;
  was: number | null; // previous scan's price, when it dropped
  lowest: boolean; // lowest price this hunt has ever seen for it
}

const KIND_RANK: Record<AnfDealItem["kind"], number> = { "PRICE ERROR": 0, "TARGET HIT": 1, "PRICE DROP": 2, "NEW DEAL": 3, DEAL: 4 };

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
    // A price error looks like: 85%+ off, under $3, or the price halving between two scans.
    const errorish = pct >= 85 || price < 3 || (prev !== undefined && price <= prev.price * 0.5);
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
    });
  }
  return out.sort((a, b) => KIND_RANK[a.kind] - KIND_RANK[b.kind] || b.pct - a.pct || a.price - b.price);
}

// Why a deal pings @everyone, or null. Only when the hunt has `everyone` set, never on the
// first scan (that one posts everything already on sale), and only for: a possible price
// error, a deal at/over the hunt's % off, or a price that fell by the hunt's drop % since
// the last scan.
export function everyoneReason(hunt: AnfDealHunt, d: Pick<AnfDealItem, "kind" | "pct" | "price" | "was">, initialized: boolean): string | null {
  const e = hunt.everyone;
  if (!e || !initialized) return null;
  if (d.kind === "PRICE ERROR") return `possible price error · ${d.pct}% off`;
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

// Your sizes of one product that are in stock (any size when the hunt names none).
export function sizesInStock(hunt: AnfDealHunt, productId: string, col: AnfCollection, name = ""): AnfSku[] {
  const own = col.skus.filter((s) => s.productId === productId && s.available);
  const sizes = huntSizesFor(hunt, name);
  const lengths = hunt.lengths ?? [];
  const hasLengths = col.skus.some((s) => s.productId === productId && s.length);
  return own.filter(
    (s) => (sizes.length === 0 || sizes.includes(s.size.toUpperCase())) && (!hasLengths || lengths.length === 0 || (s.length !== null && lengths.includes(s.length)))
  );
}

// ── Runner ───────────────────────────────────────────────────────────────────

interface HuntState {
  products: Record<string, DealMemory>;
  initialized: boolean;
  sources?: string; // the sections/search this baseline was built from (see huntSourcesKey)
}

// What a hunt scans. When it changes (a section added, a new search), the hunt goes back to
// a first scan: what's already on sale in the new section posts quietly (no @everyone), and
// anything already posted is skipped (it keeps its `alerted` price).
export function huntSourcesKey(h: AnfDealHunt): string {
  return JSON.stringify([[...(h.categories ?? [])].sort(), h.search?.trim().toLowerCase() ?? "", [...(h.departments ?? [])].sort()]);
}
interface DealsState {
  hunts: Record<string, HuntState>;
  promos: Record<string, number>; // promo text (lowercase) → last seen
  promosInitialized?: boolean;
}

export async function runAnfDeals(config: AnfConfig): Promise<void> {
  const hunts = config.deals ?? [];
  if (hunts.length === 0) return;
  const client = new AnfClient(); // its own session; the restock monitor's is untouched
  const health = new Health("deal hunt");
  const state = loadState<DealsState>(STATE_NAME);
  state.hunts ??= {};
  state.promos ??= {};
  const range = config.dealIntervalRangeMinutes ?? DEFAULT_RANGE_MIN;
  const pacer = new Pacer(range[0] * 60, range[1] * 60);
  const fastDesc = config.dealFastLaneMinutes === false ? "" : `, cheapest + newest items every ${(config.dealFastLaneMinutes || DEFAULT_FAST_MIN).join("–")} min`;
  console.log(`[anf][deals] Starting — ${hunts.length} hunt(s), a full scan every ${range[0]}–${range[1]} min${fastDesc}: ${hunts.map(describeHunt).join(" · ")}`);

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
          continue;
        }
        // The stock API's own price for these sizes (+ the in-bag promo): never announce a price A&F won't charge.
        const live = Math.min(...skus.map((s) => money(s.price) ?? Infinity));
        const livePrice = Number.isFinite(live) ? (c.listing.bagPct ? round2(live * (1 - c.listing.bagPct / 100)) : live) : c.price;
        if (livePrice > c.price * 1.03 && !(c.listing.member !== null && c.listing.member <= c.price)) {
          console.log(`[anf][deals] ${c.listing.name}: list said ${fmt(c.price)}, stock API says ${fmt(livePrice)} — skipped`);
          continue;
        }
        confirmed.push({ c, skus, col });
      }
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
    const toSend = [...items].sort((a, b) => Number(!!b.everyone) - Number(!!a.everyone) || KIND_RANK[a.kind] - KIND_RANK[b.kind] || b.pct - a.pct);
    let sent = 0;
    for (const it of toSend) {
      if (sent > 0) await sleep(SEND_GAP_MS);
      try {
        await sendAnfDealAlert(hunt.name, it, !hs.initialized, discordOpts(hunt));
        hs.products[it.productId].alerted = it.price;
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

  const tick = async (fast: boolean) => {
    let firstHunt = true;
    for (const hunt of hunts) {
      if (health.paused(hunt.name)) continue;
      try {
        await scanHunt(hunt, firstHunt, fast);
        await health.ok(hunt.name);
      } catch (err) {
        await health.failed(hunt.name, err, client, `deal hunt "${hunt.name}"`);
        if (err instanceof AnfBlockedError) break; // a block: stop this round, back off
      }
      firstHunt = false;
    }
  };

  await sleep(jitter(90_000)); // let the restock monitor settle first
  const fastRange = config.dealFastLaneMinutes === false ? null : (config.dealFastLaneMinutes ?? DEFAULT_FAST_MIN);
  const fastPacer = fastRange ? new Pacer(fastRange[0] * 60, fastRange[1] * 60) : null;
  let nextFull = 0;
  for (;;) {
    const full = Date.now() >= nextFull;
    try {
      await tick(!full);
    } catch (err) {
      console.error("[anf][ERROR] deal hunt crashed:", err);
    }
    if (full) nextFull = Date.now() + pacer.nextMs();
    const untilFull = Math.max(0, nextFull - Date.now());
    await sleep(fastPacer ? Math.min(fastPacer.nextMs(), untilFull) : untilFull);
  }
}

export function describeHunt(h: AnfDealHunt): string {
  const where = [...(h.categories ?? []).map((c) => h.categoryNames?.[c] ?? CATEGORY_NAMES[c] ?? `category ${c}`), ...(h.search ? [`search "${h.search}"`] : [])].join(" + ");
  const rule = [`${h.minPercentOff ?? DEFAULT_MIN_PCT}%+ off`, ...(h.maxPrice !== undefined ? [`or ≤ ${fmt(h.maxPrice)}`] : [])].join(" ");
  const sizes =
    (h.sizes?.length ? ` in ${h.sizes.join("/")}` : " any size") +
    (h.bottomSizes?.length ? ` (bottoms ${h.bottomSizes.join("/")})` : "") +
    (h.lengths?.length && (h.sizes?.length || h.bottomSizes?.length) ? ` ${h.lengths.join("/")}` : "");
  return `${h.name}: ${where}, ${rule}${sizes}`;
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
