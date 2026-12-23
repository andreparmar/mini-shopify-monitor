import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import { isChallengePage, normalizeSize, parseCategoryMeta, parsePdp, parseSearchPage, skuMatches, withGridPosition } from "./parse";
import { backoffMs, evaluateStores, evaluateWatch, readStoreLocation } from "./monitor";
import { Pacer, paceRange } from "./monitor";
import { buildSnapshotEmbed, dueSlot, zonedClock } from "./stats";
import { anfAppLink, anfTopic, buildAnfDiscordPayload, buildAnfPriceLine, buildAnfRestockMessage, discordWebhookFor } from "../notifier";
import { parseStoreLocatorResponse } from "./stores";
import { parseCollectionStockResponse } from "./stockapi";
import type { AnfSku, AnfStateMap, AnfWatch } from "./types";

// Fixtures are trimmed from a real recorded browsing session (2026-11-28).
const FIXTURES = path.join(__dirname, "..", "..", "test", "fixtures");
const fixture = (name: string) => fs.readFileSync(path.join(FIXTURES, name), "utf-8");

const HOME_ALONE = "63900086";

const homeAloneLargeRegular: AnfWatch = {
  name: "Home Alone Crew Sweatshirt",
  pdpUrl: "https://www.abercrombie.com/shop/us/p/nyc-taxi-crew-sweatshirt-63899391?seq=02",
  productId: HOME_ALONE,
  sizes: ["L"],
  lengths: ["Regular"],
};

test("parsePdp reads the whole collection, including the hidden sold-out colorway", () => {
  const col = parsePdp(fixture("anf-pdp-nyc-taxi.html"));
  assert.equal(col.collectionId, "718691");
  assert.deepEqual(col.sizes, ["XS", "S", "M", "L", "XL", "XXL"]);
  assert.deepEqual(col.lengths, ["Regular", "Tall"]);
  assert.equal(col.skus.length, 36);

  const homeAlone = col.colorways.find((c) => c.productId === HOME_ALONE);
  assert.ok(homeAlone, "hidden colorway must be surfaced");
  assert.equal(homeAlone.name, "Home Alone Crew Sweatshirt");
  assert.equal(homeAlone.hidden, true);
  assert.equal(homeAlone.kicId, "KIC_122-6782-01837-906");
  assert.equal(homeAlone.pdpUrl, "https://www.abercrombie.com/shop/us/p/nyc-taxi-crew-sweatshirt-63899391?seq=02");
  assert.equal(homeAlone.imageUrl, "https://img.abercrombie.com/is/image/anf/KIC_122-6782-01837-906_prod1.jpg?policy=product-large");

  const taxi = col.colorways.find((c) => c.productId === "63899994");
  assert.equal(taxi?.hidden, false);
  assert.equal(taxi?.storeItemNumber, "122-488-01850-178");
});

test("SKUs carry size, length and the real unit count", () => {
  const col = parsePdp(fixture("anf-pdp-nyc-taxi.html"));
  const lReg = col.skus.find((s) => s.shortSku === "669193115");
  assert.deepEqual(
    { size: lReg?.size, length: lReg?.length, inventory: lReg?.inventory, available: lReg?.available, price: lReg?.price },
    { size: "L", length: "Regular", inventory: 0, available: false, price: "$85" }
  );
  const taxiLReg = col.skus.find((s) => s.shortSku === "670452903");
  assert.equal(taxiLReg?.inventory, 319);
  assert.equal(taxiLReg?.available, true);
});

test("skuMatches filters by colorway, size aliases and length", () => {
  const col = parsePdp(fixture("anf-pdp-nyc-taxi.html"));
  const hits = col.skus.filter((s) => skuMatches(s, HOME_ALONE, ["large"], ["regular"]));
  assert.deepEqual(hits.map((s) => s.shortSku), ["669193115"]);

  const anyLength = col.skus.filter((s) => skuMatches(s, HOME_ALONE, ["L", "XL"], []));
  assert.equal(anyLength.length, 4); // L/XL × Regular/Tall

  const everything = col.skus.filter((s) => skuMatches(s, HOME_ALONE, [], []));
  assert.equal(everything.length, 10);
  assert.equal(normalizeSize("x-large"), "XL");
});

test("evaluateWatch: sold out → no alert", () => {
  const col = parsePdp(fixture("anf-pdp-nyc-taxi.html"));
  const ev = evaluateWatch(col, homeAloneLargeRegular, {});
  assert.equal(ev.matching.length, 1);
  assert.equal(ev.newlyAvailable.length, 0);
});

test("evaluateWatch: restock of a known-sold-out SKU fires a RESTOCK", () => {
  const col = parsePdp(fixture("anf-pdp-nyc-taxi.html"));
  const sku = col.skus.find((s) => s.shortSku === "669193115")!;
  sku.inventory = 42;
  sku.available = true;

  const state: AnfStateMap = { "669193115": { available: false, inventory: 0 } };
  const ev = evaluateWatch(col, homeAloneLargeRegular, state);
  assert.deepEqual(ev.newlyAvailable.map((s) => s.shortSku), ["669193115"]);
  assert.equal(ev.firstSighting, false);
  assert.equal(ev.colorway?.name, "Home Alone Crew Sweatshirt");

  // Already alerted (state says available) → no repeat alert.
  const again = evaluateWatch(col, homeAloneLargeRegular, { "669193115": { available: true, inventory: 42 } });
  assert.equal(again.newlyAvailable.length, 0);
});

test("evaluateWatch: in stock on first sight is flagged as a first sighting", () => {
  const col = parsePdp(fixture("anf-pdp-nyc-taxi.html"));
  const taxi: AnfWatch = { ...homeAloneLargeRegular, name: "NYC Taxi", productId: "63899994" };
  const ev = evaluateWatch(col, taxi, {});
  assert.equal(ev.newlyAvailable.length, 1);
  assert.equal(ev.firstSighting, true);
});

test("the Fastly challenge page is detected and never parsed as stock", () => {
  const html = fixture("anf-challenge.html");
  assert.equal(isChallengePage(html), true);
  assert.throws(() => parsePdp(html), /challenge/);
  // Real pages also load Fastly's sensor script — that alone must NOT read as a challenge.
  const realPage = fixture("anf-pdp-nyc-taxi.html");
  assert.ok(realPage.includes("/_fs-ch-"), "fixture must keep the real page's Fastly script tag");
  assert.equal(isChallengePage(realPage), false);
});

test("parseSearchPage lists products with their collection and PDP url", () => {
  const results = parseSearchPage(fixture("anf-search-home-alone.html"));
  assert.equal(results.length, 12);
  assert.equal(results[0].name, "NYC Taxi Crew Sweatshirt");
  assert.equal(results[0].collectionId, "718691");
  assert.match(results[0].pdpUrl, /^https:\/\/www\.abercrombie\.com\/shop\/us\/p\/nyc-taxi-crew-sweatshirt-63899391/);
});

test("restock message (Clean list): sizes, color, price, online, image, link + buttons", () => {
  const col = parsePdp(fixture("anf-pdp-nyc-taxi.html"));
  const colorway = col.colorways.find((c) => c.productId === HOME_ALONE)!;
  const lReg = { ...col.skus.find((s) => s.shortSku === "669193115")!, inventory: 42, available: true };

  const msg = buildAnfRestockMessage(colorway, [lReg], false);
  assert.equal(msg.title, "RESTOCK · Home Alone Crew Sweatshirt");
  assert.equal(msg.message, "L Regular · Black · $85\n\n🛒 Online — 42\n\n#122-6782-01837-906");
  assert.equal(msg.priority, 5);
  assert.equal(msg.click, anfAppLink(colorway));
  assert.deepEqual(msg.actions?.map((a) => a.label), ["A&F App", "View Product"]);
  assert.equal(msg.attach, "https://img.abercrombie.com/is/image/anf/KIC_122-6782-01837-906_prod1.jpg?policy=product-large");
  assert.equal(msg.filename, "home-alone-crew-sweatshirt.jpg");
  assert.equal(buildAnfRestockMessage(colorway, [lReg], true).title, "IN STOCK · Home Alone Crew Sweatshirt");
});

test("restock message with stores: total, per-store lines sorted by distance, zero-stock stores omitted", () => {
  const col = parsePdp(fixture("anf-pdp-nyc-taxi.html"));
  const colorway = col.colorways.find((c) => c.productId === HOME_ALONE)!;
  const sReg = col.skus.find((s) => s.productId === HOME_ALONE && s.size === "S" && s.length === "Regular")!;
  const stores = [
    { storeNumber: "12563", name: "Ellenton Premium Outlets", city: "Ellenton", state: "FL", distanceMiles: 45.51, stock: [{ shortSku: sReg.shortSku, quantity: 1, status: "Available", asOf: "" }] },
    { storeNumber: "11419", name: "The Mall At Millenia", city: "Orlando", state: "FL", distanceMiles: 47.68, stock: [{ shortSku: sReg.shortSku, quantity: 3, status: "Available", asOf: "" }] },
    { storeNumber: "10974", name: "Brandon Exchange", city: "Brandon", state: "FL", distanceMiles: 23.6, stock: [{ shortSku: sReg.shortSku, quantity: 0, status: "Unavailable", asOf: "" }] },
  ];
  const msg = buildAnfRestockMessage(colorway, [sReg], "IN STORE", "", stores);
  assert.equal(msg.title, "IN STORE · Home Alone Crew Sweatshirt");
  assert.equal(
    msg.message,
    [
      "S Regular · Black · $85",
      "",
      "🛒 Online — sold out",
      "🏬 In stores — 4 across 2",
      "   Ellenton Premium Outlets — 1 · 46 mi",
      "   Mall at Millenia, Orlando — 3 · 48 mi",
      "",
      "#122-6782-01837-906",
    ].join("\n")
  );
});

test("evaluateStores: alerts only on 0 → >0 at a watched store", () => {
  const col = parsePdp(fixture("anf-pdp-nyc-taxi.html"));
  const sReg = col.skus.find((s) => s.productId === HOME_ALONE && s.size === "S" && s.length === "Regular")!;
  const watch: AnfWatch = { ...homeAloneLargeRegular, shortSkus: [sReg.shortSku], stores: { radiusMiles: 75, storeNumbers: ["12563"] } };
  const results = [
    { storeNumber: "12563", name: "Ellenton", city: "Ellenton", state: "FL", distanceMiles: 45, stock: [{ shortSku: sReg.shortSku, quantity: 1, status: "Available", asOf: "" }] },
    { storeNumber: "11419", name: "Millenia", city: "Orlando", state: "FL", distanceMiles: 47, stock: [{ shortSku: sReg.shortSku, quantity: 5, status: "Available", asOf: "" }] },
  ];
  const first = evaluateStores(results, watch, [sReg], {});
  assert.deepEqual(first.newlyInStore.map((s) => s.shortSku), [sReg.shortSku]);
  assert.deepEqual(first.current, { [`12563:${sReg.shortSku}`]: 1 }); // unpicked store 11419 ignored
  assert.equal(evaluateStores(results, watch, [sReg], first.current).newlyInStore.length, 0); // no repeat
});

test("price line shows sale and member pricing when present", () => {
  const base = parsePdp(fixture("anf-pdp-nyc-taxi.html")).skus[0];
  assert.equal(buildAnfPriceLine({ ...base, price: "$85", originalPrice: null, memberPrice: null, memberLabel: null }), "$85");
  assert.equal(
    buildAnfPriceLine({ ...base, price: "$82.50", originalPrice: "$110", memberPrice: "$61.88", memberLabel: "Black Friday Price" }),
    "$82.50 (was $110) · Member $61.88 — Black Friday Price"
  );
});

test("backoff after failures: 2m → 4m → 8m → capped 15m, and honours Retry-After", () => {
  assert.equal(backoffMs(1, null), 120_000);
  assert.equal(backoffMs(2, null), 240_000);
  assert.equal(backoffMs(3, null), 480_000);
  assert.equal(backoffMs(9, null), 900_000);
  assert.equal(backoffMs(1, 1800), 1_800_000); // server asked for longer
});

test("withGridPosition keeps the product and seq, varies only A&F's own grid params", () => {
  const u = new URL(withGridPosition("https://www.abercrombie.com/shop/us/p/nyc-taxi-crew-sweatshirt-63899391?seq=02", 7));
  assert.equal(u.pathname, "/shop/us/p/nyc-taxi-crew-sweatshirt-63899391");
  assert.equal(u.searchParams.get("seq"), "02");
  assert.equal(u.searchParams.get("gridProductPosition"), "7");
});

test("every colorway image link ends in .jpg (so ntfy shows the photo inline)", () => {
  for (const c of parsePdp(fixture("anf-pdp-nyc-taxi.html")).colorways) {
    assert.match(new URL(c.imageUrl).pathname, /\.jpg$/, c.name);
  }
});

