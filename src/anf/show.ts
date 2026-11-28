// Full stock table for one A&F colorway: every size, online + each nearby store.
//
//   npm run anf-show -- <zip | lat,lng> [pdpUrl productId] [radiusMiles]
//
// Defaults to the first A&F watch in config.json. One product-page load + one store call
// (the store query takes every size at once).

import { loadConfig } from "../config";
import { anfSizeName, anfStoreName } from "../notifier";
import { AnfClient } from "./http";
import { parsePdp } from "./parse";
import { geocode } from "./storecheck";
import { searchStoreStock, type AnfStoreStock } from "./stores";
import type { AnfCollection, AnfColorway, AnfSku } from "./types";

async function main() {
  const [location, a, b, c] = process.argv.slice(2);
  if (!location) {
    console.error("usage: npm run anf-show -- <zip | lat,lng> [pdpUrl productId] [radiusMiles]");
    process.exit(2);
  }
  const watch = loadConfig().anf?.watches[0];
  const custom = a?.startsWith("http");
  const pdpUrl = custom ? a : watch?.pdpUrl;
  const productId = custom ? b : watch?.productId;
  const radius = Number((custom ? c : a) ?? 75);
  if (!pdpUrl || !productId) throw new Error("no product given and no A&F watch in config.json");

  const where = await geocode(location);
  const client = new AnfClient();
  const page = await client.getPage(pdpUrl);
  const col = parsePdp(page.html);
  const cw = col.colorways.find((x) => x.productId === productId);
  const skus = col.skus.filter((s) => s.productId === productId);
  if (!cw || skus.length === 0) throw new Error(`colorway ${productId} not found on the page`);

  sortSkus(col, skus);

  await new Promise((r) => setTimeout(r, 2500 + Math.random() * 2000));
  const stores = await searchStoreStock(
    client,
    { latitude: where.latitude, longitude: where.longitude, radiusMiles: radius, shortSkus: skus.map((s) => s.shortSku) },
    pdpUrl
  );
  printStockTable(cw, skus, stores, { ageSec: page.ageSec, xCache: page.xCache, where: where.label, radius });
}

// Order sizes the way the site does (XS..XXL, Regular before Tall).
export function sortSkus(col: AnfCollection, skus: AnfSku[]): AnfSku[] {
  const sizeRank = (s: string) => col.sizes.indexOf(s);
  const lenRank = (l: string | null) => (l ? col.lengths.indexOf(l) : 0);
  return skus.sort((x, y) => lenRank(x.length) - lenRank(y.length) || sizeRank(x.size) - sizeRank(y.size));
}

export function printStockTable(
  cw: AnfColorway,
  skus: AnfSku[],
  storesIn: AnfStoreStock[],
  meta: { ageSec: number | null; xCache: string | null; where: string; radius: number }
): void {
  const stores = [...storesIn].sort((x, y) => x.distanceMiles - y.distanceMiles);
  console.log(`\n${cw.name} — ${cw.color}${cw.hidden ? "  [HIDDEN on site]" : ""}`);
  console.log(`Item #${cw.kicId.replace(/^KIC_/, "")} · product ${cw.productId} · ${skus[0].price}${skus[0].memberPrice ? ` (member ${skus[0].memberPrice})` : ""}`);
  console.log(`Page age: ${meta.ageSec ?? "fresh"}${meta.ageSec !== null ? "s" : ""} (${meta.xCache ?? "?"}) · stores near ${meta.where}, ${meta.radius} mi\n`);

  const short = (name: string) => (name.length > 14 ? name.slice(0, 13) + "…" : name);
  const header = ["Size".padEnd(13), "SKU".padEnd(10), "Online".padEnd(9), ...stores.map((st) => short(anfStoreName(st)).padEnd(15))].join("");
  console.log(header);
  console.log("-".repeat(header.length));
  for (const s of skus) {
    const online = s.available ? (s.orderNote ?? String(s.inventory)) : "0";
    const cells = stores.map((st) => String(st.stock.find((x) => x.shortSku === s.shortSku)?.quantity ?? 0).padEnd(15));
    console.log([anfSizeName(s).padEnd(13), s.shortSku.padEnd(10), online.padEnd(9), ...cells].join(""));
  }
  console.log("\nStores:");
  for (const st of stores) console.log(`  #${st.storeNumber} ${anfStoreName(st)}, ${st.state} — ${st.distanceMiles} mi`);
  const asOf = stores.flatMap((st) => st.stock.map((x) => x.asOf)).find(Boolean);
  if (asOf) console.log(`\nStore stock as of ${asOf} (A&F server time)`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error("anf-show failed:", (err as Error).message);
    process.exit(1);
  });
}
