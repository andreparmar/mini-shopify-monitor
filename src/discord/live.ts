// Everything the bot asks A&F, on demand (a button, a command). Its own browser-like session
// — never the restock monitor's — with every request queued one at a time and spaced out,
// short caches so repeated clicks cost nothing, and a cool-down after any block. Mashing
// "Recheck" can't add load on A&F or put the monitor's IP at risk.

import { AnfBlockedError, AnfClient } from "../anf/http";
import { ANF_ORIGIN, parsePdp, watchCovers } from "../anf/parse";
import { getDealsState } from "../anf/hub";
import { postsFor } from "./posts";
import { AnfCollectionGoneError, fetchCollectionsBatch } from "../anf/stockapi";
import { loadState } from "../state";
import { searchStoreStock, type AnfStoreStock } from "../anf/stores";
import { CATALOG_BFF, buildDealSearchQuery, parseDealPage, yourSkus, type DealListing } from "../anf/deals";
import { readStoreLocation } from "../anf/monitor";
import { readSettings } from "../settings";
import type { AnfCollection, AnfConfig, AnfDealHunt, AnfSku, AnfStoreWatch, AnfWatch } from "../anf/types";
import type { MonitorConfig } from "../types";
import { huntKey, type Ctx } from "./ids";

const MIN_GAP_MS = 1500;
const BLOCK_COOLDOWN_MS = 5 * 60_000;
const COLLECTION_TTL_MS = 15_000;
const STORES_TTL_MS = 60_000;
const SEARCH_TTL_MS = 10 * 60_000;

export class BusyError extends Error {}

const client = new AnfClient();
let chain: Promise<unknown> = Promise.resolve();
let lastAt = 0;
let blockedUntil = 0;
export const liveStats = { requests: 0, cached: 0, blocks: 0 };

// A product PAGE being challenged is normal from a server IP (the monitor never relies on
// pages for that reason) — it's not a block of A&F's API, so it never pauses the buttons.
export class PageBlockedError extends Error {}

function queued<T>(fn: (c: AnfClient) => Promise<T>, opts: { page?: boolean } = {}): Promise<T> {
  const run = async () => {
    if (Date.now() < blockedUntil) {
      throw new BusyError(`A&F asked us to slow down — on-demand checks are paused for ${Math.ceil((blockedUntil - Date.now()) / 60_000)} more min (the monitor itself keeps running)`);
    }
    const wait = lastAt + MIN_GAP_MS + Math.random() * 700 - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    try {
      liveStats.requests++;
      return await fn(client);
    } catch (err) {
      if (err instanceof AnfBlockedError) {
        if (opts.page) {
          console.warn(`[discord][live] product page challenged (normal for a server; buttons not paused): ${err.message.slice(0, 150)}`);
          client.reset();
          throw new PageBlockedError("A&F won't show that product page to the server");
        }
        liveStats.blocks++;
        blockedUntil = Date.now() + BLOCK_COOLDOWN_MS;
        client.reset();
        console.warn(`[discord][live] A&F API challenged an on-demand check — buttons pause ${BLOCK_COOLDOWN_MS / 60_000} min: ${err.message.slice(0, 200)}`);
        throw new BusyError("A&F challenged the request — on-demand checks pause 5 min so the monitor stays safe");
      }
      throw err;
    } finally {
      lastAt = Date.now();
    }
  };
  const p = chain.then(run, run);
  chain = p.catch(() => undefined);
  return p;
}

const cache = new Map<string, { at: number; val: unknown }>();
async function cached<T>(key: string, ttl: number, fn: () => Promise<T>): Promise<{ val: T; at: number }> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttl) {
    liveStats.cached++;
    return { val: hit.val as T, at: hit.at };
  }
  const val = await fn();
  const at = Date.now();
  cache.set(key, { at, val });
  if (cache.size > 300) for (const [k, v] of cache) if (Date.now() - v.at > SEARCH_TTL_MS) cache.delete(k);
  return { val, at };
}

// ── Settings snapshot (read fresh, cached a few seconds) ─────────────────────

let cfgCache: { at: number; config: MonitorConfig } | null = null;
export function currentConfig(): MonitorConfig {
  if (!cfgCache || Date.now() - cfgCache.at > 5_000) cfgCache = { at: Date.now(), config: readSettings().config };
  return cfgCache.config;
}
export function anfConfig(): AnfConfig {
  const a = currentConfig().anf;
  if (!a) throw new Error("no A&F settings");
  return a;
}
export function forgetConfigCache(): void {
  cfgCache = null;
}

