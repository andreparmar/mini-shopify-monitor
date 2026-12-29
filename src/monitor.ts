import { loadState, saveState } from "./state";
import { HTTP_TIMEOUT_MS, sendRestockAlert } from "./notifier";
import { liveConfigPath, loadConfig } from "./config";
import { onConfigChange, setLiveConfig } from "./liveconfig";
import { installLogBuffer } from "./logbuffer";
import { runAnf } from "./anf/monitor";
import { runAnfDeals } from "./anf/deals";
import { loadCheckoutDetailsFromEnv, resolveCartLinksConfig } from "./cartLinks";
import { startDiscordBot } from "./discord/bot";
import type {
  CheckoutDetails,
  MonitorConfig,
  ShopifyProduct,
  ShopifyProductsResponse,
  ShopifyVariant,
  StateMap,
  StoreConfig,
  Target,
  VariantState,
} from "./types";

const RETRY_DELAYS_MS = [5000, 10000, 15000];

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function getImageUrl(product: ShopifyProduct, variantImageSrc: string | undefined): string {
  if (variantImageSrc) return variantImageSrc;
  if (product.images.length > 0) return product.images[0].src;
  return "";
}

function matchesTargets(product: ShopifyProduct, variant: ShopifyVariant, targets: Target[]): boolean {
  for (const target of targets) {
    if (target.type === "all") return true;

    if (target.type === "handle" && product.handle === target.value) return true;

    if (target.type === "variant_id" && String(variant.id) === target.value) return true;

    if (target.type === "keywords") {
      const title = product.title.toLowerCase();
      const allIncluded = target.include.length === 0 || target.include.every((kw) => title.includes(kw.toLowerCase()));
      const noneExcluded = target.exclude.every((kw) => !title.includes(kw.toLowerCase()));
      if (allIncluded && noneExcluded) return true;
    }

    if (target.type === "product_type" && product.product_type?.toLowerCase() === target.value.toLowerCase()) {
      return true;
    }
  }
  return false;
}

// Shopify rate-limits products.json per IP. Retrying fast into a 429 keeps the IP blocked,
// so a 429 is surfaced as its own error and the store loop backs off instead.
class RateLimitedError extends Error {
  constructor(message: string, readonly retryAfterSec: number | null) {
    super(message);
  }
}

function parseRetryAfter(value: string | null): number | null {
  if (!value) return null;
  const secs = Number(value);
  if (Number.isFinite(secs)) return Math.max(0, secs);
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(0, Math.round((at - Date.now()) / 1000));
}

async function fetchProducts(store: StoreConfig): Promise<ShopifyProduct[]> {
  const url = `${store.url}/products.json?limit=250`;
  const res = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0 (compatible; restock-monitor/1.0)" },
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });

  if (res.status === 429) {
    throw new RateLimitedError(`${store.name}: products.json returned 429`, parseRetryAfter(res.headers.get("retry-after")));
  }
  if (!res.ok) throw new Error(`${store.name}: products.json returned ${res.status}`);

  const data = (await res.json()) as ShopifyProductsResponse;
  return data.products;
}

async function fetchWithRetry(store: StoreConfig): Promise<ShopifyProduct[]> {
  let lastErr: unknown;

  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      return await fetchProducts(store);
    } catch (err) {
      if (err instanceof RateLimitedError) throw err; // never hammer a rate limit — the loop backs off
      lastErr = err;
      if (attempt < RETRY_DELAYS_MS.length) {
        const delay = RETRY_DELAYS_MS[attempt];
        console.warn(`[${store.name}][RETRY ${attempt + 1}] ${(err as Error).message} — retrying in ${delay / 1000}s`);
        await sleep(delay);
      }
    }
  }

  throw lastErr;
}

function buildStateMap(store: StoreConfig, products: ShopifyProduct[]): StateMap {
  const map: StateMap = {};

  for (const product of products) {
    const matchingVariants = product.variants.filter((v) => matchesTargets(product, v, store.targets));
    if (matchingVariants.length === 0) continue;

    const totalVariants = product.variants.length;
    const availableVariants = product.variants.filter((v) => v.available).length;

    for (const variant of matchingVariants) {
      map[String(variant.id)] = {
        variantId: String(variant.id),
        available: variant.available,
        productTitle: product.title,
        variantTitle: variant.title,
        price: variant.price,
        imageUrl: getImageUrl(product, variant.featured_image?.src),
        productUrl: `${store.url}/products/${product.handle}`,
        availableVariants,
        totalVariants,
      };
    }
  }

  return map;
}

// Set by poll() when Shopify answered 429; read and cleared by the store loop.
const lastRateLimit = new Map<string, number>();

