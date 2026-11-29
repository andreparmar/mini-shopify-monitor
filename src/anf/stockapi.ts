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
export const COLLECTION_STOCK_QUERY = `query CollectionSpecific($collectionId: String!, $productId: String!, $categoryId: String, $faceout: String) {
  collection(collectionId: $collectionId, productId: $productId, faceout: $faceout, categoryId: $categoryId) {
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
  }
}`;

// Validates an API reply. Anything incomplete throws, so the caller never reads a bad
// reply as "sold out" or "item gone".
function collectionFromResponse(json: any): any {
  if (json?.errors?.length) throw new AnfParseError(`stock API error: ${json.errors[0]?.message ?? "unknown"}`);
  const res = json?.data?.collection;
  if (!res || res.collectionApiSuccess === false) throw new AnfParseError("stock API reported collectionApiSuccess=false");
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
