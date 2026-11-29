import type { AnfCollection, AnfColorway, AnfSearchProduct, AnfSku } from "./types";

export const ANF_ORIGIN = "https://www.abercrombie.com";

const PDP_STATE_KEY = "APOLLO_STATE__product-mfe-web-service-ProductPageFrontend-config";
const SEARCH_STATE_KEY = "APOLLO_STATE__catalog-mfe-web-service-SearchPageFrontEnd-config";
const CATEGORY_STATE_KEY = "APOLLO_STATE__catalog-mfe-web-service-CategoryPageFrontEnd-config";

export class AnfParseError extends Error {}

// Fastly Bot Management serves a "Client Challenge" interstitial instead of the page when
// it doesn't trust the client. It must never be mistaken for "out of stock".
// NB: genuine pages ALSO load Fastly's sensor (<script src="/_fs-ch-…/script.js">), so the
// /_fs-ch- path alone is not a challenge signal — only together with missing page data.
export function isChallengePage(html: string): boolean {
  if (/<title>\s*Client Challenge\s*<\/title>/i.test(html)) return true;
  return html.includes("/_fs-ch-") && !html.includes("APOLLO_STATE__");
}

// Reads the JSON object literal that starts at the first "{" after `from`,
// matching braces while respecting string literals and escapes.
function readJsonObjectAt(html: string, from: number): unknown {
  const start = html.indexOf("{", from);
  if (start === -1) throw new AnfParseError("no JSON object after marker");
  let depth = 0;
  let inString = false;
  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return JSON.parse(html.slice(start, i + 1));
    }
  }
  throw new AnfParseError("unterminated JSON object");
}

function readApolloState(html: string, key: string): any {
  const marker = `window["${key}"]`;
  const at = html.indexOf(marker);
  if (at === -1) throw new AnfParseError(`page has no ${key}`);
  return readJsonObjectAt(html, at + marker.length);
}

// The page also carries legacy `productCatalog[<id>] = {...}` blobs — the only place a
// hidden (sold-out) colorway's name and image live.
function readProductCatalog(html: string): Map<string, any> {
  const out = new Map<string, any>();
  const re = /productCatalog\[(\d+)\]\s*=\s*\{/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    if (out.has(m[1])) continue;
    try {
      out.set(m[1], readJsonObjectAt(html, m.index + m[0].length - 1));
    } catch {
      // A malformed legacy blob only costs us a hidden colorway's display name.
    }
  }
  return out;
}

// ntfy apps only show an attachment inline as a photo when the URL path ends in an image
// extension (Shopify CDN links do). A&F's image server serves the same picture with
// ".jpg" appended to the image id, so we always emit that form.
export function anfImageUrl(imageIdOrUrl: string): string {
  if (!imageIdOrUrl) return "";
  const base = imageIdOrUrl.startsWith("http")
    ? imageIdOrUrl.split("?")[0]
    : `https://img.abercrombie.com/is/image/anf/${imageIdOrUrl}`;
  return `${base.replace(/\.jpe?g$/i, "")}.jpg?policy=product-large`;
}

function absUrl(pathOrUrl: string): string {
  return pathOrUrl.startsWith("http") ? pathOrUrl : `${ANF_ORIGIN}${pathOrUrl}`;
}

function rootQueryEntry(cache: any, prefix: string): any {
  const rq = cache?.ROOT_QUERY ?? {};
  const key = Object.keys(rq).find((k) => k.startsWith(prefix));
  return key ? rq[key] : undefined;
}

function sizeLabelMap(arr: any[] | null | undefined): Map<string, string> {
  const map = new Map<string, string>();
  for (const s of arr ?? []) map.set(String(s.value), String(s.label ?? s.sizeText ?? s.value));
  return map;
}

function stripSuffix(value: string | null | undefined, suffix: string): string | null {
  if (!value) return null;
  return value.endsWith(suffix) ? value.slice(0, -suffix.length) : value;
}

// A size is buyable when units are on hand, OR when A&F lets you order ahead of stock
// (its PDP code treats inventoryStatus "Backorderable" as orderable; preOrderEligible too).
// Missing that would mean missing "you can order it now" — so both count as available.
function orderability(s: any, inventory: number): Pick<AnfSku, "available" | "orderNote"> {
  if (s.inventoryStatus === "Backorderable") return { available: true, orderNote: inventory > 0 ? null : "backorder" };
  if (s.preOrderEligible === true && inventory <= 0) return { available: true, orderNote: "pre-order" };
  // The unit count is the ground truth; status is the fallback if a count is ever absent.
  const available = s.inventory == null ? s.inventoryStatus === "Available" : inventory > 0;
  return { available, orderNote: null };
}

