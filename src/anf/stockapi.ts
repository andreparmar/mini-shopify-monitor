// Fast path for online stock: A&F's own CollectionSpecific GraphQL query (the one their
// product page / Quick View uses), POSTed straight to the product BFF.
//
// Measured live 2026-11-28 against the product page: same 36 SKUs, identical counts,
// 7 KB vs 630 KB, ~160 ms vs ~650 ms — and as a POST it is not served from the CDN's page
// cache, so it is always current.

import type { AnfClient } from "./http";
import { AnfParseError, buildCollection, parseCollectionSkus, type HiddenColorwayLookup } from "./parse";
import type { AnfCollection, AnfSku } from "./types";

const PRODUCT_BFF =
  "/api/bff/product?storeId=10051&catalogId=10901&langId=-1&brand=anf&store=a-us&country=US&urlRoot=/shop/us&currency=USD";

// Everything the monitor needs, so the server never has to load the product page:
// sizes (for labels), every SKU's stock + price, and the visible colorways' names, colors,
// photos and item numbers. (Hidden colorways aren't in products[]; their details come
// from the watch — the CLI saves them when you add it.)
const COLLECTION_SELECTION = `{
    collectionApiSuccess
    collection {
      primarySizeGroupHeading
      secondarySizeGroupHeading
      products {
        productId productName swatchName colorFamily kicId gender
        webItemNumber storeItemNumber productPageUrl
        imageSet { prod { largeMainImageSrc } model { largeMainImageSrc } }
      }
      primarySizeArray { value label sizeText }
      secondarySizeArray { value label sizeText }
      skus {
        inventory
        inventoryStatus
        productId
        shortSku
        sizePrimary
        sizeSecondary
        fullSizeLabel
        preOrderEligible
        prices {
          list { discountPrice discountText originalPrice description }
          member { discountText originalPrice description }
        }
      }
    }
  }`;

export const COLLECTION_STOCK_QUERY = `query CollectionSpecific($collectionId: String!, $productId: String!, $categoryId: String, $faceout: String) {
  collection(collectionId: $collectionId, productId: $productId, faceout: $faceout, categoryId: $categoryId) ${COLLECTION_SELECTION}
}`;

// Every watched collection in ONE request (GraphQL aliases c0, c1, …): one request per
// check no matter how many watches, so adding watches never adds load on A&F (or risk
// to the IP). Verified live 2026-11-29: two collections in one reply, ~300 ms. Capped per
// request so a single query never gets unusually large.
export const BATCH_MAX = 8;

export function buildBatchQuery(items: Array<{ collectionId: string; productId: string }>): { query: string; variables: Record<string, string> } {
  const variables: Record<string, string> = { faceout: "model" };
  const decl: string[] = [];
  const fields: string[] = [];
  items.forEach((it, i) => {
    decl.push(`$c${i}: String!, $p${i}: String!`);
    variables[`c${i}`] = it.collectionId;
    variables[`p${i}`] = it.productId;
    fields.push(`  c${i}: collection(collectionId: $c${i}, productId: $p${i}, faceout: $faceout) ${COLLECTION_SELECTION}`);
  });
  return { query: `query CollectionSpecific(${decl.join(", ")}, $faceout: String) {\n${fields.join("\n")}\n}`, variables };
}

export interface BatchItem {
  key: string;
  collectionId: string;
  productId: string;
  hidden: HiddenColorwayLookup;
}

// One result per item: the collection, or that item's own error (the others still count).
// Throws only when the whole request failed — a block, or no usable reply at all.
export function parseBatchResponse(json: any, items: BatchItem[]): Map<string, { col?: AnfCollection; err?: Error }> {
  if (!json?.data || typeof json.data !== "object") {
    throw new AnfParseError(`combined stock reply had no data${json?.errors?.length ? `: ${json.errors[0]?.message}` : ""}`);
  }
  const out = new Map<string, { col?: AnfCollection; err?: Error }>();
  items.forEach((it, i) => {
    const alias = `c${i}`;
    const errors = (json.errors ?? []).filter((e: any) => Array.isArray(e?.path) && e.path[0] === alias);
    try {
      out.set(it.key, { col: buildCollection(collectionFromResponse({ data: { collection: json.data[alias] }, errors }), it.collectionId, it.productId, it.hidden) });
    } catch (err) {
      out.set(it.key, { err: err as Error });
    }
  });
  return out;
}

export async function fetchCollectionsBatch(client: AnfClient, items: BatchItem[], refererPdpUrl: string): Promise<Map<string, { col?: AnfCollection; err?: Error }>> {
  const { query, variables } = buildBatchQuery(items);
  const json = await client.postGraphql(
    PRODUCT_BFF,
    { operationName: "CollectionSpecific", variables, query },
    refererPdpUrl,
    { module: "pdp", view: "pdp", target: "product-mfe", mode: "page" }
  );
  return parseBatchResponse(json, items);
}

// A&F answered, but has no such product group (collectionApiSuccess=false): the group was
// retired or the product was moved to another one. The monitor looks the product up again.
export class AnfCollectionGoneError extends AnfParseError {}

// Validates an API reply. Anything incomplete throws, so the caller never reads a bad
// reply as "sold out" or "item gone".
function collectionFromResponse(json: any): any {
  if (json?.errors?.length) throw new AnfParseError(`stock API error: ${json.errors[0]?.message ?? "unknown"}`);
  const res = json?.data?.collection;
  if (!res || res.collectionApiSuccess === false) throw new AnfCollectionGoneError("stock API reported collectionApiSuccess=false");
  if (!res.collection || !Array.isArray(res.collection.skus) || res.collection.skus.length === 0) {
    throw new AnfParseError("stock API returned no SKUs");
  }
  return res.collection;
}

export function parseCollectionStockResponse(json: any): AnfSku[] {
  return parseCollectionSkus(collectionFromResponse(json));
}

export function parseCollectionResponse(json: any, collectionId: string, productId: string, hidden: HiddenColorwayLookup): AnfCollection {
  return buildCollection(collectionFromResponse(json), collectionId, productId, hidden);
}

async function postCollection(client: AnfClient, collectionId: string, productId: string, refererPdpUrl: string): Promise<any> {
  return client.postGraphql(
    PRODUCT_BFF,
    {
      operationName: "CollectionSpecific",
      variables: { collectionId, productId, faceout: "model" },
      query: COLLECTION_STOCK_QUERY,
    },
    refererPdpUrl,
    { module: "pdp", view: "pdp", target: "product-mfe", mode: "page" }
  );
}

export async function fetchCollectionStock(
  client: AnfClient,
  collectionId: string,
  productId: string,
  refererPdpUrl: string
): Promise<AnfSku[]> {
  return parseCollectionStockResponse(await postCollection(client, collectionId, productId, refererPdpUrl));
}

// The whole collection (stock + names/photos) from the API alone — no product page.
export async function fetchCollection(
  client: AnfClient,
  collectionId: string,
  productId: string,
  refererPdpUrl: string,
  hidden: HiddenColorwayLookup
): Promise<AnfCollection> {
  return parseCollectionResponse(await postCollection(client, collectionId, productId, refererPdpUrl), collectionId, productId, hidden);
}
