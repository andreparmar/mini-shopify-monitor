// Abercrombie & Fitch data model, as embedded in the site's server-rendered pages.
// A product page ("PDP") carries the whole *collection*: every colorway of a style
// plus every SKU (colorway x size x length) with a live unit count.

export interface AnfSku {
  shortSku: string;
  productId: string; // colorway id
  size: string; // "L"   (from sizePrimary "L_p")
  length: string | null; // "Regular" (from sizeSecondary "Regular_s"); null for one-dimension sizing
  label: string; // "L X Regular"
  inventory: number;
  inventoryStatus: string;
  available: boolean; // orderable now: units on hand, backorderable, or pre-order
  orderNote: "backorder" | "pre-order" | null; // orderable without units on hand
  price: string; // what you pay now: sale price if on sale, else list ("$85")
  originalPrice: string | null; // list price, set only when on sale ("$85")
  memberPrice: string | null; // A&F member price when different ("$63.75")
  memberLabel: string | null; // e.g. "Black Friday Price"
}

export interface AnfColorway {
  productId: string;
  name: string; // "Home Alone Crew Sweatshirt"
  color: string; // "warm beige" (visible) or color family "Black" (hidden)
  kicId: string;
  storeItemNumber: string | null;
  webItemNumber: string | null;
  pdpUrl: string; // absolute, with ?seq= selecting this colorway
  imageUrl: string;
  gender: string | null; // "M" | "F" — for the "Men's"/"Women's" title prefix
  // Hidden = present in the SKU list but not shown on the page (A&F hides sold-out colorways).
  hidden: boolean;
  collectionId?: string; // for the A&F app link (product/collection/<id>/kic/<KIC>)
}

export interface AnfCollection {
  collectionId: string;
  pageProductId: string;
  sizeHeading: string; // "Size"
  lengthHeading: string | null; // "Length"
  sizes: string[]; // ordered: XS S M L XL XXL
  lengths: string[]; // ordered: Regular Tall
  colorways: AnfColorway[];
  skus: AnfSku[];
}

export interface AnfSearchProduct {
  productId: string;
  name: string;
  price: string;
  collectionId: string;
  pdpUrl: string;
  swatches: string[];
}

// ── Config ────────────────────────────────────────────────────────────────────

// Where the store search is centred lives in the ANF_STORE_LOCATION env var ("lat,lng"),
// NOT here — config.json is committed to a public repo, and a home location is personal.
export interface AnfStoreWatch {
  radiusMiles: number;
  storeNumbers: string[]; // [] = every store within the radius
  storeNames?: Record<string, string>; // storeNumber -> name (public store info), for display
}

export interface AnfWatch {
  name: string; // display label, e.g. "Home Alone Crew Sweatshirt"
  pdpUrl: string; // any PDP URL of the collection containing the colorway
  productId: string; // the colorway to watch
  // A&F collection id (e.g. "718691"). Lets stock be read straight from the backend API
  // even when the product PAGE is bot-challenged (e.g. right after a restart onto a
  // flagged datacenter IP) — the API answers where the page doesn't.
  collectionId?: string;
  // Exact SKUs (colorway x size x length) picked in the CLI. When set, this is the
  // source of truth and sizes/lengths are informational only.
  shortSkus?: string[];
  sizeLabels?: string[]; // display only, e.g. ["L Regular", "XL Regular"]
  sizes: string[]; // [] = any size     (used when shortSkus is absent / "All sizes")
  lengths: string[]; // [] = any length
  stores?: AnfStoreWatch; // also watch in-store stock near ANF_STORE_LOCATION
  // Saved from the product page when the watch is added, so alerts keep their photo,
  // color and item # even when the page itself is bot-challenged (stock then comes
  // from the backend API, which carries no names or images).
  color?: string;
  kicId?: string;
  imageUrl?: string;
  // Discord webhook labels to ALSO send this watch's alerts to. Each label resolves to the
  // env var DISCORD_WEBHOOK_<LABEL> (webhook URLs are secrets — never in config.json).
  discord?: string[];
  // On an online restock, add the restocked size(s) (1 each) to YOUR A&F bag, signed in
  // with ANF_EMAIL / ANF_PASSWORD (env only). Open the alert → the item is in your bag.
  autoCart?: boolean;
  // Ping (priority 3, not the loud restock alert) whenever ANY size's unit count changes,
  // e.g. "M Regular 12 → 11". Default on; set false to only hear about restocks.
  stockChanges?: boolean;
  // Phone (ntfy) alerts for this watch. Default on; false = Discord only (e.g. a watch added
  // from a deal post with "Watch → price + restock in Discord").
  phone?: boolean;
  // Discord message when the price falls to or under this (and on any markdown of this item).
  targetPrice?: number;
  // Also search A&F for this item by name, to catch it if it's re-listed as a NEW product
  // (new product id / SKUs). New matches are announced and then watched automatically.
  keywords?: AnfKeywordWatch;
  // Set on watches the keyword search found (not in config.json): the watch that found it.
  foundBy?: string;
}

