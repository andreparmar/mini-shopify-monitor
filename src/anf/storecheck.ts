// Live store-stock probe for your A&F watches.
//
//   npm run anf-stores -- <zip | lat,lng> [radiusMiles]
//
// Loads the first watch's product page (normal session, resolves its SKUs), then makes ONE
// StoreLocatorSearch call for those SKUs plus a CONTROL SKU known to be stocked in stores
// (Classic Essential Tee, L Regular, black). If the control comes back with stores, the API
// works for us — so whatever it reports for your item is real, not a blocked/empty reply.

import { loadConfig } from "../config";
import { AnfClient } from "./http";
import { parsePdp, skuMatches } from "./parse";
import { searchStoreStock } from "./stores";

export const CONTROL_SKU = "665162274";
export const CONTROL_PDP_URL = "https://www.abercrombie.com/shop/us/p/classic-essential-tee-61737319?seq=01";

export async function geocode(location: string): Promise<{ latitude: number; longitude: number; label: string }> {
  const ll = location.match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/);
  if (ll) return { latitude: Number(ll[1]), longitude: Number(ll[2]), label: location };
  if (!/^\d{5}$/.test(location)) throw new Error("location must be a 5-digit US zip or 'lat,lng'");
  const res = await fetch(`https://api.zippopotam.us/us/${location}`);
  if (!res.ok) throw new Error(`could not geocode zip ${location} (HTTP ${res.status})`);
  const place = ((await res.json()) as any).places?.[0];
  return {
    latitude: Number(place.latitude),
    longitude: Number(place.longitude),
    label: `${location} (${place["place name"]}, ${place["state abbreviation"]})`,
  };
}

async function main() {
  const [location, radiusArg] = process.argv.slice(2);
  if (!location) {
    console.error("usage: npm run anf-stores -- <zip | lat,lng> [radiusMiles]");
    process.exit(2);
  }
  const watch = loadConfig().anf?.watches[0];
  if (!watch) throw new Error("no A&F watch in config.json");

  const where = await geocode(location);
  console.log(`Location: ${where.label}  radius ${radiusArg ?? 75} mi`);

  const client = new AnfClient();
  const col = parsePdp((await client.getPage(watch.pdpUrl)).html);
  const watched = col.skus.filter((s) => skuMatches(s, watch.productId, watch.sizes, watch.lengths));
  const labels = new Map<string, string>(watched.map((s) => [s.shortSku, `${watch.name} ${s.label}`]));
  labels.set(CONTROL_SKU, "CONTROL Classic Essential Tee L X Regular");
  console.log(`Watched SKUs: ${watched.map((s) => `${s.shortSku} (${s.label}, online ${s.available ? s.inventory : "sold out"})`).join(", ")}`);

  await new Promise((r) => setTimeout(r, 2500 + Math.random() * 2000)); // human-ish pause before the store lookup

  const stores = await searchStoreStock(
    client,
    {
      latitude: where.latitude,
      longitude: where.longitude,
      radiusMiles: radiusArg ? Number(radiusArg) : 75,
      shortSkus: [...watched.map((s) => s.shortSku), CONTROL_SKU],
    },
    watch.pdpUrl
  );

  console.log(`\n${stores.length} store(s) returned:\n`);
  for (const st of stores) {
    console.log(`  #${st.storeNumber}  ${st.name} — ${st.city}, ${st.state}  (${st.distanceMiles} mi)`);
    for (const sku of labels.keys()) {
      const hit = st.stock.find((x) => x.shortSku === sku);
      const qty = hit ? `${hit.quantity} (${hit.status})` : "not listed";
      console.log(`      ${labels.get(sku)!.padEnd(46)} ${qty}`);
    }
  }

  const controlSeen = stores.some((st) => st.stock.some((x) => x.shortSku === CONTROL_SKU));
  const itemSeen = stores.some((st) => st.stock.some((x) => x.shortSku !== CONTROL_SKU && x.quantity > 0));
  console.log();
  if (!controlSeen) {
    console.log("Verdict: control SKU missing — the API did not give us real store data (or no stores in range). Try a larger radius.");
  } else if (itemSeen) {
    console.log("Verdict: API works AND your item has store stock listed above — the website's 'not in stores' was wrong.");
  } else {
    console.log("Verdict: API works for us; your item truly has no units in these stores right now. Store watching is viable.");
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error("store check failed:", (err as Error).message);
    process.exit(1);
  });
}