function readPrices(prices: any): Pick<AnfSku, "price" | "originalPrice" | "memberPrice" | "memberLabel"> {
  const list = prices?.list ?? {};
  const member = prices?.member ?? {};
  const original = String(list.originalPrice ?? list.description ?? "");
  const sale = list.discountPrice ? String(list.discountPrice) : "";
  const price = sale || original;
  const memberPrice = member.description ? String(member.description) : null;
  return {
    price,
    originalPrice: sale && sale !== original ? original : null,
    memberPrice: memberPrice && memberPrice !== price ? memberPrice : null,
    memberLabel: memberPrice && memberPrice !== price ? member.discountText ?? null : null,
  };
}

// SKU list from a "collection" object — the same shape whether it came embedded in the
// product page or straight from the CollectionSpecific GraphQL query.
export function parseCollectionSkus(col: any): AnfSku[] {
  if (!col || !Array.isArray(col.skus)) throw new AnfParseError("collection has no skus");
  const primary = sizeLabelMap(col.primarySizeArray);
  const secondary = sizeLabelMap(col.secondarySizeArray);
  return col.skus.map((s: any) => {
    const inventory = Number(s.inventory ?? 0);
    const sizeSecondary = s.sizeSecondary ? String(s.sizeSecondary) : "";
    return {
      shortSku: String(s.shortSku),
      productId: String(s.productId),
      size: primary.get(String(s.sizePrimary)) ?? stripSuffix(s.sizePrimary, "_p") ?? "",
      length: sizeSecondary ? secondary.get(sizeSecondary) ?? stripSuffix(sizeSecondary, "_s") : null,
      label: String(s.fullSizeLabel ?? ""),
      inventory,
      inventoryStatus: String(s.inventoryStatus ?? ""),
      ...orderability(s, inventory),
      ...readPrices(s.prices),
    };
  });
}

export function parsePdp(html: string): AnfCollection {
  if (isChallengePage(html)) throw new AnfParseError("got the bot-challenge page, not the product page");

  const state = readApolloState(html, PDP_STATE_KEY);
  const col = rootQueryEntry(state.CACHE, "collection(")?.collection;
  if (!col || !Array.isArray(col.skus)) throw new AnfParseError("product page has no collection/skus");

  const catalog = readProductCatalog(html);
  return buildCollection(col, String(state.collectionId ?? ""), String(state.productId ?? ""), (productId, basePath, firstUrl) => {
    const legacy = catalog.get(productId);
    if (!legacy) return undefined;
    const imageId = legacy?.imageSets?.prod?.[0]?.id ?? legacy?.imageSets?.model?.[0]?.id;
    return {
      name: legacy?.name_EN ?? legacy?.name,
      color: legacy?.colorFamily,
      kicId: legacy?.kicId,
      pdpUrl: absUrl(legacy?.swatchSequence && basePath ? `${basePath}?seq=${legacy.swatchSequence}` : firstUrl),
      imageUrl: imageId ? anfImageUrl(imageId) : "",
      gender: legacy?.productAttrs?.gender ?? null,
    };
  });
}

// Details for a hidden colorway (one with SKUs but no products[] entry). The page has
// them in its legacy productCatalog blobs; the API doesn't have them at all, so the
// monitor uses what the CLI saved on the watch when it was added.
export type HiddenColorwayLookup = (
  productId: string,
  basePath: string,
  firstUrl: string
) => Partial<Pick<AnfColorway, "name" | "color" | "kicId" | "pdpUrl" | "imageUrl" | "gender">> | undefined;

// One "collection" object → AnfCollection. Same shape whether it came embedded in the
// product page or straight from the CollectionSpecific API.
export function buildCollection(col: any, collectionId: string, pageProductId: string, hidden: HiddenColorwayLookup): AnfCollection {
  const primary = sizeLabelMap(col.primarySizeArray);
  const secondary = sizeLabelMap(col.secondarySizeArray);
  const skus = parseCollectionSkus(col);

  const visible: any[] = col.products ?? [];
  const firstUrl = visible[0]?.productPageUrl ?? "";
  const basePath = firstUrl.split("?")[0];

  const colorways: AnfColorway[] = visible.map((p) => ({
    productId: String(p.productId),
    name: String(p.productName ?? ""),
    color: String(p.swatchName ?? p.colorFamily ?? ""),
    kicId: String(p.kicId ?? ""),
    storeItemNumber: p.storeItemNumber ?? null,
    webItemNumber: p.webItemNumber ?? null,
    pdpUrl: absUrl(p.productPageUrl),
    imageUrl: anfImageUrl(p.imageSet?.prod?.[0]?.largeMainImageSrc ?? p.imageSet?.model?.[0]?.largeMainImageSrc ?? ""),
    gender: p.gender ?? null,
    hidden: false,
    collectionId: collectionId || undefined,
  }));

  const known = new Set(colorways.map((c) => c.productId));
  for (const productId of new Set(skus.map((s) => s.productId))) {
    if (known.has(productId)) continue;
    const h = hidden(productId, basePath, firstUrl) ?? {};
    colorways.push({
      productId,
      name: String(h.name || `Hidden colorway ${productId}`),
      color: String(h.color ?? ""),
      kicId: String(h.kicId ?? ""),
      storeItemNumber: null,
      webItemNumber: null,
      pdpUrl: h.pdpUrl || absUrl(firstUrl),
      imageUrl: h.imageUrl ?? "",
      gender: h.gender ?? null,
      hidden: true,
      collectionId: collectionId || undefined,
    });
  }

  return {
    collectionId,
    pageProductId,
    sizeHeading: String(col.primarySizeGroupHeading ?? "Size"),
    lengthHeading: col.secondarySizeGroupHeading ?? null,
    sizes: [...primary.values()],
    lengths: [...secondary.values()],
    colorways,
    skus,
  };
}

