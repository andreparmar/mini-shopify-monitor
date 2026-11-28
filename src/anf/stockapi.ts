// Fast path for online stock: A&F's own CollectionSpecific GraphQL query (the one their
// product page / Quick View uses), POSTed straight to the product BFF.
//
// Measured live 2026-11-28 against the product page: same 36 SKUs, identical counts,
// 7 KB vs 630 KB, ~160 ms vs ~650 ms — and as a POST it is not served from the CDN's page
// cache, so it is always current.

import type { AnfClient } from "./http";
import { AnfParseError, parseCollectionSkus } from "./parse";
import type { AnfSku } from "./types";

const PRODUCT_BFF =
  "/api/bff/product?storeId=10051&catalogId=10901&langId=-1&brand=anf&store=a-us&country=US&urlRoot=/shop/us&currency=USD";

// Only what the monitor needs: sizes (for labels), every SKU's stock, and prices.
export const COLLECTION_STOCK_QUERY = `query CollectionSpecific($collectionId: String!, $productId: String!, $categoryId: String, $faceout: String) {
  collection(collectionId: $collectionId, productId: $productId, faceout: $faceout, categoryId: $categoryId) {
    collectionApiSuccess
    collection {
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

// Validates an API reply. Anything incomplete throws, so the caller falls back to the
// product page rather than ever reading a bad reply as "sold out" or "item gone".
export function parseCollectionStockResponse(json: any): AnfSku[] {
  if (json?.errors?.length) throw new AnfParseError(`stock API error: ${json.errors[0]?.message ?? "unknown"}`);
  const res = json?.data?.collection;
  if (!res || res.collectionApiSuccess === false) throw new AnfParseError("stock API reported collectionApiSuccess=false");
  const skus = parseCollectionSkus(res.collection);
  if (skus.length === 0) throw new AnfParseError("stock API returned no SKUs");
  return skus;
}

export async function fetchCollectionStock(
  client: AnfClient,
  collectionId: string,
  productId: string,
  refererPdpUrl: string
): Promise<AnfSku[]> {
  const json = await client.postGraphql(
    PRODUCT_BFF,
    {
      operationName: "CollectionSpecific",
      variables: { collectionId, productId, faceout: "model" },
      query: COLLECTION_STOCK_QUERY,
    },
    refererPdpUrl,
    { module: "pdp", view: "pdp", target: "product-mfe", mode: "page" }
  );
  return parseCollectionStockResponse(json);
}
