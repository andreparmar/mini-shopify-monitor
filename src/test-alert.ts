import fs from "fs";
import path from "path";
import { sendAnfRestockAlert, sendRestockAlert } from "./notifier";
import { parsePdp, watchCovers } from "./anf/parse";
import { loadDotEnv } from "./anf/discordtest";
import { AnfClient } from "./anf/http";
import { searchStoreStock } from "./anf/stores";
import { CONTROL_PDP_URL, CONTROL_SKU, geocode } from "./anf/storecheck";
import { printStockTable, sortSkus } from "./anf/show";
import { loadConfig } from "./config";
import { loadCheckoutDetailsFromEnv, resolveCartLinksConfig } from "./cartLinks";

async function main() {
  if (!process.env.NTFY_TOPIC) {
    console.error("Missing env var: NTFY_TOPIC");
    process.exit(1);
  }

  if (process.argv[2] === "anf") return sendAnfSample();
  if (process.argv[2] === "anf-store") return sendAnfStoreSample();

  const config = loadConfig();
  const storeName = process.argv[2];
  const store = storeName
    ? config.stores.find((s) => s.name === storeName)
    : config.stores[0];

  if (!store) {
    const names = config.stores.map((s) => s.name).join(", ");
    console.error(`Store '${storeName}' not found. Available: ${names}`);
    process.exit(1);
  }

  console.log(`Fetching live product from ${store.name} (${store.url})...`);

  const res = await fetch(`${store.url}/products.json?limit=250`, {
    headers: { "User-Agent": "Mozilla/5.0 (compatible; restock-monitor/1.0)" },
  });

  if (!res.ok) {
    console.error(`${store.name}: products.json returned ${res.status} — try again in a minute (Shopify throttled this request)`);
    process.exit(1);
  }

  const data = (await res.json()) as {
    products: Array<{
      title: string;
      handle: string;
      images: Array<{ src: string }>;
      variants: Array<{ id: number; title: string; price: string; available: boolean }>;
    }>;
  };

  const product = data.products[data.products.length - 1];
  const variant = product.variants[0];
  const imageUrl = product.images[0]?.src ?? "";

  const testVariant = {
    variantId: String(variant.id),
    available: true,
    productTitle: product.title,
    variantTitle: variant.title,
    price: variant.price,
    imageUrl,
    productUrl: `${store.url}/products/${product.handle}`,
    availableVariants: product.variants.filter((v) => v.available).length,
    totalVariants: product.variants.length,
  };

  const cartLinks = resolveCartLinksConfig(config, store);
  const checkoutDetails = loadCheckoutDetailsFromEnv();

  console.log(`Sending test alert for: ${testVariant.productTitle}`);
  console.log(`URL: ${testVariant.productUrl}`);
  console.log(`Image: ${testVariant.imageUrl}`);
  console.log(`Cart links mode: ${cartLinks.mode} (qty ${cartLinks.quantity})`);

  await sendRestockAlert(testVariant, cartLinks, store.url, checkoutDetails);
  console.log("Done — check your phone.");
}

// A&F preview: sends the real alert format for each configured watch.
//   npm run test-alert -- anf           live: fetches each watch's product page now
//   npm run test-alert -- anf offline   uses the recorded Home Alone page (no A&F request)
// Titles are prefixed "[TEST]" and stock is shown as it really is (sold out included).
async function sendAnfSample() {
  loadDotEnv();
  const offline = process.argv[3] === "offline";
  const anfCfg = offline ? undefined : loadConfig().anf;
  const watches = offline
    ? [{ name: "Home Alone Crew Sweatshirt", pdpUrl: "", productId: "63900086", sizes: ["L"], lengths: ["Regular"] }]
    : anfCfg?.watches ?? [];
  if (watches.length === 0) {
    console.error("No A&F watches in config.json — add one with: python3 cli.py → A&F watches");
    process.exit(1);
  }

  const client = new AnfClient();
  for (const w of watches) {
    const html = offline
      ? fs.readFileSync(path.join(__dirname, "..", "test", "fixtures", "anf-pdp-nyc-taxi.html"), "utf-8")
      : await client.getHtml(w.pdpUrl);
    const col = parsePdp(html);
    const colorway = col.colorways.find((c) => c.productId === w.productId);
    const skus = col.skus.filter((s) => watchCovers(s, w));
    if (!colorway || skus.length === 0) {
      console.error(`✗ ${w.name}: no matching size/length found on the page`);
      continue;
    }
    console.log(`Sending ${offline ? "offline" : "live"} test alert: ${colorway.name} — ${skus.map((s) => `${s.label}: ${s.available ? s.inventory : "sold out"}`).join(", ")}`);
    console.log(`  image: ${colorway.imageUrl}`);
    console.log(`  link:  ${colorway.pdpUrl}`);
    const allSkus = col.skus.filter((s) => s.productId === w.productId);
    const discord = w.discord?.length
      ? { labels: w.discord, username: anfCfg?.discordUsername, avatarUrl: anfCfg?.discordAvatarUrl, allSkus }
      : undefined;
    if (discord) console.log(`  discord: ${w.discord!.map((d) => `DISCORD_WEBHOOK_${d}`).join(", ")}`);
    await sendAnfRestockAlert(colorway, skus, false, "[TEST] ", undefined, discord);
  }
  console.log("Done — check your phone.");
}

// Online + in-store test, all live — every size × length of the colorway:
//   npm run test-alert -- anf-store <zip | lat,lng> [pdpUrl shortSku|productId] [radiusMiles]
// Prints the full stock table (online + each nearby store) and sends one notification
// with all sizes. Defaults to the Classic Essential Tee (stocked online and in stores).
async function sendAnfStoreSample() {
  const [, , , location, a, b, c] = process.argv;
  if (!location) {
    console.error("usage: npm run test-alert -- anf-store <zip | lat,lng> [pdpUrl shortSku|productId] [radiusMiles]");
    process.exit(2);
  }
  const custom = a?.startsWith("http");
  const pdpUrl = custom ? a : CONTROL_PDP_URL;
  const id = custom ? b : CONTROL_SKU;
  const radius = Number((custom ? c : a) ?? 75);

  const where = await geocode(location);
  const client = new AnfClient();
  const page = await client.getPage(pdpUrl);
  const col = parsePdp(page.html);
  // Accept either a size SKU (picks its colorway) or a colorway productId.
  const productId = col.skus.find((s) => s.shortSku === id)?.productId ?? id;
  const colorway = col.colorways.find((x) => x.productId === productId);
  const skus = sortSkus(col, col.skus.filter((s) => s.productId === productId));
  if (!colorway || skus.length === 0) throw new Error(`${id} is not a SKU or colorway on ${pdpUrl}`);

  await new Promise((r) => setTimeout(r, 2500 + Math.random() * 2000));
  const stores = await searchStoreStock(
    client,
    { latitude: where.latitude, longitude: where.longitude, radiusMiles: radius, shortSkus: skus.map((s) => s.shortSku) },
    pdpUrl
  );
  printStockTable(colorway, skus, stores, { ageSec: page.ageSec, xCache: page.xCache, where: where.label, radius });

  await sendAnfRestockAlert(colorway, skus, "RESTOCK", "[TEST] ", stores);
  console.log("\nDone — check your phone.");
}

main().catch((err) => {
  console.error("Test failed:", err?.message ?? err);
  if (err?.cause) {
    console.error("Cause:", err.cause);
  }
  process.exit(1);
});
