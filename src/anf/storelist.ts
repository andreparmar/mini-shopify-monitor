// Lists A&F stores near a location, for the CLI store picker. Prints one JSON document.
//
//   ts-node src/anf/storelist.ts <zip | lat,lng> <radiusMiles> <pdpUrl> <shortSku,shortSku,...>
//
// The store API lists every store in range even at zero stock (verified live 2026-11-28),
// so querying with the watch's own SKUs returns the full store list plus current counts.

import { anfStoreName } from "../notifier";
import { AnfClient } from "./http";
import { geocode } from "./storecheck";
import { searchStoreStock } from "./stores";

async function main() {
  const [location, radiusArg, pdpUrl, skuArg] = process.argv.slice(2);
  if (!location || !pdpUrl || !skuArg) throw new Error("usage: storelist.ts <zip|lat,lng> <radius> <pdpUrl> <sku,sku>");
  const radiusMiles = Number(radiusArg) || 75;
  const shortSkus = skuArg.split(",").filter(Boolean);

  const where = await geocode(location);
  const client = new AnfClient();
  await client.getPage(pdpUrl); // normal page visit first, like a shopper opening the product
  await new Promise((r) => setTimeout(r, 1500 + Math.random() * 1500));
  const stores = await searchStoreStock(
    client,
    { latitude: where.latitude, longitude: where.longitude, radiusMiles, shortSkus, maxItems: 25 },
    pdpUrl
  );

  process.stdout.write(
    JSON.stringify({
      kind: "stores",
      location: { input: location, latitude: where.latitude, longitude: where.longitude, label: where.label },
      radiusMiles,
      stores: stores
        .sort((a, b) => a.distanceMiles - b.distanceMiles)
        .map((st) => ({
          storeNumber: st.storeNumber,
          name: anfStoreName(st),
          state: st.state,
          distanceMiles: st.distanceMiles,
          units: st.stock.filter((x) => shortSkus.includes(x.shortSku)).reduce((a, x) => a + x.quantity, 0),
        })),
    }) + "\n"
  );
}

main().catch((err) => {
  process.stdout.write(JSON.stringify({ kind: "error", error: (err as Error).message }) + "\n");
  process.exit(1);
});