test("store search: live per-store unit counts parsed from the recorded StoreLocatorSearch reply", () => {
  const stores = parseStoreLocatorResponse(JSON.parse(fixture("anf-store-locator-sample.json")));
  assert.equal(stores.length, 5);
  assert.deepEqual(
    stores.map((s) => [s.storeNumber, s.name, s.stock[0]?.quantity]),
    [
      ["10974", "Brandon Exchange", 2],
      ["11409", "International Plaza", 38],
      ["11419", "The Mall At Millenia", 51],
      ["12563", "Ellenton Premium Outlets", 4],
      ["11638", "The Mall At University Town Center", 11],
    ]
  );
  assert.equal(stores[0].stock[0].shortSku, "665162274");
  assert.equal(stores[0].stock[0].asOf, "2026-11-28 14:31:13.904");
  assert.throws(() => parseStoreLocatorResponse({ errors: [{ message: "nope" }] }), /nope/);
});

test("multi-size message is a list: one size per line, sold-out sizes collapsed, per-store size lines", () => {
  const col = parsePdp(fixture("anf-pdp-nyc-taxi.html"));
  const colorway = col.colorways.find((c) => c.productId === HOME_ALONE)!;
  const order = (x: AnfSku) => col.lengths.indexOf(x.length ?? "") * 10 + col.sizes.indexOf(x.size);
  const skus = col.skus.filter((s) => s.productId === HOME_ALONE).sort((a, b) => order(a) - order(b))
    .map((s) => (s.shortSku === "669193115" ? { ...s, inventory: 42, available: true } : s));
  const sReg = skus.find((s) => s.size === "S" && s.length === "Regular")!;
  const stores = [{ storeNumber: "12563", name: "Ellenton Premium Outlets", city: "Ellenton", state: "FL", distanceMiles: 45.51, stock: [{ shortSku: sReg.shortSku, quantity: 1, status: "Available", asOf: "" }] }];

  assert.equal(
    buildAnfRestockMessage(colorway, skus, "RESTOCK", "", stores).message,
    [
      "Black · $85",
      "",
      "🛒 Online",
      "   L Regular — 42",
      "   Sold out: XS, S, M, XL, XXL Regular · M, L, XL, XXL Tall",
      "🏬 In stores — 1 across 1",
      "   Ellenton Premium Outlets · 46 mi",
      "      S Regular — 1",
      "",
      "#122-6782-01837-906",
    ].join("\n")
  );
  const allOut = skus.map((s) => ({ ...s, available: false, inventory: 0 }));
  assert.match(buildAnfRestockMessage(colorway, allOut, "RESTOCK").message, /🛒 Online — all sold out/);
});

test("store location comes from ANF_STORE_LOCATION (never config.json)", () => {
  assert.deepEqual(readStoreLocation({ ANF_STORE_LOCATION: "40.7128,-74.006", ANF_STORE_LOCATION_LABEL: "New York, NY" }), { latitude: 40.7128, longitude: -74.006, label: "New York, NY" });
  assert.equal(readStoreLocation({}), null);
  assert.equal(readStoreLocation({ ANF_STORE_LOCATION: "10001" }), null); // must be lat,lng
});

test("Discord embed follows the owner's template: author, linked title, large image, 3 stock fields, footer", () => {
  const col = parsePdp(fixture("anf-pdp-nyc-taxi.html"));
  const colorway = col.colorways.find((c) => c.productId === HOME_ALONE)!;
  const all = col.skus.filter((s) => s.productId === HOME_ALONE).map((s) =>
    s.shortSku === "669193115" ? { ...s, inventory: 280, available: true } : s
  );
  const lReg = all.find((s) => s.shortSku === "669193115")!;
  const xlReg = all.find((s) => s.size === "XL" && s.length === "Regular")!;
  const stores = [
    { storeNumber: "11419", name: "The Mall At Millenia", city: "Orlando", state: "FL", distanceMiles: 47.7, stock: [{ shortSku: xlReg.shortSku, quantity: 2, status: "Available", asOf: "" }] },
    { storeNumber: "10974", name: "Brandon Exchange", city: "Brandon", state: "FL", distanceMiles: 23.6, stock: [{ shortSku: lReg.shortSku, quantity: 6, status: "Available", asOf: "" }] },
  ];
  const p = buildAnfDiscordPayload(colorway, [lReg, xlReg], "RESTOCK", stores, { allSkus: all }, new Date("2026-11-28T17:00:00Z")) as any;
  const e = p.embeds[0];
  assert.equal(p.username, "Abercrombie & Fitch");
  assert.equal(e.author.name, "www.abercrombie.com");
  assert.equal(e.title, "Men's Home Alone Crew Sweatshirt");
  assert.equal(e.url, anfAppLink(colorway)); // opens the app on phones; Branch sends desktop to the web page
  assert.deepEqual(p.allowed_mentions, { parse: [] });
  assert.equal(e.image.url, colorway.imageUrl);
  assert.equal(e.thumbnail, undefined, "large image, not a thumbnail");
  assert.equal(e.description, "RESTOCK · Black · $85");
  assert.deepEqual(e.fields.map((f: any) => f.name), ["Online Stock", "Instore Stock", "Sizes in Stock"]);
  assert.equal(e.fields[0].value, `[L, Regular](${colorway.pdpUrl}) - 280 units\nSold out: XL Regular`);
  assert.equal(e.fields[1].value, "**Brandon Exchange** - L, Regular - 6 Available\n**Mall at Millenia, Orlando** - XL, Regular - 2 Available");
  assert.equal(e.fields[2].value, `[L, Regular](${colorway.pdpUrl})`);
  assert.equal(e.footer.text, "Abercrombie & Fitch Monitor · #122-6782-01837-906");
  assert.equal(e.timestamp, "2026-11-28T17:00:00.000Z");
});

test("Discord webhook URLs come only from env DISCORD_WEBHOOK_<LABEL>", () => {
  assert.equal(discordWebhookFor("HOME_ALONE", { DISCORD_WEBHOOK_HOME_ALONE: "https://discord.com/api/webhooks/1/x" }), "https://discord.com/api/webhooks/1/x");
  assert.equal(discordWebhookFor("HOME_ALONE", {}), undefined);
});

test("fast stock API: same SKUs, sizes, counts and prices as the product page", () => {
  const fromPage = parsePdp(fixture("anf-pdp-nyc-taxi.html")).skus;
  const fromApi = parseCollectionStockResponse(JSON.parse(fixture("anf-collection-api-nyc-taxi.json")));
  assert.equal(fromApi.length, 36);
  assert.deepEqual(fromApi, fromPage);
});

test("fast stock API: incomplete replies throw (so the monitor falls back to the page, never 'sold out')", () => {
  assert.throws(() => parseCollectionStockResponse({ errors: [{ message: "PersistedQueryNotFound" }] }), /PersistedQueryNotFound/);
  assert.throws(() => parseCollectionStockResponse({ data: { collection: { collectionApiSuccess: false } } }), /collectionApiSuccess=false/);
  assert.throws(() => parseCollectionStockResponse({ data: { collection: { collectionApiSuccess: true, collection: { skus: [] } } } }), /no SKUs/);
  assert.throws(() => parseCollectionStockResponse({}), /collectionApiSuccess=false|no skus/);
});

// ── Auto-cart (replies shaped exactly like the recorded signed-in session, IDs faked) ──

import { parseAddToBag, parseBag, parseLoginResponse, parseUserState, readAccountCredentials, AnfLoginRejectedError, AnfCartError } from "./account";
import { autoCart, type CartAccount } from "./monitor";
import { anfCartSucceeded, buildAnfCartLines } from "../notifier";

test("sign-in: success reads the account id; a rejection is a hard stop (never retried)", () => {
  const ok = [{ data: { login: { success: true, userId: "11111111111", isPasswordUpdateRequired: false, mfaRequiredForAssociates: false, errors: null } } }];
  assert.equal(parseLoginResponse(ok).userId, "11111111111");

  const bad = [{ data: { login: { success: false, userId: null, errors: [{ message: { key: "ERR_LOGON", value: "Email or password is incorrect" }, status: 401 }] } } }];
  assert.throws(() => parseLoginResponse(bad), (e: unknown) => e instanceof AnfLoginRejectedError && /incorrect/.test((e as Error).message));

  const reset = [{ data: { login: { success: true, userId: "1", isPasswordUpdateRequired: true, errors: null } } }];
  assert.throws(() => parseLoginResponse(reset), AnfLoginRejectedError);

  // A missing/garbled reply is NOT a rejection (could be a block) — it may be retried.
  assert.throws(() => parseLoginResponse({}), (e: unknown) => !(e instanceof AnfLoginRejectedError));
});

test("signed-in check: reads userState.isLoggedIn, and a reply without it throws (never 'signed in')", () => {
  assert.equal(parseUserState([{ data: { userState: { isLoggedIn: true } } }]), true);
  assert.equal(parseUserState([{ data: { userState: { isLoggedIn: false } } }]), false);
  assert.throws(() => parseUserState([{ data: {} }]));
});

test("bag: lines with sku, orderItemId, quantity; HTML entities in names decoded", () => {
  const lines = parseBag({
    data: { bagItems: { items: [
      { item: { productContent: { name: "5&quot; 3-Pack Boxer Briefs", size: "M", color: "Black", shortSku: "665496830", orderItemId: "1", quantity: 1 } } },
      { item: { productContent: { name: "Home Alone Crew Sweatshirt", size: "L", color: "Black", shortSku: "669193115", orderItemId: "2", quantity: 1 } } },
    ] } },
  });
  assert.equal(lines.length, 2);
  assert.equal(lines[0].name, '5" 3-Pack Boxer Briefs');
  assert.deepEqual(lines[1], { shortSku: "669193115", orderItemId: "2", quantity: 1, name: "Home Alone Crew Sweatshirt", size: "L", color: "Black", soldOut: false, productId: "", collectionId: "", kicId: "", price: null, originalPrice: null, finalSale: false });
  // Real reply 2026-11-29: A&F accepted adding Home Alone at 0 stock and badged the line Sold Out.
  const soldOut = parseBag({ data: { bagItems: { items: [
    { item: { headers: { badgeStatusMessage: { key: "CAT_SOLDOUT", value: "Sold Out" }, headerMessage: "soldOut" },
      productContent: { name: "Home Alone Crew Sweatshirt", size: "L", color: "Black", shortSku: "669193115", orderItemId: "2349814749", quantity: 1 } } },
    { item: { headers: { badgeStatusMessage: { key: "In Stock", value: "In Stock" }, headerMessage: null },
      productContent: { name: "Tee", size: "XL", color: "Black", shortSku: "665161706", orderItemId: "3", quantity: 1 } } },
  ] } } });
  assert.equal(soldOut[0].soldOut, true);
  assert.equal(soldOut[1].soldOut, false);
  assert.deepEqual(parseBag({ data: { bagItems: { items: [] } } }), []);
  assert.throws(() => parseBag({ data: {} }));
});

test("add to bag: success needs units actually added; refusals carry A&F's reason", () => {
  assert.equal(parseAddToBag([{ data: { addToBagRequest: { success: true, responseData: { cartUnitsAdded: 1, orderSubtotal: 85 }, errors: null } } }]).unitsAdded, 1);
  assert.throws(
    () => parseAddToBag([{ data: { addToBagRequest: { success: false, responseData: null, errors: [{ message: { key: "OOS", value: "This item is out of stock" } }] } } }]),
    (e: unknown) => e instanceof AnfCartError && /out of stock/.test((e as Error).message)
  );
  assert.throws(() => parseAddToBag([{ data: { addToBagRequest: { success: true, responseData: { cartUnitsAdded: 0 }, errors: null } } }]), AnfCartError);
});

test("account credentials come only from env ANF_EMAIL / ANF_PASSWORD", () => {
  assert.equal(readAccountCredentials({}), null);
  assert.equal(readAccountCredentials({ ANF_EMAIL: "a@b.c" }), null);
  assert.deepEqual(readAccountCredentials({ ANF_EMAIL: " a@b.c ", ANF_PASSWORD: "pw" }), { email: "a@b.c", password: "pw" });
});

const L = { shortSku: "669193115", size: "L", length: "Regular" } as AnfSku;
const XL = { shortSku: "672344033", size: "XL", length: "Regular" } as AnfSku;