export function huntByKey(key: string): AnfDealHunt | undefined {
  return (anfConfig().deals ?? []).find((h) => huntKey(h.name) === key);
}
export function watchesFor(productId: string): AnfWatch[] {
  return anfConfig().watches.filter((w) => w.productId === productId);
}

// ── A&F calls ────────────────────────────────────────────────────────────────

export interface LiveCollection {
  col: AnfCollection;
  at: number;
}

// A&F sometimes moves a product to another product group; the restock monitor records where
// (state-anf-collections.json). Use that, and if the group is still gone, find it by name.
function movedTo(productId: string): string | undefined {
  try {
    return loadState<Record<string, string>>("anf-collections")[productId];
  } catch {
    return undefined;
  }
}

export async function liveCollection(collectionId: string, productId: string, pdpUrl?: string, fresh = false): Promise<LiveCollection> {
  const cid = movedTo(productId) ?? collectionId;
  const key = `col:${cid}:${productId}`;
  if (fresh) cache.delete(key);
  const fetchOne = (id: string) =>
    queued(async (c) => {
      const w = watchesFor(productId)[0];
      const res = await fetchCollectionsBatch(
        c,
        [{ key: "x", collectionId: id, productId, hidden: (pid) => (w && pid === w.productId ? { name: w.name, color: w.color ?? "", kicId: w.kicId ?? "", pdpUrl: w.pdpUrl, imageUrl: w.imageUrl ?? "" } : undefined) }],
        pdpUrl || w?.pdpUrl || `${ANF_ORIGIN}/shop/us`
      );
      const r = res.get("x");
      if (!r?.col) throw r?.err ?? new Error("A&F didn't return this product");
      return r.col;
    });
  const { val, at } = await cached(key, COLLECTION_TTL_MS, async () => {
    try {
      return await fetchOne(cid);
    } catch (err) {
      if (!(err instanceof AnfCollectionGoneError)) throw err;
      const name = watchesFor(productId)[0]?.name ?? postsFor(productId)[0]?.name;
      const found = name ? (await liveSearch(name, "newest")).find((l) => l.productId === productId) : undefined;
      if (!found || found.collectionId === cid) throw new Error("A&F no longer lists this item (it may be sold out everywhere or taken off the site)");
      return fetchOne(found.collectionId);
    }
  });
  return { col: val, at };
}

export async function liveStores(shortSkus: string[], radiusMiles: number, pdpUrl: string): Promise<{ stores: AnfStoreStock[]; at: number }> {
  const loc = readStoreLocation();
  if (!loc) throw new Error("no store location on the server (ANF_STORE_LOCATION) — set it in cli.py → store setup");
  const key = `stores:${radiusMiles}:${[...shortSkus].sort().join(",")}`;
  const { val, at } = await cached(key, STORES_TTL_MS, () =>
    queued((c) => searchStoreStock(c, { latitude: loc.latitude, longitude: loc.longitude, radiusMiles, shortSkus }, pdpUrl))
  );
  return { stores: val, at };
}

// A&F's search with prices + promos (the deal hunter's own query): first page, 90 results.
export async function liveSearch(term: string, sort: "pricelow2high" | "newest" = "pricelow2high"): Promise<DealListing[]> {
  const t = term.trim().toLowerCase();
  const { val } = await cached(`search:${sort}:${t}`, SEARCH_TTL_MS, () =>
    queued(async (c) => {
      const json = await c.postJson(CATALOG_BFF, { operationName: "SearchDeals", variables: {}, query: buildDealSearchQuery(t, 0, sort) }, `${ANF_ORIGIN}/shop/us/search?searchTerm=${encodeURIComponent(t)}`, "SearchDeals");
      return parseDealPage(json, "searchResults").listings;
    })
  );
  return val;
}

// Several products' stock in one request (≤ 8).
export async function liveBatch(items: Array<{ collectionId: string; productId: string }>, referer: string): Promise<Map<string, AnfCollection>> {
  const res = await queued((c) => fetchCollectionsBatch(c, items.map((i) => ({ key: i.productId, ...i, hidden: () => undefined })), referer));
  const out = new Map<string, AnfCollection>();
  for (const [k, r] of res) {
    if (r.col) {
      out.set(k, r.col);
      cache.set(`col:${r.col.collectionId}:${k}`, { at: Date.now(), val: r.col });
    }
  }
  return out;
}

