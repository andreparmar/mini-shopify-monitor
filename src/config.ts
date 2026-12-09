import fs from "fs";
import path from "path";
import type { CartLinksConfig, MonitorConfig } from "./types";
import type { AnfConfig } from "./anf/types";

const CONFIG_PATH = path.join(process.cwd(), "config.json");
const VALID_CART_LINK_MODES = new Set(["off", "cart", "checkout"]);

function validateCartLinks(cartLinks: CartLinksConfig | undefined, context: string): void {
  if (!cartLinks) return;
  if (!VALID_CART_LINK_MODES.has(cartLinks.mode)) {
    throw new Error(`${context}: cartLinks.mode must be one of off/cart/checkout`);
  }
  if (!Number.isInteger(cartLinks.quantity) || cartLinks.quantity < 1) {
    throw new Error(`${context}: cartLinks.quantity must be a positive integer`);
  }
}

function validateAnf(anf: AnfConfig | undefined): void {
  if (!anf) return;
  if (!Number.isFinite(anf.intervalSeconds) || anf.intervalSeconds < 20) {
    throw new Error("anf.intervalSeconds must be >= 20");
  }
  if (!Array.isArray(anf.watches)) throw new Error("anf.watches must be an array");
  if (anf.storeIntervalSeconds !== undefined && (!Number.isFinite(anf.storeIntervalSeconds) || anf.storeIntervalSeconds < 60)) {
    throw new Error("anf.storeIntervalSeconds must be >= 60");
  }
  const checkRange = (r: unknown, name: string, minAllowed: number) => {
    if (r === undefined) return;
    if (!Array.isArray(r) || r.length !== 2 || !r.every((x) => Number.isFinite(x)) || r[0] >= r[1]) {
      throw new Error(`anf.${name} must be [minSeconds, maxSeconds] with min < max`);
    }
    if (r[0] < minAllowed || r[1] > 1800) throw new Error(`anf.${name} must stay within ${minAllowed}-1800 seconds`);
  };
  if (anf.report) {
    const r = anf.report;
    if (!Array.isArray(r.times) || r.times.length === 0 || r.times.some((t) => !/^([01]\d|2[0-3]):[0-5]\d$/.test(t))) {
      throw new Error('anf.report.times must be a list of "HH:MM" (24h) times, e.g. ["09:00", "21:00"]');
    }
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: r.timezone });
    } catch {
      throw new Error(`anf.report.timezone "${r.timezone}" isn't a valid timezone (e.g. America/New_York)`);
    }
    if (!Array.isArray(r.discord) || r.discord.length === 0 || r.discord.some((d) => !/^[A-Z0-9_]+$/.test(d))) {
      throw new Error('anf.report.discord must be a list of webhook labels, e.g. ["HOME_ALONE"]');
    }
  }
  checkRange(anf.intervalRangeSeconds, "intervalRangeSeconds", 20);
  checkRange(anf.storeIntervalRangeSeconds, "storeIntervalRangeSeconds", 60);
  if (anf.cacheBust !== undefined && typeof anf.cacheBust !== "boolean") {
    throw new Error("anf.cacheBust must be a boolean");
  }
  for (const w of anf.watches) {
    const label = `A&F watch '${w.name ?? w.productId}'`;
    if (!w.name) throw new Error(`${label} missing 'name'`);
    if (!/^https:\/\/www\.abercrombie\.com\/shop\//.test(w.pdpUrl ?? "")) {
      throw new Error(`${label} pdpUrl must be an https://www.abercrombie.com/shop/... product URL`);
    }
    if (!/^\d+$/.test(w.productId ?? "")) throw new Error(`${label} productId must be numeric`);
    if (w.collectionId !== undefined && !/^\d+$/.test(w.collectionId)) throw new Error(`${label} collectionId must be numeric`);
    if (!Array.isArray(w.sizes) || !Array.isArray(w.lengths)) {
      throw new Error(`${label} sizes and lengths must be arrays ([] = any)`);
    }
    if (w.shortSkus !== undefined && (!Array.isArray(w.shortSkus) || w.shortSkus.some((x) => !/^\d+$/.test(x)))) {
      throw new Error(`${label} shortSkus must be an array of numeric SKUs`);
    }
    if (w.discord !== undefined && (!Array.isArray(w.discord) || w.discord.some((d) => !/^[A-Z0-9_]+$/.test(d)))) {
      throw new Error(`${label} discord must be a list of labels like ["HOME_ALONE"] (A-Z, 0-9, _)`);
    }
    if (w.autoCart !== undefined && typeof w.autoCart !== "boolean") {
      throw new Error(`${label} autoCart must be true or false`);
    }
    if (w.stockChanges !== undefined && typeof w.stockChanges !== "boolean") {
      throw new Error(`${label} stockChanges must be true or false`);
    }
    if (w.keywords !== undefined) {
      const kw = w.keywords;
      if (!kw || typeof kw.search !== "string" || kw.search.trim().length < 3) throw new Error(`${label} keywords.search must be at least 3 characters`);
      if (kw.nameIncludes !== undefined && (!Array.isArray(kw.nameIncludes) || kw.nameIncludes.some((x) => typeof x !== "string" || !x.trim()))) {
        throw new Error(`${label} keywords.nameIncludes must be a list of words/phrases`);
      }
      for (const f of ["includeKids", "autoCart"] as const) {
        if (kw[f] !== undefined && typeof kw[f] !== "boolean") throw new Error(`${label} keywords.${f} must be true or false`);
      }
    }
    if (w.foundBy !== undefined) throw new Error(`${label} foundBy is set by the monitor — remove it from config.json`);
    if (w.stores) {
      const st = w.stores;
      if (!Number.isFinite(st.radiusMiles) || st.radiusMiles <= 0) throw new Error(`${label} stores.radiusMiles must be > 0`);
      if (!Array.isArray(st.storeNumbers)) throw new Error(`${label} stores.storeNumbers must be an array ([] = all in radius)`);
    }
  }
}

export function loadConfig(): MonitorConfig {
  if (!fs.existsSync(CONFIG_PATH)) {
    throw new Error(`config.json not found at ${CONFIG_PATH}`);
  }

  const raw = fs.readFileSync(CONFIG_PATH, "utf-8");
  const config = JSON.parse(raw) as MonitorConfig;

  if (!Array.isArray(config.stores)) config.stores = [];
  validateAnf(config.anf);
  if (config.stores.length === 0 && !(config.anf && config.anf.watches.length > 0)) {
    throw new Error("config.json must have at least one store in 'stores' or one A&F watch in 'anf.watches'");
  }

  validateCartLinks(config.cartLinks, "config.json");

  for (const store of config.stores) {
    if (!store.name) throw new Error(`Store missing 'name'`);
    if (!store.url) throw new Error(`Store '${store.name}' missing 'url'`);
    if (!store.intervalSeconds || store.intervalSeconds < 5) {
      throw new Error(`Store '${store.name}' intervalSeconds must be >= 5`);
    }
    if (!Array.isArray(store.targets) || store.targets.length === 0) {
      throw new Error(`Store '${store.name}' must have at least one target`);
    }
    if (store.notifyNewProducts !== undefined && typeof store.notifyNewProducts !== "boolean") {
      throw new Error(`Store '${store.name}' notifyNewProducts must be a boolean`);
    }
    validateCartLinks(store.cartLinks, `Store '${store.name}'`);
  }

  return config;
}