async function poll(
  config: MonitorConfig,
  store: StoreConfig,
  checkoutDetails: CheckoutDetails,
  previousState: StateMap,
  isFirstRun: boolean
): Promise<StateMap> {
  const timestamp = new Date().toISOString();

  try {
    const products = await fetchWithRetry(store);
    const currentState = buildStateMap(store, products);
    const notifyNewProducts = store.notifyNewProducts ?? true;
    const events: Array<{ variant: VariantState; isNewProduct: boolean }> = [];

    for (const [id, current] of Object.entries(currentState)) {
      if (isFirstRun) continue;
      const previous = previousState[id];

      if (previous) {
        if (!previous.available && current.available) {
          events.push({ variant: current, isNewProduct: false });
        }
      } else if (current.available && notifyNewProducts) {
        events.push({ variant: current, isNewProduct: true });
      }
    }

    if (events.length > 0) {
      const restockCount = events.filter((e) => !e.isNewProduct).length;
      const newCount = events.filter((e) => e.isNewProduct).length;
      console.log(
        `[${store.name}][${timestamp}] ${restockCount} restock(s), ${newCount} new drop(s) detected — sending alerts`
      );
      const cartLinks = resolveCartLinksConfig(config, store);
      for (const { variant, isNewProduct } of events) {
        try {
          await sendRestockAlert(variant, cartLinks, store.url, checkoutDetails, isNewProduct);
        } catch (err) {
          console.error(`[${store.name}][ERROR] Failed to send alert for ${variant.productTitle}:`, err);
        }
      }
    } else {
      const total = Object.keys(currentState).length;
      const available = Object.values(currentState).filter((v) => v.available).length;
      console.log(`[${store.name}][${timestamp}] OK — ${available}/${total} variants in stock, no changes`);
    }

    saveState(store.name, currentState);
    return currentState;
  } catch (err) {
    if (err instanceof RateLimitedError) {
      lastRateLimit.set(store.name, err.retryAfterSec ?? 0);
      console.warn(`[${store.name}][${timestamp}] rate limited by Shopify (429)`);
    } else {
      console.error(`[${store.name}][${timestamp}] Poll failed after retries:`, err);
    }
    return previousState;
  }
}

async function runStore(config: MonitorConfig, store: StoreConfig, checkoutDetails: CheckoutDetails, stopped: () => boolean = () => false): Promise<void> {
  const intervalMs = store.intervalSeconds * 1000;
  console.log(`[${store.name}] Starting — polling ${store.url} every ${store.intervalSeconds}s`);

  let state = loadState(store.name);
  const isFirstRun = Object.keys(state).length === 0;

  if (isFirstRun) {
    console.log(`[${store.name}] No saved state — running silent baseline poll...`);
  }

  state = await poll(config, store, checkoutDetails, state, isFirstRun);

  if (isFirstRun && Object.keys(state).length > 0) {
    console.log(`[${store.name}] Baseline set. Monitoring for changes...`);
  }

  // Self-scheduling (not setInterval): the next poll starts only after this one finishes,
  // so slow/retrying polls can never stack up and multiply requests.
  let rateLimitedStreak = 0;
  const next = () => {
    let delay = intervalMs * (0.9 + Math.random() * 0.2); // ±10% so stores don't fire in lockstep
    if (lastRateLimit.has(store.name)) {
      rateLimitedStreak++;
      const retryAfterMs = (lastRateLimit.get(store.name) ?? 0) * 1000;
      lastRateLimit.delete(store.name);
      // 60s, 120s, 240s ... capped at 10 min, or longer if Shopify asked for it.
      delay = Math.max(retryAfterMs, Math.min(10 * 60_000, 60_000 * 2 ** (rateLimitedStreak - 1)));
      console.warn(`[${store.name}] backing off ${Math.round(delay / 1000)}s after rate limit (${rateLimitedStreak}x)`);
    } else {
      rateLimitedStreak = 0;
    }
    setTimeout(async () => {
      if (stopped()) {
        console.log(`[${store.name}] stopped (removed or changed in the settings)`);
        return;
      }
      // Stay in silent-baseline mode until a baseline poll has actually succeeded. Otherwise
      // a baseline lost to a 429 leaves state empty, and the first successful poll would
      // alert on every in-stock variant as a "new drop".
      const stillBaselining = Object.keys(state).length === 0;
      state = await poll(config, store, checkoutDetails, state, stillBaselining);
      if (stillBaselining && Object.keys(state).length > 0) {
        console.log(`[${store.name}] Baseline set. Monitoring for changes...`);
      }
      next();
    }, delay);
  };
  next();
}

async function main() {
  installLogBuffer();
  if (!process.env.NTFY_TOPIC) {
    console.error("[FATAL] Missing required env var: NTFY_TOPIC");
    process.exit(1);
  }

  const config = loadConfig();
  setLiveConfig(config);
  const checkoutDetails = loadCheckoutDetailsFromEnv();
  const anfWatches = config.anf?.watches.length ?? 0;
  console.log(`[INIT] Loaded ${config.stores.length} store(s) and ${anfWatches} A&F watch(es) from ${liveConfigPath().replace(process.cwd() + "/", "")}`);

  // The Discord bot (buttons + commands) and the web server. Never holds the monitor up for
  // long, and never stops it: anything that fails there leaves alerts as they were.
  await Promise.race([
    startDiscordBot(config).catch((err) => console.error("[discord] bot setup crashed — alerts continue without buttons:", err)),
    new Promise((r) => setTimeout(r, 20_000)),
  ]);

  // Shopify stores follow the live settings: added → started, removed → stopped, changed →
  // restarted with the new settings (each keeps its saved state).
  const shopify = new Map<string, { json: string; stop: boolean }>();
  const syncStores = (c: MonitorConfig) => {
    const want = new Map(c.stores.map((st) => [st.name, JSON.stringify(st)]));
    for (const [name, run] of shopify) {
      if (want.get(name) !== run.json) {
        run.stop = true;
        shopify.delete(name);
      }
    }
    for (const st of c.stores) {
      if (shopify.has(st.name)) continue;
      const run = { json: JSON.stringify(st), stop: false };
      shopify.set(st.name, run);
      void runStore(c, st, checkoutDetails, () => run.stop).catch((err) => console.error(`[${st.name}] crashed:`, err));
    }
  };
  syncStores(config);
  onConfigChange((next) => syncStores(next));

  // A&F loops always run (they idle with nothing to do), so a watch or hunt added later
  // from Discord / cli.py starts being checked on the next round — no restart.
  await Promise.all([
    runAnf(config.anf ?? { intervalSeconds: 45, watches: [] }),
    runAnfDeals(config.anf ?? { intervalSeconds: 45, watches: [] }),
  ]);
}

main();