// ── Whose sizes ──────────────────────────────────────────────────────────────

const MEN = new Set(["12202", "12204", "12835", "6570709"]);
const WOMEN = new Set(["12203", "12205", "12266"]);

// The deal hunt that matches a product's gender (for "your sizes" on items found by search).
export function huntForGender(gender: string | null | undefined, hunts = anfConfig().deals ?? []): AnfDealHunt | undefined {
  const set = gender === "M" ? MEN : gender === "F" ? WOMEN : null;
  if (!set) return undefined;
  return hunts.find((h) => h.categories?.some((c) => set.has(c))) ?? hunts.find((h) => new RegExp(gender === "M" ? "\\bmen" : "wom[ae]n", "i").test(h.name));
}

export function ctxFor(productId: string, col?: AnfCollection): Ctx {
  if (watchesFor(productId).length) return "w";
  const g = col?.colorways.find((c) => c.productId === productId)?.gender;
  const h = huntForGender(g);
  return h ? `h${huntKey(h.name)}` : "a";
}

export interface Mine {
  mine: AnfSku[]; // your sizes (any stock)
  own: AnfSku[]; // every size of this colorway
  whose: string; // "your watch" / "Men's Deals sizes" / "any size"
  stores?: AnfStoreWatch;
}

export function mySizes(ctx: Ctx, productId: string, col: AnfCollection, name = ""): Mine {
  const own = col.skus.filter((s) => s.productId === productId);
  if (ctx === "w") {
    const ws = watchesFor(productId);
    if (ws.length) return { mine: own.filter((s) => ws.some((w) => watchCovers(s, w))), own, whose: "your watch", stores: ws.find((w) => w.stores)?.stores };
  }
  if (ctx.startsWith("h")) {
    const h = huntByKey(ctx.slice(1));
    if (h) {
      const mine = yourSkus(h, productId, col, name);
      return { mine: mine.length ? mine : own, own, whose: mine.length ? `${h.name} sizes` : "any size (none of the hunt's sizes exist)", stores: h.stores };
    }
  }
  // Unknown context: the matching hunt by gender, else every size.
  const h = huntForGender(col.colorways.find((c) => c.productId === productId)?.gender);
  if (h) {
    const mine = yourSkus(h, productId, col, name);
    if (mine.length) return { mine, own, whose: `${h.name} sizes`, stores: h.stores };
  }
  return { mine: own, own, whose: "any size" };
}

// Your stores for this context: the watch's/hunt's, else every store near you.
export function storesFor(m: Pick<Mine, "stores">): AnfStoreWatch {
  if (m.stores) return m.stores;
  const any = anfConfig().watches.find((w) => w.stores)?.stores ?? (anfConfig().deals ?? []).find((h) => h.stores)?.stores;
  return any ? { ...any } : { radiusMiles: Number((anfConfig() as { lastRadius?: number }).lastRadius) || 50, storeNumbers: [] };
}

// ── Finding a product from what you typed ────────────────────────────────────

export interface Resolved {
  collectionId: string;
  productId: string;
  name: string;
  pdpUrl: string;
}

const words = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter((w) => w.length > 1);

export function scoreName(query: string, name: string): number {
  const q = words(query);
  if (!q.length) return 0;
  const n = new Set(words(name));
  return q.filter((w) => n.has(w) || [...n].some((x) => x.startsWith(w))).length / q.length;
}

// A product id the monitor already knows: a watch (its colorway, or the page its link is for),
// a recent post, or the deal hunter's memory.
export function knownItem(id: string): Resolved | null {
  const w = anfConfig().watches.find((x) => x.collectionId && (x.productId === id || x.pdpUrl.includes(`-${id}`)));
  if (w) return { collectionId: w.collectionId!, productId: w.productId, name: w.name, pdpUrl: w.pdpUrl };
  const post = postsFor(id).find((p) => p.collectionId);
  if (post) return { collectionId: post.collectionId!, productId: id, name: post.name, pdpUrl: `${ANF_ORIGIN}/shop/us` };
  for (const hs of Object.values<any>(getDealsState()?.hunts ?? {})) {
    const info = hs.products?.[id]?.back?.info;
    if (info?.collectionId) return { collectionId: info.collectionId, productId: id, name: info.name, pdpUrl: info.pdpUrl };
  }
  return null;
}

