// Keyword watch: finds a product if A&F (re)lists it as a NEW product / under new SKUs.
//
// Every few minutes, one call to A&F's own search query (the catalog service's
// `searchResults`, sorted newest — the API works from the server even where the search
// PAGE is bot-challenged; verified live 2026-12-04). A listing whose name contains every
// keyword phrase (kids' items skipped unless asked) and that isn't already watched is a
// "new listing": it's announced once and then watched like any other item, for the same
// sizes as the watch that owns the keywords.

import type { AnfClient } from "./http";
import { AnfParseError } from "./parse";
import type { AnfCollection, AnfKeywordWatch, AnfSku, AnfWatch } from "./types";

const CATALOG_BFF =
  "/api/bff/catalog?catalogId=10901&storeId=10051&langId=-1&brand=anf&store=a-us&currency=USD&country=US&urlRoot=/shop/us&storePreview=false&aemContentAuthoring=0";
const ORIGIN = "https://www.abercrombie.com";

export interface SearchListing {
  productId: string;
  name: string;
  collectionId: string;
  kicId: string;
  pdpUrl: string; // absolute
  kids: boolean;
}

// Same arguments the search page sends (from its embedded state), newest first so a fresh
// listing is always in the first page of results.
export function buildSearchQuery(term: string, rows = 90): string {
  return `query SearchResults { searchResults(countryFulfillmentStore: "", departmentId: "", facet: [], filter: "", initialSearchTerm: "", productId: "", rows: ${JSON.stringify(String(rows))}, searchTerm: ${JSON.stringify(term)}, sort: "newest", start: "0") { productTotalCount products { id name collection kic productPageUrl } } }`;
}

export function parseSearchResponse(json: any): SearchListing[] {
  const res = json?.data?.searchResults;
  if (!res || !Array.isArray(res.products)) {
    throw new AnfParseError(`search reply had no product list${json?.errors?.length ? `: ${json.errors[0]?.message}` : ""}`);
  }
  return res.products
    .filter((p: any) => p?.id && p?.collection && p?.productPageUrl)
    .map((p: any) => {
      const url = String(p.productPageUrl);
      return {
        productId: String(p.id),
        name: String(p.name ?? "").replace(/\s+/g, " ").trim(),
        collectionId: String(p.collection),
        kicId: String(p.kic ?? ""),
        pdpUrl: url.startsWith("http") ? url : `${ORIGIN}${url}`,
        kids: /\/kids\//i.test(url),
      };
    });
}

export async function searchListings(client: AnfClient, term: string): Promise<SearchListing[]> {
  const json = await client.postJson(
    CATALOG_BFF,
    { operationName: "SearchResults", variables: {}, query: buildSearchQuery(term) },
    `${ORIGIN}/shop/us/search?searchTerm=${encodeURIComponent(term)}`,
    "SearchResults"
  );
  return parseSearchResponse(json);
}

// Every phrase must appear in the name (case-insensitive, spacing-insensitive).
export function matchesKeywords(listing: SearchListing, kw: AnfKeywordWatch): boolean {
  if (listing.kids && !kw.includeKids) return false;
  const name = listing.name.toLowerCase().replace(/\s+/g, " ");
  const phrases = kw.nameIncludes?.length ? kw.nameIncludes : [kw.search];
  return phrases.every((p) => name.includes(p.toLowerCase().replace(/\s+/g, " ").trim()));
}

const titleCase = (s: string) => s.replace(/\b([a-z])/g, (m) => m.toUpperCase());

// A watch for a newly found listing: same sizes as the owning watch. Exact SKUs are picked
// from the new product's own sizes — matching the length too when the product has lengths.
export function watchForListing(parent: AnfWatch, listing: SearchListing, col: AnfCollection, autoCart: boolean): { watch: AnfWatch; skus: AnfSku[] } {
  const cw = col.colorways.find((c) => c.productId === listing.productId);
  const own = col.skus.filter((s) => s.productId === listing.productId);
  const sizes = parent.sizes.map((s) => s.toUpperCase());
  const lengths = parent.lengths;
  const hasLengths = own.some((s) => s.length);
  const skus = own.filter(
    (s) => (sizes.length === 0 || sizes.includes(s.size.toUpperCase())) && (!hasLengths || lengths.length === 0 || (s.length !== null && lengths.includes(s.length)))
  );
  const watch: AnfWatch = {
    name: titleCase(cw?.name || listing.name),
    pdpUrl: listing.pdpUrl,
    productId: listing.productId,
    collectionId: listing.collectionId,
    sizes: parent.sizes,
    lengths: hasLengths ? parent.lengths : [],
    ...(skus.length ? { shortSkus: skus.map((s) => s.shortSku), sizeLabels: skus.map((s) => (s.length ? `${s.size} ${s.length}` : s.size)) } : {}),
    color: cw?.color,
    kicId: cw?.kicId || listing.kicId,
    imageUrl: cw?.imageUrl,
    discord: parent.discord,
    ...(parent.stores ? { stores: parent.stores } : {}), // same stores as the watch that found it
    autoCart,
    ...(parent.stockChanges === false ? { stockChanges: false } : {}),
    ...(parent.phone === false ? { phone: false } : {}),
    foundBy: parent.name,
  };
  return { watch, skus };
}