test("autoCart: never throws, reports per-SKU outcomes, a missing account, or a timeout", async () => {
  const fake: CartAccount = { addToBag: async (skus) => skus.map((s) => (s === L.shortSku ? { shortSku: s, status: "added" as const, units: 1 } : { shortSku: s, status: "already" as const, units: 1 })) };
  assert.deepEqual(await autoCart(fake, "", [L, XL], "https://x"), {
    outcomes: [{ shortSku: L.shortSku, status: "added", units: 1 }, { shortSku: XL.shortSku, status: "already", units: 1 }],
  });

  assert.deepEqual(await autoCart(null, "ANF_EMAIL / ANF_PASSWORD aren't set on the server", [L], "https://x"), {
    outcomes: [], error: "ANF_EMAIL / ANF_PASSWORD aren't set on the server",
  });

  const boom: CartAccount = { addToBag: async () => { throw new Error("bot challenge served for addToBagRequest"); } };
  assert.match((await autoCart(boom, "", [L], "https://x")).error!, /bot challenge/);

  const slow: CartAccount = { addToBag: () => new Promise(() => {}) };
  assert.match((await autoCart(slow, "", [L], "https://x", 20)).error!, /didn't answer/);
});

test("restock alert with auto-cart: bag line first, title says IN YOUR BAG, tap opens the product in the A&F app", () => {
  const col = parsePdp(fixture("anf-pdp-nyc-taxi.html"));
  const colorway = col.colorways.find((c) => c.productId === HOME_ALONE)!;
  const skus = col.skus.filter((s) => s.productId === HOME_ALONE && s.length === "Regular" && (s.size === "L" || s.size === "XL"));
  const cart = { outcomes: [
    { shortSku: skus[0].shortSku, status: "added" as const, units: 1 },
    { shortSku: skus[1].shortSku, status: "failed" as const, reason: "A&F refused the add: out of stock" },
  ] };
  const msg = buildAnfRestockMessage(colorway, skus, "RESTOCK", "", undefined, cart);
  assert.match(msg.title, /^🛍️ IN YOUR BAG · RESTOCK · Home Alone/);
  // Tap = A&F's app link (opens the app on this colorway; web page as the fallback).
  assert.equal(msg.click, anfAppLink(colorway));
  assert.match(msg.click!, /^https:\/\/abercrombie\.app\.link\?\$deeplink_path=/);
  assert.deepEqual(msg.actions!.map((a) => a.label), ["A&F App", "View Product"]);
  assert.equal(msg.actions![0].url, anfAppLink(colorway)); // app link → opens in the A&F app
  assert.equal(msg.actions![1].url, colorway.pdpUrl.replace(/^https:/, "http:")); // http → browser
  const body = msg.message.split("\n");
  assert.equal(body[2], `🛍️ Added to your bag — ${skus[0].size} Regular`);
  assert.equal(body[3], `⚠️ Couldn't add ${skus[1].size} Regular — A&F refused the add: out of stock. Add it yourself.`);

  // Nothing carted → normal alert: product first, no "IN YOUR BAG".
  const failed = buildAnfRestockMessage(colorway, skus, "RESTOCK", "", undefined, { outcomes: [], error: "not signed in to your A&F account" });
  assert.doesNotMatch(failed.title, /IN YOUR BAG/);
  assert.equal(failed.click, anfAppLink(colorway));
  assert.match(failed.message, /⚠️ Auto-cart didn't run — not signed in to your A&F account\. Add it yourself\./);

  // No auto-cart on the watch → message unchanged from before.
  assert.equal(buildAnfRestockMessage(colorway, skus, "RESTOCK").message, buildAnfRestockMessage(colorway, skus, "RESTOCK", "", undefined, undefined).message);
});

test("cart lines: 'already in your bag' when it was there before (never added twice)", () => {
  assert.deepEqual(buildAnfCartLines({ outcomes: [{ shortSku: L.shortSku, status: "already", units: 1 }] }, [L]), ["🛍️ Already in your bag — L Regular"]);
  assert.equal(anfCartSucceeded({ outcomes: [{ shortSku: L.shortSku, status: "already", units: 1 }] }), true);
  assert.equal(anfCartSucceeded({ outcomes: [{ shortSku: L.shortSku, status: "failed", reason: "x" }] }), false);
  assert.equal(anfCartSucceeded(undefined), false);
});

test("category reader (hidden-colorway scanner): products, paging and family ids from a real men's page", () => {
  const meta = parseCategoryMeta(fixture("anf-category-mens-tops.html"));
  assert.equal(meta.products.length, 90);
  assert.equal(meta.totalPages, 12);
  assert.equal(meta.totalCount, 1019);
  assert.equal(new Set(meta.products.map((p) => p.collectionId)).size, 44);
  assert.ok(meta.products.every((p) => p.pdpUrl.startsWith("https://www.abercrombie.com/shop/us/p/") && p.collectionId));
  assert.throws(() => parseCategoryMeta(fixture("anf-challenge.html")), /challenge/);
});

import { hiddenFromWatches } from "./monitor";
import { parseCollectionResponse } from "./stockapi";

test("API only (no product page): stock + hidden watched colorway from the watch's saved details", () => {
  const json = JSON.parse(fixture("anf-collection-api-nyc-taxi.json"));
  const watch: AnfWatch = {
    ...homeAloneLargeRegular, collectionId: "718691", color: "Black", kicId: "KIC_122-6782-01837-906",
    imageUrl: "https://img.abercrombie.com/is/image/anf/KIC_122-6782-01837-906_prod1.jpg?policy=product-large",
  };
  const col = parseCollectionResponse(json, "718691", HOME_ALONE, hiddenFromWatches([watch]));
  assert.equal(col.skus.length, parseCollectionStockResponse(json).length);
  const ev = evaluateWatch(col, watch, {});
  assert.ok(ev.colorway, "watched colorway present");
  assert.equal(ev.colorway!.name, "Home Alone Crew Sweatshirt");
  assert.equal(ev.colorway!.hidden, true);
  const sku = { ...ev.matching[0], available: true, inventory: 3 };
  const msg = buildAnfRestockMessage(ev.colorway!, [sku], "RESTOCK", "", undefined, { outcomes: [{ shortSku: sku.shortSku, status: "added", units: 1 }] });
  assert.match(msg.title, /IN YOUR BAG · RESTOCK · Home Alone Crew Sweatshirt/);
  assert.equal(msg.attach, watch.imageUrl);
  assert.match(msg.message, /#122-6782-01837-906/);
  assert.match(msg.message, /Black/);
  assert.equal(msg.click, anfAppLink(ev.colorway!));
  assert.equal(new URL(msg.click!).searchParams.get("$desktop_url"), watch.pdpUrl);
});

test("API only: visible colorways get names/photos/item #s from the API's products[]", () => {
  const json = JSON.parse(fixture("anf-collection-api-nyc-taxi.json"));
  const visibleId = json.data.collection.collection.skus.find((s: any) => s.productId !== HOME_ALONE).productId;
  json.data.collection.collection.products = [{
    productId: visibleId, productName: "NYC Taxi Crew Sweatshirt", swatchName: "warm beige", colorFamily: "White",
    kicId: "KIC_122-6786-01850-178", gender: "M", webItemNumber: "718691/122-6786-01850-178", storeItemNumber: "122-488-01850-178",
    productPageUrl: "/shop/us/p/nyc-taxi-crew-sweatshirt-63899391?seq=01",
    imageSet: { prod: [{ largeMainImageSrc: "https://img.abercrombie.com/is/image/anf/KIC_122-6786-01850-178_prod1?policy=product-large" }], model: [] },
  }];
  const col = parseCollectionResponse(json, "718691", HOME_ALONE, hiddenFromWatches([homeAloneLargeRegular]));
  const visible = col.colorways.find((c) => c.productId === visibleId)!;
  assert.equal(visible.name, "NYC Taxi Crew Sweatshirt");
  assert.equal(visible.color, "warm beige");
  assert.equal(visible.hidden, false);
  assert.equal(visible.pdpUrl, "https://www.abercrombie.com/shop/us/p/nyc-taxi-crew-sweatshirt-63899391?seq=01");
  assert.match(visible.imageUrl, /KIC_122-6786-01850-178_prod1\.jpg/);
  // Every SKU's colorway is represented; the unwatched hidden ones get a placeholder name.
  assert.deepEqual(new Set(col.colorways.map((c) => c.productId)), new Set(col.skus.map((s) => s.productId)));
  assert.equal(col.colorways.find((c) => c.productId === HOME_ALONE)!.name, "Home Alone Crew Sweatshirt");
});

test("API reply problems never read as sold out", () => {
  const h = hiddenFromWatches([homeAloneLargeRegular]);
  assert.throws(() => parseCollectionResponse({ data: { collection: { collectionApiSuccess: false } } }, "718691", HOME_ALONE, h), /collectionApiSuccess=false/);
  assert.throws(() => parseCollectionResponse({ data: { collection: { collectionApiSuccess: true, collection: { skus: [] } } } }, "718691", HOME_ALONE, h), /no SKUs/);
  assert.throws(() => parseCollectionResponse({ errors: [{ message: "boom" }] }, "718691", HOME_ALONE, h), /boom/);
});

test("pacer: every wait stays inside the range, never near the previous one, and leans short", () => {
  const p = new Pacer(47, 103);
  const waits = Array.from({ length: 10_000 }, () => p.nextMs() / 1000);
  assert.ok(waits.every((w) => w >= 47 && w <= 103), "all waits within 47-103s");
  const gap = Math.max(3, (103 - 47) * 0.08);
  for (let i = 1; i < waits.length; i++) assert.ok(Math.abs(waits[i] - waits[i - 1]) >= gap - 1e-9, `wait ${i} too close to the previous`);
  const mid = (47 + 103) / 2;
  const shortShare = waits.filter((w) => w < mid).length / waits.length;
  assert.ok(shortShare > 0.6 && shortShare < 0.85, `leans short (${(shortShare * 100).toFixed(0)}% below midpoint)`);
  const distinct = new Set(waits.map((w) => Math.round(w))).size;
  assert.ok(distinct > 50, "uses the whole range, no fixed rhythm");
});

test("pacer: rejects nonsense ranges; config validates pace ranges", () => {
  assert.throws(() => new Pacer(60, 60), /invalid pace range/);
  assert.throws(() => new Pacer(0, 10), /invalid pace range/);
  assert.deepEqual(paceRange(undefined, 120), [90, 150]);
  assert.deepEqual(paceRange([110, 260], 120), [110, 260]);
});

test("snapshot schedule: Eastern times fire at the right UTC instant in winter and summer, once per slot", () => {
  const cfg = { times: ["09:00", "21:00"], timezone: "America/New_York", discord: ["HOME_ALONE"] };
  assert.deepEqual(zonedClock(new Date("2026-11-29T14:00:30Z"), cfg.timezone), { day: "2026-11-29", hhmm: "09:00" }); // EST = UTC-5
  assert.deepEqual(zonedClock(new Date("2026-07-01T13:00:10Z"), cfg.timezone), { day: "2026-07-01", hhmm: "09:00" }); // EDT = UTC-4
  const sent = new Set<string>();
  assert.equal(dueSlot(new Date("2026-11-29T13:59:00Z"), cfg, sent), null);
  const key = dueSlot(new Date("2026-11-30T02:00:05Z"), cfg, sent); // 21:00 EST on the 29th
  assert.equal(key, "2026-11-29 21:00");
  sent.add(key!);
  assert.equal(dueSlot(new Date("2026-11-30T02:00:45Z"), cfg, sent), null, "same slot never sends twice");
});

test("snapshot embed: green when clean, yellow with blocks, red when online checks stopped succeeding", () => {
  const now = Date.now();
  const base = { startedAt: now - 3_600_000, lastOk: { online: now - 30_000, "in-store": now - 60_000 } };
  const win = (blocked = 0) => ({
    since: now - 43_200_000, ok: { online: 640, "in-store": 230 }, blocked: { online: blocked, "in-store": 0 },
    failed: { online: 0, "in-store": 0 }, viaApi: 628, viaPage: 12, alerts: { RESTOCK: 1 }, health: 0,
  });
  const watches = [{ name: "Home Alone Crew Sweatshirt", lines: ["L Regular — online sold out · stores 0"] }];
  const pace = { online: "47–103s", store: "110–260s" };
  const green = buildSnapshotEmbed({ ...base, window: win() }, watches, pace, now) as any;
  assert.match(green.embeds[0].description, /Healthy/);
  assert.match(green.embeds[0].fields[0].value, /640 ok \(628 fast API · 12 page\)/);
  assert.match(green.embeds[0].fields[2].value, /1 restock/);
  assert.equal(green.embeds[0].fields[3].name, "Home Alone Crew Sweatshirt");
  const yellow = buildSnapshotEmbed({ ...base, window: win(3) }, watches, pace, now) as any;
  assert.match(yellow.embeds[0].description, /3 blocked/);
  const red = buildSnapshotEmbed({ ...base, lastOk: { online: now - 3_600_000, "in-store": null }, window: win() }, watches, pace, now) as any;
  assert.match(red.embeds[0].description, /aren't succeeding/);
});

test("A&F alerts use NTFY_TOPIC_ANF when set, otherwise fall back to NTFY_TOPIC", () => {
  assert.equal(anfTopic({ NTFY_TOPIC: "main", NTFY_TOPIC_ANF: "anf-only" }), "anf-only");
  assert.equal(anfTopic({ NTFY_TOPIC: "main" }), "main");
  assert.equal(anfTopic({ NTFY_TOPIC: "main", NTFY_TOPIC_ANF: "  " }), "main");
});


import { AnfAccount, decodeSession, encodeSession } from "./account";

test("saved session: round-trips, drops Fastly cookies, rejects junk, never signs in without a password", async () => {
  const raw = encodeSession({
    v: 1, userId: "123", savedAt: 1_700_000_000_000,
    cookies: [["WC_AUTHENTICATION_123", "abc", null], ["WC_PERSISTENT", "p", Date.now() + 86_400_000], ["_fs_cd_cp_x", "clearance", null]],
  });
  const s = decodeSession(raw);
  assert.equal(s.userId, "123");
  assert.equal(s.cookies.length, 3);
  assert.throws(() => decodeSession("not-a-session"), /couldn't decode|isn't a signed-in/);
  assert.throws(() => decodeSession(encodeSession({ v: 1, userId: "1", savedAt: 0, cookies: [["WC_PERSISTENT", "p", null]] })), /no WC_AUTHENTICATION/);

  const acct = new AnfAccount(null, s);
  assert.equal(acct.userId, "123");
  const exported = decodeSession(acct.exportSession());
  assert.deepEqual(exported.cookies.map((c) => c[0]).sort(), ["WC_AUTHENTICATION_123", "WC_PERSISTENT"], "Fastly cookie not carried");
  await assert.rejects(() => acct.signIn(), /no password to sign in with — re-sync it from your Mac/);
});

test("A&F app link has the same shape as the one the app's Share button makes", () => {
  // From the app (2026-11-29): Classic Essential Tee, collection 672562.
  const link = anfAppLink({
    collectionId: "672562", kicId: "KIC_124-5787-00798-900", name: "Classic Essential Tee",
    pdpUrl: "https://www.abercrombie.com/shop/us/p/classic-essential-tee-61737319?ofp=true",
    imageUrl: "https://img.abercrombie.com/is/image/anf/KIC_124-5787-00798-900_model1?policy=product-small",
  });
  const app = new URL("https://abercrombie.app.link?$deeplink_path=product%2Fcollection%2F672562%2Fkic%2FKIC%5F124%2D5787%2D00798%2D900&$desktop_url=https%3A%2F%2Fwww.abercrombie.com%2Fshop%2Fus%2Fp%2Fclassic%2Dessential%2Dtee%2D61737319%3Fofp%3Dtrue&$og_image_url=https%3A%2F%2Fimg.abercrombie.com%2Fis%2Fimage%2Fanf%2FKIC%5F124%2D5787%2D00798%2D900%5Fmodel1%3Fpolicy%3Dproduct%2Dsmall&$og_title=Classic%20Essential%20Tee");
  const ours = new URL(link);
  assert.equal(ours.origin + ours.pathname, app.origin + app.pathname);
  assert.deepEqual([...ours.searchParams], [...app.searchParams]);
  // Unknown collection id or KIC → plain product URL (still a universal link into the app).
  assert.equal(anfAppLink({ collectionId: undefined, kicId: "KIC_1", name: "x", pdpUrl: "https://www.abercrombie.com/shop/us/p/x", imageUrl: "" }), "https://www.abercrombie.com/shop/us/p/x");
});

import { accountStatusLine } from "./monitor";
import { stats as anfStats } from "./stats";

test("snapshot auto-cart line: signed in / signed out / couldn't check / off — and it's a read-only check", async () => {
  const base = { savedSessionAt: Date.now() - 3 * 3600_000, rejectedReason: null };
  assert.match((await accountStatusLine({ ...base, isSignedIn: async () => true }, async () => assert.fail("no push when signed in")))!, /^🟢 Signed in \(session from your Mac, saved 3h/);
  const pushes: string[] = [];
  const push = async (title: string) => void pushes.push(title);
  assert.match((await accountStatusLine({ ...base, isSignedIn: async () => false }, push))!, /^🔴 Signed out .*re-sync it from your Mac/);
  assert.deepEqual(pushes, ["A&F auto-cart is signed out"], "signed out also pushes a health alert");
  assert.match((await accountStatusLine({ ...base, isSignedIn: async () => { throw new Error("HTTP 503\n<html>"); } }, async () => assert.fail("no push on a failed check")))!, /^🟡 Couldn't check right now \(HTTP 503\)/);
  assert.equal(await accountStatusLine(null), undefined);
  const embed: any = buildSnapshotEmbed(anfStats.snapshot(), [], { online: "47–103s", store: null }, Date.now(), "🟢 Signed in");
  assert.ok(embed.embeds[0].fields.some((f: any) => f.name === "Auto-cart" && f.value === "🟢 Signed in"));
  const noLine: any = buildSnapshotEmbed(anfStats.snapshot(), [], { online: "47–103s", store: null });
  assert.ok(!noLine.embeds[0].fields.some((f: any) => f.name === "Auto-cart"));
});

import { stalledLoops } from "./monitor";
import { loadState, saveState } from "../state";
import os from "os";

test("watchdog: flags only a loop that stopped completing ticks", () => {
  const start = 0, min = 60_000;
  const waits = { online: 103, "in-store": 260 };
  const done = new Map([["online", 20 * min], ["in-store", 20 * min]]);
  assert.deepEqual(stalledLoops(done, waits, start, 25 * min), [], "recent ticks → fine");
  assert.deepEqual(stalledLoops(done, waits, start, 20 * min + 10 * min), ["online"], "online quiet 10 min (> 8 min + 103 s)");
  assert.deepEqual(stalledLoops(new Map(), waits, start, 5 * min), [], "just started — no verdict yet");
  assert.deepEqual(stalledLoops(new Map(), waits, start, 30 * min), ["online", "in-store"], "never completed a tick in 30 min");
});

test("state: saved atomically; a corrupt file is set aside, never silently reused", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anf-state-"));
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    saveState("t", { a: 1 });
    assert.deepEqual(loadState("t"), { a: 1 });
    assert.ok(!fs.existsSync(path.join(dir, "data", "state-t.json.tmp")), "no temp file left behind");
    fs.writeFileSync(path.join(dir, "data", "state-t.json"), '{"a": 1, "b":');
    assert.deepEqual(loadState("t"), {});
    assert.ok(fs.readdirSync(path.join(dir, "data")).some((f) => f.startsWith("state-t.json.corrupt-")), "corrupt file kept aside");
    assert.deepEqual(loadState("missing"), {});
  } finally {
    process.chdir(cwd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

import { replyProof } from "./monitor";

test("every check logs what A&F actually returned (raw fields + collection total)", () => {
  const col = parsePdp(fixture("anf-pdp-nyc-taxi.html"));
  const mine = col.skus.filter((s) => s.shortSku === "669193115");
  const line = replyProof(mine, col);
  assert.match(line, /^A&F says 669193115 inventory=0 "\w+" · collection: \d+ sizes, [\d,]+ units$/);
});

import { buildBatchQuery, parseBatchResponse } from "./stockapi";

test("combined check: one request for many watches; a bad item only affects itself", () => {
  const { query, variables } = buildBatchQuery([{ collectionId: "718691", productId: "63900086" }, { collectionId: "707730", productId: "63313991" }]);
  assert.match(query, /^query CollectionSpecific\(\$c0: String!, \$p0: String!, \$c1: String!, \$p1: String!, \$faceout: String\)/);
  assert.match(query, /c0: collection\(collectionId: \$c0, productId: \$p0/);
  assert.match(query, /c1: collection\(collectionId: \$c1, productId: \$p1/);
  assert.deepEqual(variables, { faceout: "model", c0: "718691", p0: "63900086", c1: "707730", p1: "63313991" });

  const good = JSON.parse(fixture("anf-collection-api-nyc-taxi.json")).data.collection;
  const items = [
    { key: "home-alone", collectionId: "718691", productId: HOME_ALONE, hidden: hiddenFromWatches([homeAloneLargeRegular]) },
    { key: "broken", collectionId: "1", productId: "2", hidden: hiddenFromWatches([]) },
    { key: "errored", collectionId: "3", productId: "4", hidden: hiddenFromWatches([]) },
  ];
  const res = parseBatchResponse(
    { data: { c0: good, c1: { collectionApiSuccess: false }, c2: null }, errors: [{ message: "boom", path: ["c2", "collection"] }] },
    items
  );
  assert.ok(res.get("home-alone")!.col, "good item parsed");
  assert.ok(res.get("home-alone")!.col!.skus.some((s) => s.shortSku === "669193115"));
  assert.match(res.get("broken")!.err!.message, /collectionApiSuccess=false/);
  assert.match(res.get("errored")!.err!.message, /boom/);
  // No data at all → the whole combined check failed (each watch then checks on its own).
  assert.throws(() => parseBatchResponse({ errors: [{ message: "nope" }] }, items), /no data: nope/);
});

import { DiscordWebhookGoneError, postDiscord } from "../notifier";
import { telLink } from "./stores";
import { Health } from "./monitor";
import { summarize, type JournalEntry } from "./journal";

async function withFetch(responses: Array<() => Response>, fn: (calls: () => number) => Promise<void>) {
  const real = globalThis.fetch;
  let n = 0;
  globalThis.fetch = (async () => responses[Math.min(n++, responses.length - 1)]()) as typeof fetch;
  try {
    await fn(() => n);
  } finally {
    globalThis.fetch = real;
  }
}

test("Discord: a deleted webhook fails at once (no retries); a 429 waits retry_after and succeeds", async () => {
  await withFetch([() => new Response('{"message":"Unknown Webhook"}', { status: 404 })], async (calls) => {
    await assert.rejects(() => postDiscord("https://discord.com/api/webhooks/1/x", {}), DiscordWebhookGoneError);
    assert.equal(calls(), 1, "never retried");
  });
  await withFetch([() => new Response('{"retry_after":0.01}', { status: 429 }), () => new Response("{}", { status: 200 })], async (calls) => {
    await postDiscord("https://discord.com/api/webhooks/1/x", {});
    assert.equal(calls(), 2);
  });
  await withFetch([() => new Response('{"message":"Invalid Form Body"}', { status: 400 })], async (calls) => {
    await assert.rejects(() => postDiscord("https://discord.com/api/webhooks/1/x", {}), /rejected the message \(400\)/);
    assert.equal(calls(), 1, "a payload problem is not retried");
  });
});

test("in-store alert gets a one-tap Call button for the nearest store that has it", () => {
  assert.equal(telLink("813-681-8895"), "tel:+18136818895");
  assert.equal(telLink("1 (813) 681-8895"), "tel:+18136818895");
  assert.equal(telLink(""), null);
  assert.equal(telLink("12"), null);
  const col = parsePdp(fixture("anf-pdp-nyc-taxi.html"));
  const colorway = col.colorways.find((c) => c.productId === HOME_ALONE)!;
  const lReg = { ...col.skus.find((s) => s.shortSku === "669193115")!, available: false, inventory: 0 };
  const stores = [
    { storeNumber: "11419", name: "The Mall At Millenia", city: "Orlando", state: "FL", distanceMiles: 47.7, phone: "407-000-0000", stock: [{ shortSku: lReg.shortSku, quantity: 2, status: "Available", asOf: "" }] },
    { storeNumber: "10974", name: "Brandon Exchange", city: "Brandon", state: "FL", distanceMiles: 23.6, phone: "813-681-8895", stock: [{ shortSku: lReg.shortSku, quantity: 1, status: "Available", asOf: "" }] },
  ];
  const msg = buildAnfRestockMessage(colorway, [lReg], "IN STORE", "", stores);
  assert.deepEqual(msg.actions!.map((a) => a.label), ["A&F App", "View Product", "Call Brandon Exchange"]);
  assert.equal(msg.actions![2].url, "tel:+18136818895", "nearest store with stock");
  // Online alerts never get a Call button.
  assert.equal(buildAnfRestockMessage(colorway, [{ ...lReg, available: true, inventory: 3 }], "RESTOCK", "", stores).actions!.length, 2);
});

test("after a block, checks ease back to full speed instead of snapping back", async () => {
  const h = new Health("online");
  assert.equal(h.nextPaceFactor(), 1, "normal pace");
  process.env.NTFY_TOPIC_ANF = "";
  await h.failed("u", new (await import("./http")).AnfBlockedError("blocked", 403), { reset() {} } as any).catch(() => {});
  assert.equal(h.nextPaceFactor(), 3, "×3 right after a block");
  assert.equal(h.nextPaceFactor(), 3, "a tick with no checks (still paused) doesn't count as recovery");
  const seen: number[] = [];
  for (let i = 0; i < 10; i++) {
    await h.ok("u").catch(() => {});
    seen.push(h.nextPaceFactor());
  }
  assert.ok(seen[0] < 3 && seen[0] > 2, "eases down");
  assert.equal(seen[seen.length - 1], 1, "back to normal after ~7 clean checks");
  assert.ok(seen.every((v, i) => i === 0 || v <= seen[i - 1]), "never speeds up abruptly");
});

test("check journal: coverage is judged per watched size; a delisted item still counts as checked", () => {
  const t0 = Date.UTC(2026, 10, 30, 4, 0, 0);
  const HA = "669193115", PAT = "672707332";
  const start: JournalEntry = { t: t0, k: "start", watching: { [HA]: "Home Alone Crew Sweatshirt L Regular", [PAT]: "New England Patriots Muscle Tank L Regular" } };
  const round = (i: number, ha: "ok" | "unlisted" | "fail"): JournalEntry[] => {
    const tick = t0 + i * 45_000;
    const out: JournalEntry[] = [{ t: tick + 1, k: "online", tick, ok: true, ms: 90, via: "batch", s: { [PAT]: [0, "Unavailable"] } }];
    if (ha === "ok") out.push({ t: tick + 2, k: "online", tick, ok: true, ms: 90, via: "batch", s: { [HA]: [0, "Unavailable"] } });
    if (ha === "unlisted") out.push({ t: tick + 2, k: "online", tick, ok: true, ms: 90, via: "batch", s: {}, unlisted: [HA] });
    if (ha === "fail") out.push({ t: tick + 2, k: "online", tick, ok: false, err: "boom", blocked: false, skus: [HA] });
    return out;
  };
  const now = t0 + 100 * 45_000;

  const clean = summarize([start, ...Array.from({ length: 100 }, (_, i) => round(i, "ok")).flat()], t0, now);
  assert.match(clean, /Check rounds: 100 succeeded · 0 with a failure/);
  assert.match(clean, /Home Alone Crew Sweatshirt L Regular \(669193115\)\n    0 units in every check \(Unavailable\)\n    checked 100 times/);
  assert.match(clean, /Verdict: ✅ every watched size was checked continuously/);

  // THE bug this fixes: Home Alone failing for an hour while Patriots is fine must NOT read as continuous.
  const halfFailing = summarize([start, ...Array.from({ length: 100 }, (_, i) => round(i, i < 20 ? "ok" : "fail")).flat()], t0, now);
  assert.match(halfFailing, /Home Alone[^\n]*\n[^\n]*\n    ⚠️ NOT checked for 1\.0h .* — 80 failed check\(s\)/);
  assert.match(halfFailing, /New England Patriots[^\n]*\n[^\n]*\n    checked 100 times/);
  assert.match(halfFailing, /Verdict: ⚠️ gaps in checking \(above\): Home Alone Crew Sweatshirt L Regular online —/);

  // Taken off the site: still checked every round → continuous, with a clear note.
  const delisted = summarize([start, ...Array.from({ length: 100 }, (_, i) => round(i, i < 20 ? "ok" : "unlisted")).flat()], t0, now);
  assert.match(delisted, /ⓘ not listed on A&F since .* — still checked every round/);
  assert.match(delisted, /Verdict: ✅ every watched size was checked continuously/);

  // Window reaching back before the journal began: coverage is scoped, not over-claimed.
  const early = summarize([start, ...Array.from({ length: 100 }, (_, i) => round(i, "ok")).flat()], t0 - 6 * 3_600_000, now);
  assert.match(early, /ℹ️ no checks recorded before/);
  assert.match(early, /nothing was missed in that time\./);

  const stocked = summarize([start, ...Array.from({ length: 100 }, (_, i) => round(i, "ok")).flat(), { t: t0 + 50 * 45_000 + 5, k: "online", tick: t0 + 50 * 45_000, ok: true, ms: 90, via: "batch", s: { [PAT]: [2, "Available"] } }], t0, now);
  assert.match(stocked, /🟢 IN STOCK seen — up to 2 units/);
  assert.match(summarize([], t0, now), /No journal entries/);

  // In-store checks that stop are flagged too (they run every ~2–4 min).
  const storeRounds = (until: number): JournalEntry[] => Array.from({ length: until }, (_, i) => ({ t: t0 + i * 180_000, k: "store", ok: true, units: 0, stores: 5, skus: [HA] }) as JournalEntry);
  assert.doesNotMatch(summarize([start, ...Array.from({ length: 100 }, (_, i) => round(i, "ok")).flat(), ...storeRounds(25)], t0, now), /no in-store check/);
  const storeStopped = summarize([start, ...Array.from({ length: 100 }, (_, i) => round(i, "ok")).flat(), ...storeRounds(5)], t0, now);
  assert.match(storeStopped, /⚠️ Home Alone Crew Sweatshirt L Regular: no in-store check for 1\.1h/);
  assert.match(storeStopped, /Verdict: ⚠️ gaps in checking \(above\): Home Alone Crew Sweatshirt L Regular in-store/);
});

import { colorwayFromWatch, skusFromWatch } from "./monitor";

test("in-store keeps working from a watch's saved sizes when A&F has no online data for it", () => {
  const w: AnfWatch = { ...homeAloneLargeRegular, shortSkus: ["669193115"], sizeLabels: ["L Regular"], collectionId: "718691", kicId: "KIC_122-6782-01837-906", color: "Black" };
  const [sku] = skusFromWatch(w);
  assert.equal(sku.shortSku, "669193115");
  assert.equal(sku.size, "L");
  assert.equal(sku.length, "Regular");
  assert.equal(sku.label, "L X Regular");
  assert.equal(sku.available, false);
  const cw = colorwayFromWatch(w);
  assert.equal(cw.name, "Home Alone Crew Sweatshirt");
  assert.equal(cw.collectionId, "718691");
  // A store reporting the saved size builds a normal IN STORE alert.
  const stores = [{ storeNumber: "10974", name: "Brandon Exchange", city: "Brandon", state: "FL", distanceMiles: 23.6, phone: "813-681-8895", stock: [{ shortSku: "669193115", quantity: 1, status: "Available", asOf: "" }] }];
  const ev = evaluateStores(stores, { ...w, stores: { radiusMiles: 55, storeNumbers: ["10974"] } }, [sku], {});
  assert.deepEqual(ev.newlyInStore.map((s) => s.shortSku), ["669193115"]);
  const msg = buildAnfRestockMessage(cw, ev.newlyInStore, "IN STORE", "", ev.watched);
  assert.match(msg.message, /Brandon Exchange — 1/);
  assert.equal(msg.actions![2].url, "tel:+18136818895");
});

import { buildSearchQuery, matchesKeywords, parseSearchResponse, watchForListing } from "./keywords";

test("keyword search: parses A&F's search reply; name must contain every phrase; kids skipped by default", () => {
  assert.match(buildSearchQuery('home "alone"'), /searchTerm: "home \\"alone\\"", sort: "newest"/);
  const listings = parseSearchResponse({ data: { searchResults: { productTotalCount: 3, products: [
    { id: "64214820", name: "toddler home alone crew sweatshirt", collection: "716385", kic: "KIC_273", productPageUrl: "/shop/us/kids/p/toddler-home-alone-crew-sweatshirt-64214320?seq=01" },
    { id: "70000001", name: "Home Alone  Graphic Crew Sweatshirt", collection: "800001", kic: "KIC_122-1", productPageUrl: "/shop/us/p/home-alone-graphic-crew-sweatshirt-70000000?seq=01" },
    { id: "63899994", name: "NYC Taxi Crew Sweatshirt", collection: "718691", kic: "KIC_122-2", productPageUrl: "/shop/us/p/nyc-taxi-crew-sweatshirt-63899391?seq=01" },
  ] } } });
  assert.equal(listings.length, 3);
  assert.equal(listings[1].name, "Home Alone Graphic Crew Sweatshirt");
  assert.equal(listings[1].pdpUrl, "https://www.abercrombie.com/shop/us/p/home-alone-graphic-crew-sweatshirt-70000000?seq=01");
  assert.equal(listings[0].kids, true);
  const kw = { search: "home alone" };
  assert.deepEqual(listings.filter((l) => matchesKeywords(l, kw)).map((l) => l.productId), ["70000001"], "kids skipped, Vertex fuzzy match (NYC Taxi) ignored");
  assert.deepEqual(listings.filter((l) => matchesKeywords(l, { ...kw, includeKids: true })).map((l) => l.productId), ["64214820", "70000001"]);
  assert.deepEqual(listings.filter((l) => matchesKeywords(l, { search: "home alone", nameIncludes: ["home alone", "hoodie"] })).length, 0);
  assert.throws(() => parseSearchResponse({ errors: [{ message: "nope" }] }), /no product list: nope/);
});

test("keyword search: a found listing is watched for the owner's sizes (length only when the product has lengths)", () => {
  const col = parsePdp(fixture("anf-pdp-nyc-taxi.html"));
  const nyc = col.skus.find((s) => s.productId !== HOME_ALONE)!.productId;
  const listing = { productId: nyc, name: "nyc taxi crew sweatshirt", collectionId: "718691", kicId: "", pdpUrl: "https://www.abercrombie.com/shop/us/p/x?seq=01", kids: false };
  const parent: AnfWatch = { ...homeAloneLargeRegular, discord: ["HOME_ALONE"], autoCart: true };
  const { watch, skus } = watchForListing(parent, listing, col, false);
  assert.ok(skus.length >= 1 && skus.every((s) => s.size === "L" && s.length === "Regular"), "L Regular only");
  assert.deepEqual(watch.shortSkus, skus.map((s) => s.shortSku));
  assert.equal(watch.autoCart, false, "found items never auto-cart unless asked");
  assert.equal(watch.foundBy, parent.name);
  assert.deepEqual(watch.discord, ["HOME_ALONE"]);
  // In-store: same stores as the watch that found it.
  const stores = { radiusMiles: 55, storeNumbers: ["10974"], storeNames: { "10974": "Brandon Exchange" } };
  assert.deepEqual(watchForListing({ ...parent, stores }, listing, col, false).watch.stores, stores);
  assert.equal(watchForListing({ ...parent, stores: undefined }, listing, col, false).watch.stores, undefined);
  // A product with no lengths (e.g. a hoodie): the size alone decides.
  const noLen = { ...col, skus: col.skus.map((s) => ({ ...s, length: null })) };
  const r2 = watchForListing(parent, listing, noLen, false);
  assert.ok(r2.skus.length >= 1 && r2.skus.every((s) => s.size === "L"));
  assert.deepEqual(r2.watch.lengths, []);
});

import { stockChanges } from "./monitor";
import { buildAnfStockChangeMessage, describeStockChange } from "../notifier";
import type { AnfColorway } from "./types";

test("stock change: any size's unit count moving is a change; the first look only sets the baseline", () => {
  const mk = (size: string, inventory: number): AnfSku => ({
    shortSku: `6788239${size.length}${inventory}${size}`, productId: "64219319", size, length: "Regular", label: `${size} X Regular`,
    inventory, inventoryStatus: inventory ? "Available" : "Unavailable", available: inventory > 0, orderNote: null,
    price: "$85", originalPrice: null, memberPrice: null, memberLabel: null,
  });
  const m = { ...mk("M", 11), shortSku: "678823908" };
  const xl = { ...mk("XL", 0), shortSku: "678823916" };
  const l = { ...mk("L", 0), shortSku: "678823941" };
  const before = { "678823908": 12, "678823916": 12, "678823941": 0 };

  assert.deepEqual(stockChanges(undefined, [m, xl, l]), [], "no baseline → no ping");
  assert.deepEqual(stockChanges({ "678823908": 11, "678823916": 0, "678823941": 0 }, [m, xl, l]), [], "nothing moved");
  const ch = stockChanges(before, [m, xl, l]);
  assert.deepEqual(ch.map((c) => [c.sku.size, c.before, c.after]), [["M", 12, 11], ["XL", 12, 0]]);
  assert.equal(describeStockChange(ch[0]), "M Regular 12 → 11 (−1)");
  assert.equal(describeStockChange(ch[1]), "XL Regular 12 → 0 (−12) — sold out");
  assert.equal(describeStockChange({ sku: { ...l, inventory: 3, available: true }, before: 0, after: 3 }), "L Regular 0 → 3 (+3) — back in stock");
  const added = stockChanges({ "678823908": 11 }, [m, { ...l, inventory: 5, available: true }]);
  assert.equal(describeStockChange(added[0]), "L Regular — new size, 5 in stock");

  const colorway: AnfColorway = {
    productId: "64219319", name: "Home Alone Crew Sweatshirt", color: "heather gray", kicId: "KIC_122-26070-02157-112", storeItemNumber: null,
    webItemNumber: null, pdpUrl: "https://www.abercrombie.com/shop/us/p/home-alone-crew-sweatshirt-64219319", imageUrl: "", gender: "M", hidden: false, collectionId: "728608",
  };
  const msg = buildAnfStockChangeMessage(colorway, ch, [m, xl, l]);
  assert.equal(msg.title, "📉 STOCK CHANGE · Home Alone Crew Sweatshirt");
  assert.equal(msg.priority, 3, "quieter than a restock (5)");
  assert.match(msg.message, /M Regular 12 → 11 \(−1\)\nXL Regular 12 → 0 \(−12\) — sold out/);
  assert.match(msg.message, /🛒 Online now — M Regular 11 · Sold out: /);
  assert.ok(msg.click?.startsWith("https://abercrombie.app.link?"), "opens the A&F app");

  const d = buildAnfDiscordPayload(colorway, [m, xl, l], "STOCK CHANGE", undefined, { note: ch.map(describeStockChange).join("\n") }) as any;
  assert.match(d.embeds[0].description, /^STOCK CHANGE · Heather Gray · \$85\nM Regular 12 → 11/);
  assert.equal(d.embeds[0].color, 0xf39c12);
});

import { AnfCollectionGoneError, parseBatchResponse as parseBatch2 } from "./stockapi";
import { parseCollectionResponse as parseCol2 } from "./stockapi";

test("a product group A&F no longer has (collectionApiSuccess=false) is its own error, so the monitor looks the product up again", () => {
  const gone = { data: { collection: { collectionApiSuccess: false, collection: null } } };
  assert.throws(() => parseCol2(gone, "728608", "64219319", () => undefined), AnfCollectionGoneError);
  const r = parseBatch2({ data: { c0: { collectionApiSuccess: false, collection: null } } }, [{ key: "u", collectionId: "728608", productId: "64219319", hidden: () => undefined }]);
  assert.ok(r.get("u")?.err instanceof AnfCollectionGoneError);
  // Any other bad reply is NOT treated as a move.
  assert.throws(() => parseCol2({ data: { collection: { collectionApiSuccess: true, collection: { skus: [] } } } }, "1", "2", () => undefined), (e: Error) => !(e instanceof AnfCollectionGoneError));
});

import { bagPercent, bestPrice, buildCategoryQuery, findDeals, huntCovers, money, parseDealListing, parseDealPage, percentOff, sizesInStock, isBottom, huntSizesFor, everyoneReason, huntSourcesKey, type DealListing } from "./deals";
import { buildAnfDealDiscordPayload, lowStockLine, productImage, type AnfDealItem } from "../notifier";

test("deal hunter: reads A&F's catalog prices, incl. clearance + extra % off in bag and app prices", () => {
  assert.equal(money("Was $35, now $17.50"), 35);
  assert.equal(money("$1,299.50"), 1299.5);
  assert.equal(money(null), null);
  assert.equal(bagPercent("Extra 15% Off In Bag"), 15);
  assert.equal(bagPercent("extra 25% off in bag"), 25);
  assert.equal(bagPercent("Free shipping"), 0);

  // Real shapes from the live API (2026-12-12).
  const clearance = parseDealListing({
    id: "62606384", name: "Poplin Pull-On  Short", departmentName: "men's", collection: "700001", kic: "KIC_123-1", productPageUrl: "/shop/us/p/poplin-62606384?seq=01",
    price: { description: "Was $55, now $12.97", originalPrice: "$55", discountPrice: "$12.97", discountText: "Clearance", priceFlag: "clearance", variant: "discount" },
    memberPrice: null, promoMessaging: { type: "tiered", message: "Extra 15% Off In Bag" },
  })!;
  assert.equal(clearance.name, "Poplin Pull-On Short");
  assert.equal(clearance.pdpUrl, "https://www.abercrombie.com/shop/us/p/poplin-62606384?seq=01");
  assert.deepEqual([clearance.original, clearance.sale, clearance.member, clearance.bagPct, clearance.flag], [55, 12.97, null, 15, "clearance"]);
  assert.deepEqual(bestPrice(clearance), { price: 11.02, how: "clearance $12.97 + extra 15% off in bag" });
  assert.equal(percentOff(11.02, 55), 80);

  const regular = parseDealListing({
    id: "64162888", name: "French Rib Half-Zip", departmentName: "men's", collection: "1", kic: "KIC_1", productPageUrl: "/shop/us/p/x",
    price: { description: "$55", originalPrice: "$55", discountPrice: null, priceFlag: "regular", variant: "original" },
    memberPrice: { description: "$46.75", discountText: "Price In App", variant: "member" }, promoMessaging: { type: null, message: null },
  })!;
  assert.deepEqual(bestPrice(regular), { price: 46.75, how: "Price In App" }, "the app price counts when it's the lowest");

  const page = parseDealPage({ data: { category: { name: "Clearance", pagination: { totalPages: 17 }, products: [{ id: "1" }, { id: "2", collection: "3", productPageUrl: "/p", price: { originalPrice: "$10" } }] } } }, "category");
  assert.equal(page.totalPages, 17);
  assert.equal(page.listings.length, 1, "incomplete products are skipped");
  assert.throws(() => parseDealPage({ errors: [{ message: "nope" }] }, "category"), /no product list: nope/);
  assert.match(buildCategoryQuery("12204", 90), /categoryId: "12204".*sort: "pricelow2high", start: "90"/);
});

test("deal hunter: what counts as a deal, a drop, a price error — and nothing twice", () => {
  const L = (id: string, original: number, sale: number | null, extra: Partial<DealListing> = {}): DealListing => ({
    productId: id, name: `Item ${id}`, collectionId: "1", kicId: "KIC_1", pdpUrl: "https://x/p", department: "men's", kids: false,
    original, sale, member: null, memberLabel: null, flag: sale ? "clearance" : "regular", bagPct: 0, promo: null, ...extra,
  });
  const hunt = { name: "Men's", categories: ["12204"], minPercentOff: 60 };
  const now = 1_000_000_000;
  const listings = [L("a", 50, 15), L("b", 50, 30), L("c", 100, 10), L("d", 50, 2.5), L("e", 60, 20, { bagPct: 15 })];

  // No memory: everything at the threshold is new; 90% off / under $3 look like price errors.
  const fresh = findDeals(hunt, listings, {}, now);
  assert.deepEqual(fresh.map((c) => [c.listing.productId, c.kind, c.pct]), [["d", "PRICE ERROR", 95], ["c", "PRICE ERROR", 90], ["e", "NEW DEAL", 72], ["a", "NEW DEAL", 70]]);

  // Already told you at that price → silent. A further markdown → PRICE DROP.
  const mem = { a: { price: 15, low: 15, seen: now, alerted: 15 }, e: { price: 17, low: 17, seen: now, alerted: 17 } };
  const later = findDeals(hunt, [L("a", 50, 15), L("e", 60, 15, { bagPct: 15 })], mem, now);
  assert.deepEqual(later.map((c) => [c.listing.productId, c.kind, c.was]), [["e", "PRICE DROP", 17]]);
  assert.equal(later[0].price, 12.75);

  // A price halving between scans to 75%+ off is flagged even below the % threshold…
  const halved = findDeals({ ...hunt, minPercentOff: 90 }, [L("b", 50, 10)], { b: { price: 30, low: 30, seen: now } }, now);
  assert.equal(halved[0].kind, "PRICE ERROR");
  assert.equal(halved[0].errorBy, "halved");
  // …but a halving to ~50–74% off is A&F's normal sale (2026-12-23: $75 → $35 cardigans).
  assert.equal(findDeals({ ...hunt, minPercentOff: 90 }, [L("b", 50, 14)], { b: { price: 30, low: 30, seen: now } }, now).length, 0);

  // Your size wasn't in stock at this price: not re-checked for 6 h.
  const miss = { a: { price: 15, low: 15, seen: now, sizeMiss: { price: 15, at: now - 60_000 } } };
  assert.equal(findDeals(hunt, [L("a", 50, 15)], miss, now).length, 0);
  assert.equal(findDeals(hunt, [L("a", 50, 15)], miss, now + 7 * 3600_000).length, 1);

  // maxPrice catches cheap items under the % threshold; include/exclude/departments filter.
  assert.equal(findDeals({ ...hunt, maxPrice: 31 }, [L("b", 50, 30)], {}, now).length, 1);
  assert.equal(huntCovers({ ...hunt, include: ["hoodie"] }, L("x", 1, null, { name: "Essential Hoodie" })), true);
  assert.equal(huntCovers({ ...hunt, exclude: ["hoodie"] }, L("x", 1, null, { name: "Essential Hoodie" })), false);
  assert.equal(huntCovers({ name: "s", search: "hoodie", departments: ["men's"] }, L("x", 1, null, { department: "girls" })), false);
  assert.equal(huntCovers({ name: "s", search: "hoodie" }, L("x", 1, null, { kids: true })), false, "a bare search skips kids");
});

test("deal hunter: only your sizes in stock count, and the push reads clearly", () => {
  const sku = (size: string, length: string | null, inventory: number): AnfSku => ({
    shortSku: `${size}${length}`, productId: "p1", size, length, label: `${size} X ${length}`, inventory, inventoryStatus: "", available: inventory > 0,
    orderNote: null, price: "$12.97", originalPrice: "$55", memberPrice: null, memberLabel: null,
  });
  const col = { colorways: [], skus: [sku("L", "Regular", 4), sku("L", "Tall", 9), sku("M", "Regular", 0), sku("XL", "Regular", 0)] } as any;
  assert.deepEqual(sizesInStock({ name: "h", sizes: ["L"], lengths: ["Regular"] }, "p1", col).map((s) => s.shortSku), ["LRegular"]);
  assert.deepEqual(sizesInStock({ name: "h", sizes: ["M"] }, "p1", col), []);
  assert.equal(sizesInStock({ name: "h" }, "p1", col).length, 2, "no sizes set = any size in stock");

  const item: AnfDealItem = {
    kind: "PRICE DROP", name: "Essential Short", color: "navy", pdpUrl: "https://www.abercrombie.com/shop/us/p/x", collectionId: "700001", kicId: "KIC_123-1",
    imageUrl: "https://img/x.jpg", price: 11.02, original: 50, pct: 78, how: "clearance $12.97 + extra 15% off in bag", was: 14.97, lowest: true, sizes: ["L Regular ×4"],
  };
  // Discord only, one message per deal — scannable fields (owner's ask 2026-12-13).
  const one = buildAnfDealDiscordPayload("Men's", { ...item, coupon: '🎟️ Add $87.98 more to use your "$20 off $99+" coupon', sizes: ["XL Regular ×199", "L Regular ×392"] }, { username: "A&F" }, false, new Date(0)) as any;
  assert.equal(one.embeds.length, 1);
  const e = one.embeds[0];
  assert.equal(e.author.name, "A&F Deal Hunt · Men's");
  assert.equal(e.title, "Essential Short");
  assert.ok(e.url.startsWith("https://abercrombie.app.link?"), "title opens the A&F app");
  assert.equal(e.description, "📉 **PRICE DROP** · Navy · 📉 lowest price yet");
  const f = Object.fromEntries(e.fields.map((x: any) => [x.name, x.value]));
  assert.deepEqual([f.Price, f.Was, f.Off], ["**$11.02**", "~~$14.97~~", "**78%**"]);
  assert.equal(f["How you get it"], "Clearance $12.97 + extra 15% off in bag");
  assert.equal(f["In stock"], "**L Regular** — 392 left\n**XL Regular** — 199 left", "sizes in order, one per line");
  assert.equal(f.Coupon, 'Add $87.98 more to use your "$20 off $99+" coupon');
  assert.match(f.Links, /^\[Open in the A&F app\]\(https:\/\/abercrombie\.app\.link\/\?\$deeplink_path=[^\s()]+\) · \[Web\]\(https:\/\/www\.abercrombie\.com\/shop\/us\/p\/x\)$/);
  assert.ok(!/\$og_/.test(f.Links) && f.Links.length < 300, "short app link — Discord prints a long one as raw text");
  assert.deepEqual(e.fields.slice(0, 3).map((x: any) => x.inline), [true, true, true], "price / was / off side by side");
  assert.deepEqual(one.allowed_mentions, { parse: [] });
  const err = (buildAnfDealDiscordPayload("Men's", { ...item, kind: "PRICE ERROR", price: 2.5, pct: 95, was: null }, {}) as any).embeds[0];
  assert.match(err.description, /^🚨 \*\*POSSIBLE PRICE ERROR\*\*[\s\S]*check out now/);
  assert.equal(err.fields[1].name, "Original");
  assert.equal(err.color, 0xe74c3c);
  const first = (buildAnfDealDiscordPayload("Men's", { ...item, kind: "DEAL" }, {}, true) as any).embeds[0];
  assert.match(first.description, /already on sale when the hunt started/);
});

import { parseBagDetails, parseCouponExpiry, parseCouponOffer, parseCoupons, type AnfCoupon } from "./account";
import { applyCoupon, couponAdvice } from "./coupons";
import { bagEvents, couponEvents, couponKey, rememberBag, rememberCoupons, type AccountWatchState } from "./accountwatch";
import { lowestPrice, watchPriceEvent } from "./monitor";
import { categoryFromPage } from "./category";
import { buildAnfAccountDiscordPayload } from "../notifier";

const liveCoupon = (over: Partial<AnfCoupon> = {}): AnfCoupon => ({
  id: "c1", kind: "Promotion", title: "Just for you", description: "$20 off $99+ Almost Everything*", badge: "$20",
  expiresText: "Exp: 01/06/2027 11:59pm EST", expiresAt: Date.UTC(2027, 0, 7, 4, 59), exclusionUrl: "https://www.abercrombie.com/shop/LegalTerms?x=1",
  offer: { amountOff: 20, minSpend: 99 }, ...over,
});

test("coupons: A&F's My Rewards reply → what each coupon takes off, and when it expires", () => {
  assert.deepEqual(parseCouponOffer("$20 off $99+ Almost Everything*"), { amountOff: 20, minSpend: 99 });
  assert.deepEqual(parseCouponOffer("$15 off $75 or more"), { amountOff: 15, minSpend: 75 });
  assert.deepEqual(parseCouponOffer("25% off your purchase"), { percentOff: 25 });
  assert.deepEqual(parseCouponOffer("$10 Reward"), { amountOff: 10 });
  assert.deepEqual(parseCouponOffer("Free shipping"), {});
  assert.equal(parseCouponExpiry("Exp: 01/06/2027 11:59pm EST"), Date.UTC(2027, 0, 7, 4, 59), "11:59 PM Eastern (EST)");
  assert.equal(parseCouponExpiry("Exp: 07/04/2027 11:59pm EDT"), Date.UTC(2027, 6, 5, 3, 59), "summer = EDT (UTC-4)");
  assert.equal(parseCouponExpiry("no date"), null);
  // Live reply shape (2026-12-13).
  const list = parseCoupons([{ data: { coupons: [{
    id: "X1", title: { key: "LOYALTY_JUSTFORYOU_HEADER", value: "Just for you" }, description: { key: "LOYALTY_JUSTFORYOU", value: "$20 off $99+ Almost Everything*" },
    badge: "$20", expiration: { key: "LOYALTY_EXP", value: "Exp: 01/06/2027 11:59pm EST" }, exclusionLink: "/shop/LegalTerms?LEGAL_KEY=X", legalText: null, __typename: "Promotion",
  }] } }]);
  assert.equal(list.length, 1);
  assert.deepEqual([list[0].kind, list[0].description, list[0].offer, list[0].exclusionUrl], ["Promotion", "$20 off $99+ Almost Everything*", { amountOff: 20, minSpend: 99 }, "https://www.abercrombie.com/shop/LegalTerms?LEGAL_KEY=X"]);
  assert.throws(() => parseCoupons([{ errors: [{ message: "signed out" }] }]), /no list: signed out/);
});

test("coupon math: the price after your coupon, or how much more you need", () => {
  const c = liveCoupon();
  assert.deepEqual(applyCoupon(120, c), { after: 100 });
  assert.deepEqual(applyCoupon(37.18, c), { short: 61.82 });
  assert.deepEqual(applyCoupon(80, liveCoupon({ offer: { percentOff: 25 } })), { after: 60 });
  assert.equal(couponAdvice(120, [c]), '🎟️ $100 with your "$20 off $99+ Almost Everything*" coupon (unless the item is excluded)');
  assert.equal(couponAdvice(37.18, [c]), '🎟️ Add $61.82 more to use your "$20 off $99+ Almost Everything*" coupon');
  assert.equal(couponAdvice(50, []), null);
  // The coupon that saves the most wins.
  assert.match(couponAdvice(120, [c, liveCoupon({ id: "c2", description: "30% off", offer: { percentOff: 30 } })])!, /\$84 with your "30% off"/);
});

test("account watch: coupons are posted once, warned before expiry; bag markdowns / sold out / coupon unlocked", () => {
  const now = Date.UTC(2027, 0, 1);
  const st: AccountWatchState = { coupons: {}, couponList: [], couponsInitialized: false, bag: {}, bagInitialized: false, unlocked: {} };
  const c = liveCoupon();
  assert.deepEqual(couponEvents([c], st, now).map((e) => e.type), ["YOUR COUPON"], "first look: every current coupon, once");
  rememberCoupons(st, [c], now);
  assert.deepEqual(couponEvents([c], st, now), [], "nothing new");
  assert.deepEqual(couponEvents([liveCoupon({ id: "rotated-token" })], st, now), [], "A&F re-issues the same coupon with a new id: not new");
  assert.deepEqual(couponEvents([c, liveCoupon({ id: "c2", description: "30% off", badge: "30%" })], st, now).map((e) => e.type), ["NEW COUPON"]);
  const in2days = Date.UTC(2027, 0, 5, 4, 59);
  const exp = couponEvents([c], st, in2days);
  assert.deepEqual(exp.map((e) => [e.type, (e as any).when]), [["COUPON EXPIRING", "in 3 days"]]);
  st.coupons[couponKey(c)].warned.push("3d");
  assert.deepEqual(couponEvents([c], st, in2days), [], "3-day warning sent once");
  assert.equal((couponEvents([c], st, Date.UTC(2027, 0, 6, 12)) [0] as any).when, "within 24 hours");

  const line = (sku: string, price: number, soldOut = false) => ({
    shortSku: sku, orderItemId: "o", quantity: 1, name: `Item ${sku}`, size: "L", color: "Navy", soldOut, productId: "p", collectionId: "c", kicId: "KIC_1",
    price, originalPrice: 45, finalSale: false,
  });
  const bag1 = { lines: [line("a", 22.75), line("b", 14.43)], subtotal: 37.18, toFreeShipping: 61.82, promos: [] };
  assert.deepEqual(bagEvents(bag1, st, [c]), [], "first look at the bag: baseline only");
  rememberBag(st, bag1, [c]);
  const bag2 = { lines: [line("a", 18), line("b", 14.43, true), line("new", 70)], subtotal: 102.43, toFreeShipping: null, promos: [] };
  assert.deepEqual(bagEvents(bag2, st, [c]).map((e) => e.type), ["BAG PRICE DROP", "BAG SOLD OUT", "COUPON UNLOCKED"]);
  rememberBag(st, bag2, [c]);
  assert.deepEqual(bagEvents(bag2, st, [c]), [], "unlocked once, not every check");
  const msg = (buildAnfAccountDiscordPayload({ type: "BAG PRICE DROP", line: line("a", 18), was: 22.75 }, {}) as any).embeds[0];
  assert.equal(msg.title, "Item a");
  assert.equal(msg.description, "📉 **PRICE DROP IN YOUR BAG**");
  assert.ok(msg.thumbnail === undefined && (msg.image === undefined || /^https:/.test(msg.image.url)), "bag items use the large image");
  const mf = Object.fromEntries(msg.fields.map((x: any) => [x.name, x.value]));
  assert.deepEqual([mf.Price, mf.Was, mf.Off, mf.Size], ["**$18.00**", "~~$22.75~~", "**60%** of $45", "L · Navy"]);
  const cmsg = (buildAnfAccountDiscordPayload({ type: "YOUR COUPON", coupon: c }, {}, new Date(Date.UTC(2027, 0, 1))) as any).embeds[0];
  assert.equal(cmsg.title, "$20 off $99+ Almost Everything*");
  assert.equal(cmsg.description, "🎟️ **YOUR COUPON** · Just for you");
  const cf = Object.fromEntries(cmsg.fields.map((x: any) => [x.name, x.value]));
  assert.deepEqual([cf.Discount, cf.Minimum, cf.Expires], ["**$20 off**", "$99", "Jan 6, 11:59 PM ET (6 days left)"]);
  assert.match(cf.Links, /\[Exclusions\]/);
});

test("bag details: prices, subtotal, free-shipping gap and applied promos from the bag query", () => {
  const d = parseBagDetails({ data: {
    bagItems: { items: [{ item: { headers: {}, productContent: {
      name: "Premium Heavyweight 2.0 Tee", size: "L", color: "Sapphire", shortSku: "1", orderItemId: "9", quantity: 1, productId: "63766928", collectionId: "707731",
      kicId: "KIC_1", isFinalSale: false, productPrice: { originalPrice: "$45", discountPrice: "$22.75", originalUSD: 45, discountUSD: 22.75 },
    } } }] },
    orderTotals: { subTotalFmt: "$37.18" }, freeShippingProgressInfo: { isVisible: true, amountToFreeShipping: "61.82" },
    promoInfo: [{ promotionCode: "FITSAF", shortDesc: "FITSAF", amount: "-6.56" }],
  } });
  assert.deepEqual([d.lines[0].price, d.lines[0].originalPrice, d.subtotal, d.toFreeShipping], [22.75, 45, 37.18, 61.82]);
  assert.deepEqual(d.promos, [{ code: "FITSAF", desc: "FITSAF", amount: 6.56 }]);
});

test("watched-item prices: markdowns and your target; the first price is only a baseline", () => {
  assert.equal(watchPriceEvent(undefined, 85), null);
  assert.deepEqual(watchPriceEvent(undefined, 55, 60), { kind: "TARGET HIT", was: null }, "already under your target when you set it");
  assert.equal(watchPriceEvent(85, 85, 60), null);
  assert.equal(watchPriceEvent(63.75, 85), null, "a price going UP isn't sent");
  assert.deepEqual(watchPriceEvent(85, 63.75), { kind: "PRICE DROP", was: 85 });
  assert.deepEqual(watchPriceEvent(85, 59, 60), { kind: "TARGET HIT", was: 85 });
  assert.deepEqual(watchPriceEvent(59, 50, 60), { kind: "PRICE DROP", was: 59 }, "already under target: further drops are plain drops");
  const s = (price: string, memberPrice: string | null) => ({ price, memberPrice }) as AnfSku;
  assert.equal(lowestPrice([s("$85", null), s("$85", "$72.25")]), 72.25, "the app price counts");
  assert.equal(lowestPrice([]), null);
});

test("a pasted A&F category link → its category id", () => {
  const html = `<title>Men's Jeans &amp; Denim | Abercrombie &amp; Fitch</title><script>"ROOT_QUERY": {"category({\\"categoryId\\":\\"12236\\",\\"facet\\":[]})": {"productTotalCount": 75}}</script>`;
  assert.deepEqual(categoryFromPage(html), { id: "12236", name: "Men's Jeans & Denim", products: 75 });
  assert.equal(categoryFromPage("<title>Shirt</title>"), null);
});

test("bottoms can have their own sizes (M bottoms without M tops)", () => {
  for (const n of ["Linen-Blend Pull-On Short", "Essential Jogger", "Athletic Straight Jean", "High Rise Satin Maxi Set Skirt", "The A&F Sienna Mini Skort", "Mid Rise High-Leg Moderate Bottom", "Cargo Pants", "7 Inch Swim Trunk"]) {
    assert.ok(isBottom(n), `${n} is a bottom`);
  }
  for (const n of ["Short-Sleeve Essential Tee", "Short Sleeve Polo", "YPB neoKNIT MAX Full-Zip Hoodie", "Collarless Sweater Jacket", "Crochet-Style Ruffle Tank"]) {
    assert.ok(!isBottom(n), `${n} is not a bottom`);
  }
  const hunt = { name: "h", sizes: ["L", "XL"], bottomSizes: ["M", "L", "32"] };
  assert.deepEqual(huntSizesFor(hunt, "Essential Jogger"), ["M", "L", "32"]);
  assert.deepEqual(huntSizesFor(hunt, "Essential Hoodie"), ["L", "XL"]);
  assert.deepEqual(huntSizesFor({ name: "h", sizes: ["L"] }, "Essential Jogger"), ["L"], "no bottomSizes = bottoms use sizes");
});

test("@everyone only for the big ones, never on the first scan", () => {
  const hunt = { name: "h", everyone: { percentOff: 80, drop: 40 } };
  const d = (kind: any, pct: number, price: number, was: number | null = null) => ({ kind, pct, price, was });
  assert.equal(everyoneReason({ name: "h" }, d("PRICE ERROR", 90, 5), true), null, "off unless the hunt sets it");
  assert.equal(everyoneReason(hunt, d("PRICE ERROR", 90, 5), false), null, "never on the first scan");
  assert.equal(everyoneReason(hunt, d("PRICE ERROR", 90, 5), true), "possible price error · 90% off");
  assert.equal(everyoneReason(hunt, d("NEW DEAL", 82, 18), true), "82% off");
  assert.equal(everyoneReason(hunt, d("NEW DEAL", 70, 30), true), null);
  assert.equal(everyoneReason(hunt, d("PRICE DROP", 65, 30, 50), true), "price fell 40% ($50 → $30)");
  assert.equal(everyoneReason(hunt, d("PRICE DROP", 65, 40, 50), true), null, "a 20% drop isn't enough");
});

test("@everyone deal: content pings, allowed_mentions lets it through; normal deals can't ping", () => {
  const base: any = { kind: "NEW DEAL", name: "Tee", color: "", pdpUrl: "https://www.abercrombie.com/shop/us/p/x", collectionId: "1", kicId: "KIC_1-2-3-4", imageUrl: "", price: 9, original: 50, pct: 82, how: "clearance", was: null, lowest: false, sizes: ["L Regular ×3"] };
  const loud: any = buildAnfDealDiscordPayload("h", { ...base, everyone: "82% off" }, {});
  assert.match(loud.content, /^@everyone .*82% off.*Tee.*\$9/);
  assert.deepEqual(loud.allowed_mentions, { parse: ["everyone"] });
  const quiet: any = buildAnfDealDiscordPayload("h", base, {});
  assert.equal(quiet.content, undefined);
  assert.deepEqual(quiet.allowed_mentions, { parse: [] });
});

test("every product embed uses the large image, never a thumbnail", () => {
  const deal: any = { kind: "DEAL", name: "Tee", color: "", pdpUrl: "https://www.abercrombie.com/shop/us/p/x", collectionId: "1", kicId: "KIC_1-2-3-4", imageUrl: "https://img.abercrombie.com/is/image/anf/KIC_1-2-3-4_prod1.jpg?policy=product-large", price: 9, original: 50, pct: 82, how: "clearance", was: null, lowest: false, sizes: [] };
  const e: any = (buildAnfDealDiscordPayload("h", deal, {}) as any).embeds[0];
  assert.equal(e.image.url, deal.imageUrl);
  assert.equal(e.thumbnail, undefined);
  assert.deepEqual(productImage(""), {}, "no picture = no image block");
});

test("a hunt's sources key changes when a section is added, not when it's reordered", () => {
  const a = huntSourcesKey({ name: "h", categories: ["12835", "6570709"] });
  assert.equal(huntSourcesKey({ name: "h", categories: ["6570709", "12835"] }), a);
  assert.notEqual(huntSourcesKey({ name: "h", categories: ["6570709", "12835", "12204"] }), a);
  assert.equal(huntSourcesKey({ name: "h", categories: ["12835", "6570709"], sizes: ["M"] }), a, "sizes don't reset the hunt");
});

test("low-stock warning when every size of yours is nearly gone", () => {
  assert.equal(lowStockLine(["XL Regular ×1"]), "⚡ **Only 1 left** in your size — these go in minutes");
  assert.equal(lowStockLine(["L Regular ×2", "XL Regular ×3"]), "⚡ **Only 3 left** in your size — these go in minutes");
  assert.equal(lowStockLine(["L Regular ×2", "XL Regular ×40"]), null, "plenty in one size");
  assert.equal(lowStockLine([]), null);
});

test("deal queries can sort newest (fast lane) or cheapest (full scan)", () => {
  assert.match(buildCategoryQuery("12204", 0), /sort: "pricelow2high"/);
  assert.match(buildCategoryQuery("12204", 0, "newest"), /sort: "newest"/);
});

// ── Back in your size + in-store for sold-out deals ───────────────────────────
import { backEvent, backExpired, backInterval, enrollBack, pickDue, INTERVAL_MS, POSTED_WATCH_MS, MISSED_WATCH_MS, REALERT_GAP_MS, type BackWatch } from "./dealwatch";
import { yourSkus, livePriceOf, applySaleWave, limitEveryone, SALE_WAVE_MIN } from "./deals";
import { buildAnfDealStorePayload } from "../notifier";

const backInfo = { name: "Tee", collectionId: "1", pdpUrl: "https://www.abercrombie.com/shop/us/p/x", kicId: "KIC_1", original: 50, bagPct: 0, how: "clearance" };

test("back-in-size: the first check only records; a sold-out sent deal coming back alerts", () => {
  const now = 1_000_000_000;
  const w = enrollBack(undefined, { price: 10, posted: true, had: null, info: backInfo }, now);
  assert.equal(w.checked, 0, "never checked = due right away");
  assert.equal(w.until, now + POSTED_WATCH_MS);
  assert.equal(backEvent(w, true, now), null, "first check after a deploy: no flood");
  assert.equal(backEvent({ ...w, had: true }, false, now), "soldout");
  assert.equal(backEvent({ ...w, had: false }, true, now), "back");
  assert.equal(backEvent({ ...w, had: false, lastAlert: now - 60_000 }, true, now), null, "flapping stock doesn't re-ping");
  assert.equal(backEvent({ ...w, had: false, lastAlert: now - REALERT_GAP_MS }, true, now), "back");
  assert.equal(backEvent({ ...w, had: true, posted: false }, false, now), null, "never sent: selling out means nothing");
  assert.equal(backEvent({ ...w, had: false, posted: false }, true, now), "back", "a deal that never had your size: your size came in");
});

test("back-in-size: a missed-size deal watches 3 days; sending it upgrades to a week", () => {
  const now = 5_000_000_000;
  const miss = enrollBack(undefined, { price: 10, posted: false, had: false, info: backInfo }, now);
  assert.equal(miss.until, now + MISSED_WATCH_MS);
  assert.equal(miss.checked, now);
  const sent = enrollBack({ ...miss, lastAlert: now - 1 }, { price: 9, posted: true, had: true, info: backInfo }, now + 10);
  assert.equal(sent.posted, true);
  assert.equal(sent.until, now + 10 + POSTED_WATCH_MS);
  assert.equal(sent.lastAlert, now - 1, "keeps the re-alert gap");
  assert.equal(enrollBack(sent, { price: 9, posted: false, had: false, info: backInfo }, now + 20).posted, true, "a later size miss keeps it a sent deal");
});

test("back-in-size: sold-out sent deals are checked most; budget picks the most overdue", () => {
  const now = 10_000_000_000;
  const mk = (id: string, b: Partial<BackWatch>) => ({ id, back: { price: 10, until: now + 1e9, posted: false, had: false, checked: now, info: backInfo, ...b } as BackWatch });
  const hot = mk("hot", { posted: true, had: false, checked: now - INTERVAL_MS.postedSoldOut });
  const cold = mk("cold", { posted: false, had: false, checked: now - INTERVAL_MS.neverHad });
  const fresh = mk("fresh", { posted: true, had: false, checked: now - 60_000 });
  const instock = mk("instock", { posted: true, had: true, checked: now - 2 * INTERVAL_MS.inStock });
  const unknown = mk("unknown", { had: null, checked: 0 });
  assert.equal(backInterval(hot.back), INTERVAL_MS.postedSoldOut);
  assert.ok(INTERVAL_MS.postedSoldOut < INTERVAL_MS.inStock && INTERVAL_MS.inStock < INTERVAL_MS.neverHad);
  assert.deepEqual(pickDue([cold, fresh, hot, instock, unknown], now, 10).map((x) => x.id), ["unknown", "instock", "hot", "cold"], "equally overdue: the deal you were sent first");
  assert.equal(pickDue([cold, fresh, hot, instock, unknown], now, 2).length, 2, "never more than the budget");
  assert.ok(!pickDue([fresh], now, 10).length, "not due yet");
});

test("back-in-size watch ends after its window or when the price goes back up", () => {
  const w = enrollBack(undefined, { price: 10, posted: true, had: false, info: backInfo }, 0);
  assert.equal(backExpired(w, 10, 1), false);
  assert.equal(backExpired(w, 10.2, 1), false, "pennies of drift isn't a price rise");
  assert.equal(backExpired(w, 25, 1), true, "back to full price: no longer a deal");
  assert.equal(backExpired(w, undefined, POSTED_WATCH_MS + 1), true);
});

test("yourSkus keeps sold-out sizes (for the store look); livePriceOf applies the bag promo", () => {
  const sku = (size: string, length: string | null, inv: number, price = "$20") => ({ shortSku: `${size}${length}`, productId: "p", size, length, label: "", inventory: inv, inventoryStatus: "", available: inv > 0, orderNote: null, price, originalPrice: null, memberPrice: null, memberLabel: null });
  const col = { colorways: [], skus: [sku("L", "Regular", 0), sku("XL", "Regular", 2), sku("M", "Regular", 5)] } as any;
  const hunt = { name: "h", sizes: ["L", "XL"], lengths: ["Regular"] };
  assert.deepEqual(yourSkus(hunt, "p", col).map((s) => s.size), ["L", "XL"]);
  assert.deepEqual(sizesInStock(hunt, "p", col).map((s) => s.size), ["XL"]);
  assert.equal(livePriceOf([sku("L", null, 1, "$20")], 15, 99), 17);
  assert.equal(livePriceOf([], 0, 99), 99);
});

test("BACK IN SIZE embed says why; in-store embed lists your stores with the price caveat", () => {
  const base: any = { kind: "BACK IN SIZE", name: "Tee", color: "navy", pdpUrl: "https://www.abercrombie.com/shop/us/p/x?a=1", collectionId: "1", kicId: "KIC_1-2-3-4", imageUrl: "https://img/x.jpg", price: 9, original: 50, pct: 82, how: "clearance", was: null, lowest: false, sizes: ["L Regular ×1"], sentBefore: true };
  const e: any = (buildAnfDealDiscordPayload("Men's", base, {}) as any).embeds[0];
  assert.match(e.description, /🔁 \*\*BACK IN YOUR SIZE\*\*/);
  assert.match(e.description, /sold out in your size after you were sent it/);
  assert.match((buildAnfDealDiscordPayload("Men's", { ...base, sentBefore: false }, {}) as any).embeds[0].description, /Your size just came in/);

  const store: any = { storeNumber: "1", name: "The Mall At Millenia", city: "Orlando", state: "FL", distanceMiles: 12.4, phone: "813-555-0100", stock: [] };
  const p: any = buildAnfDealStorePayload("Men's", base, [{ store, size: "L Regular", qty: 2 }], {});
  const se = p.embeds[0];
  assert.match(se.description, /SOLD OUT ONLINE — IN STORE/);
  assert.match(se.description, /Store prices can differ/);
  assert.equal(se.fields.find((f: any) => f.name === "Your stores").value, "**Mall at Millenia, Orlando** — L Regular ×2 · 12 mi · 813-555-0100");
  assert.equal(se.image.url, "https://img/x.jpg");
  assert.deepEqual(p.allowed_mentions, { parse: [] });
});

test("sale wave: many 40%+ drops at once are price drops with one @everyone, not price errors", () => {
  const c = (id: string, price: number, was: number | null, errorBy?: "halved" | "deep"): any => ({ listing: { productId: id }, price, how: "", pct: 80, kind: errorBy ? "PRICE ERROR" : "PRICE DROP", was, lowest: false, ...(errorBy ? { errorBy } : {}) });
  const few = [c("a", 10, 40, "halved"), c("b", 20, 50)];
  assert.equal(applySaleWave(few), 0);
  assert.equal(few[0].kind, "PRICE ERROR", "one halving on its own can still be an error");
  const many = [c("deep", 2, 40, "deep"), ...Array.from({ length: SALE_WAVE_MIN }, (_, i) => c(`h${i}`, 10, 40, "halved"))];
  assert.equal(applySaleWave(many), SALE_WAVE_MIN + 1);
  assert.ok(many.slice(1).every((x) => x.kind === "PRICE DROP"), "halvings in a wave are drops");
  assert.equal(many[0].kind, "PRICE ERROR", "85%+ off stays a possible error");

  const items = Array.from({ length: 10 }, (_, i) => ({ kind: "PRICE DROP", everyone: i < 6 ? "price fell 60% ($40 → $16)" : i < 9 ? "82% off" : null as string | null }));
  const out = limitEveryone(items, 12);
  assert.equal(out[0].everyone, "A&F sale just started — 12 items marked down at once");
  assert.ok(out.filter((x) => x.everyone).length <= 3, "never more than 3 @everyone per scan");
  assert.ok(!out.some((x) => x.everyone?.startsWith("price fell")), "no per-item drop pings in a wave");

  const calm = limitEveryone(Array.from({ length: 6 }, () => ({ kind: "DEAL", everyone: "85% off" as string | null })), 0);
  assert.equal(calm.filter((x) => x.everyone).length, 3, "cap applies outside a wave too");
});
