import fs from "fs";
import path from "path";
import type { CartLinksConfig, MonitorConfig } from "./types";
import type { AnfConfig } from "./anf/types";

const BUNDLED_CONFIG = path.join(process.cwd(), "config.json");
const BUNDLED_EXAMPLE = path.join(process.cwd(), "config.example.json");

// Where the LIVE settings are. On the server (Fly sets FLY_APP_NAME) they live on the data
// volume — the Discord bot and cli.py edit them there, and they never go to the public repo.
// The first boot seeds them from the config bundled in the image. Locally: ./config.json
// (cli.py keeps it as a mirror of the server's copy).
export function liveConfigPath(env = process.env): string {
  if (env.MONITOR_CONFIG_PATH) return env.MONITOR_CONFIG_PATH;
  if (!env.FLY_APP_NAME) return BUNDLED_CONFIG;
  const live = path.join(process.cwd(), "data", "config.json");
  if (!fs.existsSync(live)) {
    const seed = fs.existsSync(BUNDLED_CONFIG) ? BUNDLED_CONFIG : BUNDLED_EXAMPLE;
    fs.mkdirSync(path.dirname(live), { recursive: true });
    fs.copyFileSync(seed, live);
    console.log(`[config] no live settings on the volume yet — seeded data/config.json from ${path.basename(seed)}`);
  }
  return live;
}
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

function validateDeals(anf: AnfConfig): void {
  if (anf.deals === undefined) return;
  if (!Array.isArray(anf.deals)) throw new Error("anf.deals must be a list of deal hunts");
  const names = new Set<string>();
  const strList = (v: unknown) => v === undefined || (Array.isArray(v) && v.every((x) => typeof x === "string" && x.trim() !== ""));
  for (const h of anf.deals) {
    const label = `anf.deals "${h?.name}"`;
    if (!h || typeof h.name !== "string" || !h.name.trim()) throw new Error("every anf.deals hunt needs a name");
    if (names.has(h.name)) throw new Error(`${label}: two hunts have this name`);
    names.add(h.name);
    if (!(h.categories?.length || h.search)) throw new Error(`${label}: give categories (e.g. ["12204"]) and/or a search term`);
    if (h.categories !== undefined && (!Array.isArray(h.categories) || h.categories.some((c) => !/^\d+$/.test(c)))) throw new Error(`${label}: categories must be numeric A&F category ids`);
    if (h.search !== undefined && (typeof h.search !== "string" || h.search.trim().length < 2)) throw new Error(`${label}: search must be at least 2 characters`);
    for (const f of ["departments", "sizes", "bottomSizes", "lengths", "include", "exclude", "discord"] as const) {
      if (!strList(h[f])) throw new Error(`${label}: ${f} must be a list of words`);
    }
    if (!h.discord?.length) throw new Error(`${label}: deal alerts go to Discord only — add a Discord webhook to this hunt in cli.py`);
    if (h.minPercentOff !== undefined && !(Number.isFinite(h.minPercentOff) && h.minPercentOff >= 0 && h.minPercentOff <= 100)) throw new Error(`${label}: minPercentOff must be 0-100`);
    if (h.maxPrice !== undefined && !(Number.isFinite(h.maxPrice) && h.maxPrice > 0)) throw new Error(`${label}: maxPrice must be a dollar amount`);
    if (h.stores !== undefined) {
      const st = h.stores;
      if (typeof st !== "object" || st === null || !(Number.isFinite(st.radiusMiles) && st.radiusMiles > 0 && st.radiusMiles <= 250)) throw new Error(`${label}: stores.radiusMiles must be 1-250`);
      if (!Array.isArray(st.storeNumbers) || st.storeNumbers.some((n) => !/^\d+$/.test(String(n)))) throw new Error(`${label}: stores.storeNumbers must be a list of A&F store numbers ([] = every store in the radius)`);
    }
    if (h.priceErrors !== undefined && h.priceErrors !== false) {
      const pe = h.priceErrors;
      if (typeof pe !== "object" || pe === null) throw new Error(`${label}: priceErrors must be { percentOff?, under?, ping? } or false`);
      if (pe.percentOff !== undefined && !(Number.isFinite(pe.percentOff) && pe.percentOff >= 50 && pe.percentOff <= 99)) throw new Error(`${label}: priceErrors.percentOff must be 50-99`);
      if (pe.under !== undefined && !(Number.isFinite(pe.under) && pe.under >= 0 && pe.under <= 50)) throw new Error(`${label}: priceErrors.under must be $0-50`);
      if (pe.ping !== undefined && typeof pe.ping !== "boolean") throw new Error(`${label}: priceErrors.ping must be true or false`);
    }
    if (h.everyone !== undefined) {
      const e = h.everyone;
      if (typeof e !== "object" || e === null) throw new Error(`${label}: everyone must be { percentOff?, drop? }`);
      for (const k of ["percentOff", "drop"] as const) {
        if (e[k] !== undefined && !(Number.isFinite(e[k]) && e[k]! > 0 && e[k]! <= 100)) throw new Error(`${label}: everyone.${k} must be 1-100`);
      }
    }
  }
  for (const h of anf.deals) {
    if (h.categoryNames !== undefined && (typeof h.categoryNames !== "object" || Object.values(h.categoryNames).some((v) => typeof v !== "string"))) {
      throw new Error(`anf.deals "${h.name}": categoryNames must map category ids to names`);
    }
  }
  const fl = anf.dealFastLaneMinutes;
  if (fl !== undefined && fl !== false && !(Array.isArray(fl) && fl.length === 2 && fl[0] >= 2 && fl[1] > fl[0] && fl[1] <= 60)) {
    throw new Error("anf.dealFastLaneMinutes must be [min, max] minutes (at least 2) or false");
  }
  const r = anf.dealIntervalRangeMinutes;
  if (r !== undefined && !(Array.isArray(r) && r.length === 2 && r[0] >= 10 && r[1] > r[0] && r[1] <= 240)) {
    throw new Error("anf.dealIntervalRangeMinutes must be [min, max] minutes, at least 10 (keeps the scan gentle on A&F)");
  }
}

