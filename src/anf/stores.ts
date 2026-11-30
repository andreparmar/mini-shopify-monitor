// A&F store inventory — the site's own GraphQL query, captured verbatim from a real
// "check store availability" session (2026-11-28). Unlike the product page (CDN-cached
// up to an hour), this answers live: each result carries availabilityDateTime = the
// moment of the request, and an exact per-store unit count.

import type { AnfClient } from "./http";

export const STORE_LOCATOR_QUERY = "query StoreLocatorSearch($latitude: Float!, $longitude: Float!, $radius: Int, $radiusUOM: String, $shortSku: [String], $maxItems: Int, $brand: String, $country: String) {\n  storeLocatorSearch(\n    latitude: $latitude\n    longitude: $longitude\n    radius: $radius\n    radiusUOM: $radiusUOM\n    shortSku: $shortSku\n    maxItems: $maxItems\n    brand: $brand\n    country: $country\n  ) {\n    stores {\n      id\n      storeNumber\n      name\n      brand\n      storeBrand\n      storeBrandLogo\n      address {\n        street\n        city\n        state\n        province\n        postalCode\n        country\n        __typename\n      }\n      distance\n      distanceUOM\n      phone\n      geoPosition {\n        latitude\n        longitude\n        __typename\n      }\n      operatingHours {\n        dayOfWeek\n        openHours\n        closeHours\n        sortSeq\n        __typename\n      }\n      specialMessages\n      shopByLinks {\n        textKey\n        url\n        __typename\n      }\n      storeMessage\n      mapAndHoursUrl\n      inventoryAvailability {\n        unitOfMeasure\n        availableQuantity\n        sku\n        inventoryStatus\n        storeNumber\n        availabilityDateTime\n        availabilityDateTimeFmt\n        __typename\n      }\n      displayFisMessage\n      displayPopinsMessage\n      textAttributes {\n        viewStoreHoursLabel {\n          key\n          value\n          __typename\n        }\n        shopThisStoreLabel {\n          key\n          value\n          __typename\n        }\n        selectStoreLabel {\n          key\n          value\n          __typename\n        }\n        __typename\n      }\n      __typename\n    }\n    searchMetadata {\n      totalResults\n      radius\n      radiusUOM\n      searchCenter {\n        latitude\n        longitude\n        __typename\n      }\n      __typename\n    }\n    __typename\n  }\n}";

export interface AnfStoreStock {
  storeNumber: string;
  name: string;
  city: string;
  state: string;
  distanceMiles: number;
  phone?: string | null; // "813-681-8895" — for the alert's "Call" button
  stock: Array<{ shortSku: string; quantity: number; status: string; asOf: string }>;
}

export interface StoreSearchInput {
  latitude: number;
  longitude: number;
  shortSkus: string[];
  radiusMiles?: number; // site default 75
  maxItems?: number; // default 50 (the site uses 10)
}

// "813-681-8895" → "tel:+18136818895" (US numbers); null when it isn't a usable number.
export function telLink(phone: string | null | undefined): string | null {
  const digits = String(phone ?? "").replace(/\D/g, "");
  if (digits.length === 10) return `tel:+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `tel:+${digits}`;
  return null;
}

export function parseStoreLocatorResponse(json: any): AnfStoreStock[] {
  const stores = json?.data?.storeLocatorSearch?.stores;
  if (!Array.isArray(stores)) {
    const err = json?.errors?.[0]?.message;
    throw new Error(`store search returned no store list${err ? `: ${err}` : ""}`);
  }
  return stores.map((s: any) => ({
    storeNumber: String(s.storeNumber ?? s.id),
    name: String(s.name ?? ""),
    city: String(s.address?.city ?? ""),
    state: String(s.address?.state ?? ""),
    distanceMiles: Number(s.distance ?? 0),
    phone: s.phone ? String(s.phone) : null,
    stock: (s.inventoryAvailability ?? []).map((i: any) => ({
      shortSku: String(i.sku),
      quantity: Number(i.availableQuantity ?? 0),
      status: String(i.inventoryStatus ?? ""),
      asOf: String(i.availabilityDateTime ?? ""),
    })),
  }));
}

export async function searchStoreStock(
  client: AnfClient,
  input: StoreSearchInput,
  refererPdpUrl: string
): Promise<AnfStoreStock[]> {
  const json = await client.postGraphql(
    "/api/bff/fulfillment",
    {
      operationName: "StoreLocatorSearch",
      variables: {
        latitude: input.latitude,
        longitude: input.longitude,
        radius: input.radiusMiles ?? 75,
        radiusUOM: "SMI",
        // The site asks for 10, but the reply is "the N nearest", so a bigger radius could
        // push a picked store off the list. 50 covers any radius (verified accepted live).
        maxItems: input.maxItems ?? 50,
        shortSku: input.shortSkus,
        brand: "ANF",
        country: "US",
      },
      query: STORE_LOCATOR_QUERY,
    },
    refererPdpUrl,
    { module: "store-card", view: "store-card", target: "omni-store-locator-mfe", mode: "widget" }
  );
  return parseStoreLocatorResponse(json);
}