export interface AnfKeywordWatch {
  search: string; // what's typed into A&F's search, e.g. "home alone"
  nameIncludes?: string[]; // every phrase must be in the product name (default: [search])
  includeKids?: boolean; // default false — skip /kids/ products
  autoCart?: boolean; // add found items to the bag on stock (default false: no lookalikes in your bag)
}

export interface AnfConfig {
  intervalSeconds: number; // online / product page check, ~45s
  storeIntervalSeconds?: number; // in-store check, default ~120s
  // Human-like pacing: each wait is drawn from [min, max] seconds (overrides the ±25%
  // spread around intervalSeconds / storeIntervalSeconds when set).
  intervalRangeSeconds?: [number, number];
  storeIntervalRangeSeconds?: [number, number];
  watches: AnfWatch[];
  // Product pages can sit in A&F's CDN cache for up to an hour. When true, each check
  // requests a distinct but natural-looking URL (A&F's own gridProductPosition param)
  // so it is less likely to be answered from a stale cached copy.
  cacheBust?: boolean;
  // Daily/periodic Discord snapshot of monitor health + stock.
  report?: { times: string[]; timezone: string; discord: string[] };
  discordUsername?: string; // bot name shown in Discord (default "Abercrombie & Fitch")
  discordAvatarUrl?: string; // bot avatar — use a PERMANENT image link
  // Deal hunter: scan whole categories / searches for the best prices (see deals.ts).
  deals?: AnfDealHunt[];
  dealIntervalRangeMinutes?: [number, number]; // a scan every [min, max] minutes (default 20–30)
  dealFastLaneMinutes?: [number, number] | false; // cheapest-page check between full scans (default 3–6 min; false = off)
  // Account watcher: your coupons + your bag, Discord only (uses the auto-cart session).
  accountAlerts?: { discord: string[]; intervalRangeMinutes?: [number, number] };
}

export interface AnfDealHunt {
  name: string; // "Men's"
  categories?: string[]; // A&F category ids: 12202 men's, 12204 men's clearance, 12835 men's new arrivals,
  //                         12203 women's, 12205 women's clearance, 12266 women's new arrivals
  categoryNames?: Record<string, string>; // display names for categories added by link
  search?: string; // and/or a search term ("hoodie")
  departments?: string[]; // e.g. ["men's"] — search results also have women's / kids
  sizes?: string[]; // only deals with one of these in stock, e.g. ["L"] (unset = any size)
  bottomSizes?: string[]; // sizes for bottoms (pants, jeans, shorts, joggers, skirts…), e.g. ["M", "L", "32"];
  //                         unset = bottoms use `sizes` too. Tops and everything else always use `sizes`.
  lengths?: string[]; // e.g. ["Regular"] (only for products that have lengths)
  minPercentOff?: number; // alert at this % off or more (default 60), using the lowest price you can pay
  maxPrice?: number; // …or at/under this price
  include?: string[]; // name must contain one of these (e.g. ["hoodie", "sweater"])
  exclude?: string[]; // never these (e.g. ["tank", "sock"])
  discord?: string[]; // Discord webhook labels for deal alerts
  // When a deal you were sent sells out online in your size, look at these stores (centred
  // on ANF_STORE_LOCATION, like watches) and post if one has it.
  stores?: AnfStoreWatch;
  // Possible price errors: at this % off or more (default 85), or under this price (default $3),
  // or the price halving between two scans to 75%+ off. ping: @everyone for them (default on,
  // when the hunt has `everyone`). false = never flag price errors (they post as normal deals).
  priceErrors?: { percentOff?: number; under?: number; ping?: boolean } | false;
  // @everyone in Discord for the big ones (never on the hunt's first scan). Set = on; a
  // possible price error always pings.
  everyone?: {
    percentOff?: number; // this % off or more (e.g. 80)
    drop?: number; // or the price fell this % or more since the last scan (e.g. 40)
  };
}

export interface AnfSkuState {
  available: boolean;
  inventory: number;
}

export type AnfStateMap = Record<string, AnfSkuState>; // keyed by shortSku

// What auto-cart did for one SKU.
export type AnfCartOutcome =
  | { shortSku: string; status: "added"; units: number }
  | { shortSku: string; status: "already"; units: number } // already in the bag — not added twice
  | { shortSku: string; status: "failed"; reason: string };

// Attached to a restock alert: per-SKU outcomes, or why auto-cart couldn't run at all.
export interface AnfCartResult {
  outcomes: AnfCartOutcome[];
  error?: string;
}