function validateAccountAlerts(anf: AnfConfig): void {
  const a = anf.accountAlerts;
  if (a === undefined) return;
  if (!a || !Array.isArray(a.discord) || a.discord.length === 0 || a.discord.some((d) => !/^[A-Z0-9_]+$/.test(d))) {
    throw new Error('anf.accountAlerts.discord must list Discord webhook labels, e.g. ["PRICE_DEALS"]');
  }
  const r = a.intervalRangeMinutes;
  if (r !== undefined && !(Array.isArray(r) && r.length === 2 && r[0] >= 10 && r[1] > r[0] && r[1] <= 240)) {
    throw new Error("anf.accountAlerts.intervalRangeMinutes must be [min, max] minutes, at least 10");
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
  validateDeals(anf);
  validateAccountAlerts(anf);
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
    if (w.targetPrice !== undefined && !(Number.isFinite(w.targetPrice) && w.targetPrice > 0)) {
      throw new Error(`${label} targetPrice must be a dollar amount`);
    }
    if (w.phone !== undefined && typeof w.phone !== "boolean") throw new Error(`${label} phone must be true or false`);
    if (w.phone === false && !w.discord?.length) throw new Error(`${label} has phone alerts off and no Discord channel — it would alert nowhere`);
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
  const file = liveConfigPath();
  if (!fs.existsSync(file)) {
    throw new Error(`config.json not found at ${file}`);
  }
  return validateConfig(JSON.parse(fs.readFileSync(file, "utf-8")) as MonitorConfig);
}

// Throws (with a plain-English reason) on anything that would break the monitor.
export function validateConfig(config: MonitorConfig): MonitorConfig {
  if (!config || typeof config !== "object") throw new Error("settings must be a JSON object");

  if (!Array.isArray(config.stores)) config.stores = [];
  validateAnf(config.anf);
  if (config.stores.length === 0 && !(config.anf && (config.anf.watches.length > 0 || (config.anf.deals?.length ?? 0) > 0))) {
    throw new Error("config.json must have at least one store in 'stores', one A&F watch in 'anf.watches', or one deal hunt in 'anf.deals'");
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