// "p:<collectionId>:<productId>" (picked from autocomplete), an A&F product link, or a name.
export async function resolveItem(input: string): Promise<Resolved> {
  const s = input.trim();
  const picked = /^p:(\d+):(\d+)$/.exec(s);
  if (picked) {
    const { col } = await liveCollection(picked[1], picked[2]);
    const cw = col.colorways.find((c) => c.productId === picked[2]);
    return { collectionId: picked[1], productId: picked[2], name: cw?.name ?? "item", pdpUrl: cw?.pdpUrl ?? `${ANF_ORIGIN}/shop/us` };
  }
  const watch = anfConfig().watches.find((w) => w.name.toLowerCase() === s.toLowerCase() && w.collectionId);
  if (watch) return { collectionId: watch.collectionId!, productId: watch.productId, name: watch.name, pdpUrl: watch.pdpUrl };

  const url = /^https?:\/\/(www\.)?abercrombie\.com\/shop\/[^\s]*\/p\/([a-z0-9-]+?)-(\d{6,})/i.exec(s);
  const term = url ? url[2].replace(/-/g, " ") : s;
  if (term.length < 2) throw new Error("type at least 2 letters of the item's name, or paste its A&F link");
  if (url) {
    const known = knownItem(url[3]);
    if (known) return known;
  }
  const results = await liveSearch(term, "newest");
  if (url) {
    const id = url[3];
    const exact = results.find((l) => l.productId === id);
    if (exact) return { collectionId: exact.collectionId, productId: id, name: exact.name, pdpUrl: exact.pdpUrl };
    // The link's colorway may not be the one search shows: look inside the matching collections.
    const sameName = results.filter((l) => scoreName(term, l.name) >= 0.99).slice(0, 8);
    if (sameName.length) {
      const cols = await liveBatch(sameName.map((l) => ({ collectionId: l.collectionId, productId: l.productId })), sameName[0].pdpUrl);
      for (const col of cols.values()) {
        const cw = col.colorways.find((c) => c.productId === id);
        if (cw) return { collectionId: col.collectionId, productId: id, name: cw.name, pdpUrl: cw.pdpUrl };
      }
    }
    // A shorter search (first words of the name) sometimes lists a colorway the full name doesn't.
    const short = term.split(" ").slice(0, 3).join(" ");
    if (short !== term) {
      const more = (await liveSearch(short, "newest")).filter((l) => !results.some((r) => r.collectionId === l.collectionId) && scoreName(term, l.name) >= 0.99).slice(0, 8);
      const hit = more.find((l) => l.productId === id);
      if (hit) return { collectionId: hit.collectionId, productId: id, name: hit.name, pdpUrl: hit.pdpUrl };
      if (more.length) {
        const cols = await liveBatch(more.map((l) => ({ collectionId: l.collectionId, productId: l.productId })), more[0].pdpUrl);
        for (const col of cols.values()) {
          const cw = col.colorways.find((c) => c.productId === id);
          if (cw) return { collectionId: col.collectionId, productId: id, name: cw.name, pdpUrl: cw.pdpUrl };
        }
      }
    }
    // Last resort: the product page itself (often refused to servers — never pauses anything).
    try {
      const page = await queued((c) => c.getPage(s.split("#")[0]), { page: true });
      const col = parsePdp(page.html);
      const cw = col.colorways.find((c) => c.productId === id) ?? col.colorways.find((c) => c.productId === col.pageProductId) ?? col.colorways[0];
      if (cw && col.collectionId) return { collectionId: col.collectionId, productId: cw.productId, name: cw.name, pdpUrl: cw.pdpUrl };
    } catch (err) {
      if (err instanceof BusyError) throw err;
    }
    throw new Error("couldn't find that link's item — A&F's search doesn't list it (usually it's sold out in every color) and A&F won't open its page for the server. Try the item's name, or a link to a color that's in stock.");
  }
  const best = [...results].sort((a, b) => scoreName(s, b.name) - scoreName(s, a.name))[0];
  if (!best || scoreName(s, best.name) < 0.5) throw new Error(`nothing on A&F matches "${s}" — try fewer words, or paste the link`);
  return { collectionId: best.collectionId, productId: best.productId, name: best.name, pdpUrl: best.pdpUrl };
}