function parseProductGrid(cache: any, products: any[]): AnfSearchProduct[] {
  return products
    .map((ref) => cache[ref?.__ref])
    .filter(Boolean)
    .map((p: any) => ({
      productId: String(p.id),
      name: String(p.name ?? ""),
      price: String(p.price?.description ?? p.price?.originalPrice ?? ""),
      collectionId: String(p.collection ?? ""),
      pdpUrl: absUrl(String(p.productPageUrl ?? "")),
      swatches: (p.swatchList ?? []).map((s: any) => String(cache[s.__ref]?.name ?? "")).filter(Boolean),
    }));
}

function gridProducts(entry: any): any[] {
  if (!entry) return [];
  const key = Object.keys(entry).find((k) => k.startsWith("products"));
  return key && Array.isArray(entry[key]) ? entry[key] : [];
}

export function parseSearchPage(html: string): AnfSearchProduct[] {
  if (isChallengePage(html)) throw new AnfParseError("got the bot-challenge page, not search results");
  const cache = readApolloState(html, SEARCH_STATE_KEY).CACHE;
  return parseProductGrid(cache, gridProducts(rootQueryEntry(cache, "searchResults(")));
}

export function parseCategoryMeta(html: string): { products: AnfSearchProduct[]; totalPages: number; totalCount: number } {
  if (isChallengePage(html)) throw new AnfParseError("got the bot-challenge page, not the category");
  const cache = readApolloState(html, CATEGORY_STATE_KEY).CACHE;
  const cat = rootQueryEntry(cache, "category(");
  return {
    products: parseProductGrid(cache, gridProducts(cat)),
    totalPages: Number(cat?.pagination?.totalPages ?? 1),
    totalCount: Number(cat?.productTotalCount ?? 0),
  };
}

export function parseCategoryPage(html: string): AnfSearchProduct[] {
  if (isChallengePage(html)) throw new AnfParseError("got the bot-challenge page, not the category");
  const cache = readApolloState(html, CATEGORY_STATE_KEY).CACHE;
  return parseProductGrid(cache, gridProducts(rootQueryEntry(cache, "category(")));
}

// ── Matching ──────────────────────────────────────────────────────────────────

const SIZE_ALIASES: Record<string, string> = {
  "x-small": "XS", xsmall: "XS", "extra small": "XS",
  small: "S", medium: "M", med: "M", large: "L", lg: "L",
  "x-large": "XL", xlarge: "XL", "extra large": "XL",
  "xx-large": "XXL", xxlarge: "XXL", "2xl": "XXL",
};

export function normalizeSize(input: string): string {
  const t = input.trim().toLowerCase();
  return SIZE_ALIASES[t] ?? input.trim().toUpperCase();
}

export function normalizeLength(input: string): string {
  const t = input.trim().toLowerCase();
  return t.charAt(0).toUpperCase() + t.slice(1);
}

// What a watch covers: its exact SKUs when picked, otherwise colorway + size/length filters
// (an "All sizes" watch has no shortSkus and empty filters, so new sizes are covered too).
export function watchCovers(sku: AnfSku, watch: { productId: string; shortSkus?: string[]; sizes: string[]; lengths: string[] }): boolean {
  if (watch.shortSkus && watch.shortSkus.length > 0) return watch.shortSkus.includes(sku.shortSku);
  return skuMatches(sku, watch.productId, watch.sizes, watch.lengths);
}

export function skuMatches(sku: AnfSku, productId: string, sizes: string[], lengths: string[]): boolean {
  if (sku.productId !== productId) return false;
  if (sizes.length > 0 && !sizes.map(normalizeSize).includes(sku.size.toUpperCase())) return false;
  if (lengths.length > 0) {
    if (!sku.length) return false;
    if (!lengths.map(normalizeLength).includes(normalizeLength(sku.length))) return false;
  }
  return true;
}

// A natural-looking per-request URL variant: A&F's own grid links carry
// gridProductPosition=<1..N>, so varying it yields distinct CDN cache keys without the
// obvious scraper tell of a random "?_=123" parameter.
export function withGridPosition(url: string, position = 1 + Math.floor(Math.random() * 90)): string {
  const u = new URL(url);
  u.searchParams.set("pagefm", "navigation-grid");
  u.searchParams.set("prodvm", "navigation-grid");
  u.searchParams.set("gridProductPosition", String(position));
  return u.toString();
}
