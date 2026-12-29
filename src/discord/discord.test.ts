import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";

// Everything this file saves goes to a throwaway folder (state files are relative to cwd).
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "anf-bot-test-"));
process.chdir(TMP);
process.env.MONITOR_NO_RESTART = "1";
process.env.MONITOR_CONFIG_PATH = path.join(TMP, "config.json");

import { alertButtons, decodeId, encodeId, huntKey } from "./ids";
import { publicKeyFromHex, verifyDiscordRequest } from "./verify";
import { dealHidden, inQuietHours, muteProduct, muteWord, productMuted, resetPrefs, unmute, huntPaused, pauseHunt, setPause, phonePaused } from "./prefs";
import { lastedText, withBagButton, withStatus } from "./posts";
import { bestPriceView, liveView, postedPriceOf, storeRows, upsertField } from "./render";
import { durationText, parseDuration, optionsOf } from "./interact";
import { itemWord, refreshedPost } from "./actions";
import { setActiveHooksForTest } from "./hooks";
import { discordWebhookFor } from "../notifier";
import { checkSettings, readSettings, SettingsConflictError, updateSettings, writeSettings } from "../settings";
import { answer, runtime, startServer } from "./server";
import { COMMANDS } from "./commands";
import { appIdFromToken } from "./rest";
import { scoreName } from "./live";
import type { AnfSku } from "../anf/types";
import type { AnfCoupon } from "../anf/account";

const sku = (o: Partial<AnfSku>): AnfSku => ({
  shortSku: "1", productId: "p", size: "L", length: "Regular", label: "L X Regular", inventory: 5, inventoryStatus: "Available",
  available: true, orderNote: null, price: "$20", originalPrice: "$50", memberPrice: null, memberLabel: null, ...o,
});

const CONFIG = {
  stores: [],
  anf: {
    intervalSeconds: 45,
    watches: [{ name: "Home Alone Crew Sweatshirt", pdpUrl: "https://www.abercrombie.com/shop/us/p/home-alone-crew-sweatshirt-64218819?seq=01", productId: "64219319", collectionId: "728608", sizes: ["L"], lengths: ["Regular"], discord: ["HOME_ALONE"] }],
    deals: [{ name: "Men's Deals", categories: ["12202"], sizes: ["L"], discord: ["PRICE_DEALS"] }],
  },
};
fs.writeFileSync(process.env.MONITOR_CONFIG_PATH!, JSON.stringify(CONFIG, null, 2));

// ── ids ──────────────────────────────────────────────────────────────────────

test("button ids round-trip and every alert's buttons fit Discord's 100-char limit", () => {
  const ref = { collectionId: "7286081234", productId: "642193191234", ctx: `h${huntKey("Woman's Deals")}` as const };
  const p = decodeId(encodeId("abx", ref, "6788239411"));
  assert.deepEqual(p, { act: "abx", ...ref, extra: "6788239411" });
  for (const kind of ["restock", "instore", "deal", "priceerror", "pricewatch", "dealstore", "promo", "account", "report"] as const) {
    for (const r of alertButtons(kind, ref)) {
      assert.ok(r.components.length <= 5);
      for (const b of r.components) assert.ok((b.custom_id ?? "").length <= 100 && b.label.length <= 80);
    }
  }
  assert.equal(decodeId("rc|1|2|zz"), null, "unknown context is refused");
  assert.throws(() => encodeId("x", ref, "y".repeat(90)), /too long/);
});

test("a hunt key is stable and short", () => {
  assert.equal(huntKey("Men's Deals"), huntKey("Men's Deals"));
  assert.match(huntKey("Men's Deals"), /^[0-9a-f]{6}$/);
  assert.notEqual(huntKey("Men's Deals"), huntKey("Woman's Deals"));
});

// ── signatures ───────────────────────────────────────────────────────────────

test("only requests signed with Discord's key, and recent, are accepted", () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const hex = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(12).toString("hex");
  const key = publicKeyFromHex(hex);
  const body = Buffer.from('{"type":1}');
  const tsNow = String(Math.floor(Date.now() / 1000));
  const sig = crypto.sign(null, Buffer.concat([Buffer.from(tsNow), body]), privateKey).toString("hex");
  assert.equal(verifyDiscordRequest(key, sig, tsNow, body), true);
  assert.equal(verifyDiscordRequest(key, sig, tsNow, Buffer.from('{"type":2}')), false, "tampered body");
  assert.equal(verifyDiscordRequest(key, sig.replace(/^./, sig[0] === "a" ? "b" : "a"), tsNow, body), false, "bad signature");
  const old = String(Math.floor(Date.now() / 1000) - 3600);
  const oldSig = crypto.sign(null, Buffer.concat([Buffer.from(old), body]), privateKey).toString("hex");
  assert.equal(verifyDiscordRequest(key, oldSig, old, body), false, "replayed");
  assert.equal(verifyDiscordRequest(key, undefined, tsNow, body), false);
});

test("the app id comes out of the bot token", () => {
  const token = `${Buffer.from("123456789012345678").toString("base64")}.abc.def`;
  assert.equal(appIdFromToken(token), "123456789012345678");
  assert.equal(appIdFromToken("garbage"), null);
});

// ── who may click ────────────────────────────────────────────────────────────

test("only the owner can use buttons and commands; Discord's ping is answered", async () => {
  runtime.allowed = new Set(["111"]);
  assert.deepEqual(await answer({ id: "1", application_id: "a", type: 1, token: "t" }), { type: 1 });
  const denied = await answer({ id: "1", application_id: "a", type: 3, token: "t", member: { user: { id: "222" } }, data: { custom_id: "rc|1|2|w|" } });
  assert.equal(denied.type, 4);
  assert.match(denied.data.content, /Only the monitor's owner/);
  assert.equal(denied.data.flags, 64);
  const ac = await answer({ id: "1", application_id: "a", type: 4, token: "t", user: { id: "222" }, data: { name: "stock", options: [] } });
  assert.deepEqual(ac, { type: 8, data: { choices: [] } });
  const help = await answer({ id: "1", application_id: "a", type: 2, token: "t", user: { id: "111" }, data: { name: "help" } });
  assert.equal(help.type, 4);
  assert.equal(help.data.flags, 64, "replies are private");
});

// ── prefs ────────────────────────────────────────────────────────────────────

test("mutes hide deals by item or word, expire, and can be undone", () => {
  resetPrefs();
  const now = Date.now();
  muteProduct("123", "Satin Dress", now + 60_000);
  muteWord("Cardigan", null);
  assert.equal(dealHidden("123", "Satin Dress", now), "muted item");
  assert.equal(dealHidden("9", "Cropped Cardigan", now), 'muted word "cardigan"');
  assert.equal(dealHidden("9", "Crew Tee", now), null);
  assert.equal(productMuted("123", now + 120_000), false, "expired");
  assert.equal(unmute("cardigan"), '"cardigan"');
  assert.equal(dealHidden("9", "Cropped Cardigan", now), null);
});

test("pauses: a hunt, all deals, and the phone", () => {
  resetPrefs();
  const now = Date.now();
  pauseHunt("Men's Deals", now + 60_000);
  assert.equal(huntPaused("Men's Deals", now), true);
  assert.equal(huntPaused("Woman's Deals", now), false);
  setPause("deals", now + 60_000);
  assert.equal(huntPaused("Woman's Deals", now), true);
  setPause("phone", now + 1000);
  assert.equal(phonePaused(now), true);
  assert.equal(phonePaused(now + 5000), false);
});

test("quiet hours work across midnight, in the given timezone", () => {
  const q = { start: "23:00", end: "08:00", tz: "America/New_York", keepPriceErrors: true };
  assert.equal(inQuietHours(q, new Date("2026-12-28T05:00:00Z")), true); // 00:00 ET
  assert.equal(inQuietHours(q, new Date("2026-12-28T18:00:00Z")), false); // 13:00 ET
});

test("quiet hours edge: 07:30 ET is still quiet, 08:00 isn't", () => {
  const q = { start: "23:00", end: "08:00", tz: "America/New_York", keepPriceErrors: true };
  assert.equal(inQuietHours(q, new Date("2026-12-28T12:30:00Z")), true); // 07:30 ET
  assert.equal(inQuietHours(q, new Date("2026-12-28T13:00:00Z")), false); // 08:00 ET
  assert.equal(inQuietHours({ ...q, start: "09:00", end: "17:00" }, new Date("2026-12-28T15:00:00Z")), true); // 10:00 ET
});

// ── posts ────────────────────────────────────────────────────────────────────

test("a post's status line is replaced, never stacked; sold out disables Add to bag", () => {
  const e1 = withStatus({ description: "📉 **PRICE DROP** · Navy" }, "⛔ **SOLD OUT in your size** · 2:14 PM", 1);
  const e2 = withStatus(e1, "🔁 **BACK in your size** · 3:00 PM", 2);
  assert.equal(e2.description, "🔁 **BACK in your size** · 3:00 PM\n📉 **PRICE DROP** · Navy");
  assert.equal(e2.color, 2);
  const rows = alertButtons("deal", { collectionId: "1", productId: "2", ctx: "a" });
  const off = withBagButton(rows, false)!;
  assert.equal(off[0].components.find((b: any) => b.custom_id.startsWith("ab|")).disabled, true);
  assert.equal(off[0].components.find((b: any) => b.custom_id.startsWith("rc|")).disabled, undefined);
  assert.equal(lastedText(23 * 60_000), "23 min");
  assert.equal(lastedText(5 * 3_600_000), "5.0 h");
});

// ── render ───────────────────────────────────────────────────────────────────

test("live view: your sizes, price vs the post, sold-out detection", () => {
  const mine = [sku({ shortSku: "a", size: "L" }), sku({ shortSku: "b", size: "XL", available: false, inventory: 0 })];
  const own = [...mine, sku({ shortSku: "c", size: "M", inventory: 9 })];
  const v = liveView({ mine, own, whose: "x" }, 25, Date.now());
  assert.equal(v.soldOut, false);
  assert.equal(v.price, 20);
  assert.match(v.lines[0], /\$20\*\* · ⬇️ down from \$25/);
  assert.ok(v.lines.some((l) => l.includes("**L Regular** — 5 left")));
  assert.ok(v.lines.some((l) => l.includes("**XL Regular** — sold out")));
  assert.ok(v.lines.some((l) => l.startsWith("Other sizes in stock: M")));
  const out = liveView({ mine: [mine[1]], own, whose: "x" }, 20, Date.now());
  assert.equal(out.soldOut, true);
});

test("Recheck on a post: sold out turns it gray with the status line; back restores it", () => {
  const embed = { title: "Tee", description: "📉 **PRICE DROP**", color: 0x2ecc71, fields: [{ name: "Price", value: "**$20**" }, { name: "Links", value: "x" }] };
  const comps = alertButtons("deal", { collectionId: "1", productId: "p", ctx: "a" });
  const soldL = { col: {} as any, at: Date.now(), name: "Tee", pdpUrl: "", m: { mine: [sku({ available: false, inventory: 0 })], own: [sku({ available: false, inventory: 0 })], whose: "x" } };
  const r = refreshedPost(embed, comps, soldL);
  assert.equal(r.soldOut, true);
  assert.match(r.embed.description, /^⛔ \*\*SOLD OUT in your size\*\*/);
  assert.deepEqual(r.embed.fields.map((f: any) => f.name), ["Price", "🔄 Live check", "Links"]);
  const backL = { ...soldL, m: { mine: [sku({})], own: [sku({})], whose: "x" } };
  const r2 = refreshedPost(r.embed, r.components, backL);
  assert.match(r2.embed.description, /^🔁 \*\*BACK in your size\*\*/);
  assert.equal(r2.embed.fields.filter((f: any) => f.name === "🔄 Live check").length, 1, "one live block, replaced");
  assert.equal(r2.components![0].components.find((b: any) => b.custom_id.startsWith("ab|")).disabled, false);
});

test("posted price is read from the deal's Price field", () => {
  assert.equal(postedPriceOf({ fields: [{ name: "Price", value: "**$11.02**" }] }), 11.02);
  assert.equal(postedPriceOf({ description: "RESTOCK · Heather Gray · $85 (was $100)" }), 85);
});

test("upsertField puts the block before Links and replaces an old one", () => {
  const e = upsertField({ fields: [{ name: "A", value: "1" }, { name: "Links", value: "l" }] }, "B", "2");
  assert.deepEqual(e.fields.map((f: any) => f.name), ["A", "B", "Links"]);
  const e2 = upsertField(e, "B", "3");
  assert.deepEqual(e2.fields.map((f: any) => f.value), ["1", "3", "l"]);
});

test("best price stacks sale + in-bag promo + app price + the best reward", () => {
  const coupon = (o: Partial<AnfCoupon>): AnfCoupon => ({ id: "x", kind: "Reward", title: "", description: "15% off", badge: "", expiresText: "", expiresAt: null, exclusionUrl: null, offer: { percentOff: 15 }, ...o });
  const v = bestPriceView("Tee", [sku({ price: "$20", originalPrice: "$50" })], null, [coupon({}), coupon({ description: "$20 off $99+", offer: { amountOff: 20, minSpend: 99 } })], 10);
  assert.equal(v.lowest, 15.3); // 20 → 18 (bag) → 15.30 (15%)
  assert.ok(v.lines.some((l) => l.includes("extra 10% off → **$18**")));
  assert.ok(v.lines.some((l) => l.includes("add $81 more")));
  assert.ok(v.lines.some((l) => l.includes("Lowest you can pay: $15.30")));
  const m = bestPriceView("Tee", [sku({ price: "$20", memberPrice: "$12", memberLabel: "App Price" })], null, [], 0);
  assert.equal(m.lowest, 12);
});

test("store rows keep only your stores, nearest first, with stock", () => {
  const st = (n: string, d: number, q: number) => ({ storeNumber: n, name: `S${n}`, city: "", state: "", distanceMiles: d, stock: [{ shortSku: "1", quantity: q, status: "", asOf: "" }] });
  const rows = storeRows([st("3", 30, 2), st("1", 10, 0), st("2", 5, 4)], [sku({ shortSku: "1" })], ["1", "3"]);
  assert.deepEqual(rows.map((r) => [r.store.storeNumber, r.per.length]), [["1", 0], ["3", 1]]);
});

// ── small helpers ────────────────────────────────────────────────────────────

test("durations and option parsing", () => {
  assert.equal(parseDuration("2h", 0), 7_200_000);
  assert.equal(parseDuration("30m", 0), 1_800_000);
  assert.equal(parseDuration("forever", 5), null);
  assert.equal(parseDuration(undefined, 5), 5);
  assert.throws(() => parseDuration("soon", 0), /isn't a duration/);
  assert.equal(durationText(null), "until you unmute it");
  const o = optionsOf({ id: "", application_id: "", type: 2, token: "", data: { name: "watch", options: [{ type: 1, name: "add", options: [{ name: "item", value: "x", focused: true }] }] } });
  assert.deepEqual(o, { sub: ["add"], opts: { item: "x" }, focused: "item" });
});

test("'not for me' offers the item type at the end of the name", () => {
  assert.equal(itemWord("Satin Midi Dress"), "dress");
  assert.equal(itemWord("Curve Love Jeans"), "jean");
  assert.equal(itemWord("Classic Crew Sweatshirt"), "sweatshirt");
});

test("name matching for search/autocomplete", () => {
  assert.equal(scoreName("home alone crew", "Home Alone Crew Sweatshirt"), 1);
  assert.ok(scoreName("hoodie", "Essential Popover Hoodie") === 1);
  assert.ok(scoreName("blue jeans", "Ultra High Rise Jean") < 1);
});

test("with the bot up, alerts go through its webhook in the same channel (buttons work)", () => {
  const prev = process.env.DISCORD_WEBHOOK_HOME_ALONE;
  process.env.DISCORD_WEBHOOK_HOME_ALONE = "https://discord.com/api/webhooks/1/original";
  setActiveHooksForTest([{ label: "HOME_ALONE", channelId: "c", guildId: "g", id: "9", token: "tok" }]);
  assert.equal(discordWebhookFor("HOME_ALONE"), "https://discord.com/api/webhooks/9/tok");
  setActiveHooksForTest([]);
  assert.equal(discordWebhookFor("HOME_ALONE"), "https://discord.com/api/webhooks/1/original");
  delete process.env.DISCORD_WEBHOOK_HOME_ALONE;
  assert.equal(discordWebhookFor("HOME_ALONE"), undefined, "no original webhook → nothing (never a stray post)");
  if (prev) process.env.DISCORD_WEBHOOK_HOME_ALONE = prev;
});

// ── settings ─────────────────────────────────────────────────────────────────

test("settings edits are validated, saved atomically with a backup, and conflict-checked", () => {
  const { rev } = readSettings();
  assert.throws(() => updateSettings((c) => ((c.anf!.intervalSeconds = 5), "too fast")), /intervalSeconds must be >= 20/);
  assert.equal(readSettings().rev, rev, "a rejected edit changes nothing");
  updateSettings((c) => ((c.anf!.deals![0].minPercentOff = 70), "70%"));
  assert.equal(readSettings().config.anf!.deals![0].minPercentOff, 70);
  assert.ok(fs.existsSync(path.join(TMP, "config.prev.json")));
  assert.throws(() => writeSettings(readSettings().config, { expectRev: rev, reason: "stale" }), SettingsConflictError);
  assert.doesNotThrow(() => checkSettings(readSettings().config));
});

test("a Discord-only watch needs a Discord channel", () => {
  const c = JSON.parse(JSON.stringify(CONFIG));
  c.anf.watches[0].phone = false;
  assert.doesNotThrow(() => checkSettings(c));
  delete c.anf.watches[0].discord;
  assert.throws(() => checkSettings(c), /alert nowhere/);
});

test("every slash command definition is valid for Discord", () => {
  const names = new Set<string>();
  const walk = (opts: any[] | undefined, depth: number) => {
    for (const o of opts ?? []) {
      assert.match(o.name, /^[a-z0-9_-]{1,32}$/);
      assert.ok(o.description.length >= 1 && o.description.length <= 100, `${o.name}: description length ${o.description.length}`);
      assert.ok((o.choices ?? []).every((c: any) => c.name.length <= 100));
      if (o.type === 1) walk(o.options, depth + 1);
    }
    assert.ok((opts ?? []).length <= 25);
    // required options first (Discord rejects otherwise)
    const req = (opts ?? []).filter((o: any) => o.type !== 1).map((o: any) => !!o.required);
    assert.deepEqual(req, [...req].sort((a, b) => Number(b) - Number(a)));
  };
  for (const c of COMMANDS) {
    assert.ok(!names.has(c.name));
    names.add(c.name);
    assert.match(c.name, /^[a-z0-9_-]{1,32}$/);
    assert.ok(c.description.length <= 100);
    walk(c.options as any[], 0);
  }
});

// ── admin API (cli.py) ───────────────────────────────────────────────────────

test("admin API: no token → refused; with it → read and validated save", async () => {
  process.env.MONITOR_ADMIN_TOKEN = "t".repeat(40);
  const server = startServer(0);
  await new Promise((r) => server.once("listening", r));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  try {
    assert.equal((await fetch(`${base}/admin/config`)).status, 401);
    assert.equal((await fetch(`${base}/admin/config`, { headers: { Authorization: "Bearer wrong" } })).status, 401);
    const auth = { Authorization: `Bearer ${"t".repeat(40)}` };
    const got = (await (await fetch(`${base}/admin/config`, { headers: auth })).json()) as any;
    assert.equal(got.config.anf.watches[0].productId, "64219319");
    const bad = structuredClone(got.config);
    bad.anf.intervalSeconds = 1;
    const r1 = await fetch(`${base}/admin/config`, { method: "PUT", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ rev: got.rev, config: bad }) });
    assert.equal(r1.status, 400);
    assert.match(((await r1.json()) as any).error, /intervalSeconds/);
    const good = structuredClone(got.config);
    good.anf.deals[0].minPercentOff = 65;
    const r2 = await fetch(`${base}/admin/config`, { method: "PUT", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ rev: got.rev, config: good }) });
    assert.equal(r2.status, 200);
    const r3 = await fetch(`${base}/admin/config`, { method: "PUT", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ rev: got.rev, config: good }) });
    assert.equal(r3.status, 409, "stale rev");
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
    assert.equal((await fetch(`${base}/interactions`, { method: "POST", body: "{}" })).status, 503, "no bot key → refused");
  } finally {
    server.close();
  }
});

test("other colors that have your sizes in stock are listed", async () => {
  const { otherColorsLine } = await import("./render");
  const cw = (productId: string, color: string) => ({ productId, name: "Hoodie", color, kicId: "", storeItemNumber: null, webItemNumber: null, pdpUrl: "", imageUrl: "", gender: "M", hidden: false });
  const col: any = {
    collectionId: "1", pageProductId: "a", sizeHeading: "Size", lengthHeading: null, sizes: [], lengths: [],
    colorways: [cw("a", "olive"), cw("b", "heather gray"), cw("c", "navy")],
    skus: [
      sku({ shortSku: "1", productId: "a", available: false }),
      sku({ shortSku: "2", productId: "b", price: "$40" }),
      sku({ shortSku: "3", productId: "c", size: "S" }),
    ],
  };
  assert.equal(otherColorsLine(col, "a", [col.skus[0]]), "🎨 Your size in other colors: Heather Gray $40 (L Regular)");
  assert.equal(otherColorsLine(col, "a", []), null);
});

test("factory reset: template settings, bot looks kept, backup + undo point saved, prefs cleared", async () => {
  const { factoryResetSettings } = await import("../settings");
  const { clearPrefs, getPrefs, muteWord } = await import("./prefs");
  updateSettings((c) => ((c.anf!.discordUsername = "My Bot"), "name"));
  const before = readSettings().config;
  const tpl = path.join(TMP, "template.json");
  fs.writeFileSync(tpl, JSON.stringify({ stores: [], anf: { intervalSeconds: 45, watches: [], deals: [{ name: "Men's Deals", categories: ["12202"], discord: ["PRICE_DEALS"] }] } }));
  const { backup } = factoryResetSettings(tpl, new Date("2026-12-29T01:02:03Z"));
  assert.equal(backup, "config.backup-20261229-010203.json");
  const after = readSettings().config;
  assert.equal(after.anf!.watches.length, 0);
  assert.equal(after.anf!.discordUsername, "My Bot");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(TMP, backup), "utf-8")), before);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(TMP, "config.prev.json"), "utf-8")), before, "/settings undo restores it");
  muteWord("dress", null);
  clearPrefs();
  assert.equal(Object.keys(getPrefs().mutedWords).length, 0);
  assert.throws(() => factoryResetSettings(path.join(TMP, "missing.json")), /template/);
});

test("item numbers match a colorway's store #, web # or KIC (digits only)", async () => {
  const { colorwayHasNumber } = await import("./live");
  const cw = { kicId: "KIC_122-6738-01744-220", storeItemNumber: "122-488-01744-220", webItemNumber: "718683/122-6738-01744-220" };
  assert.equal(colorwayHasNumber(cw, "122-488-01744-220"), true);
  assert.equal(colorwayHasNumber(cw, "122-6738-01744-220"), true);
  assert.equal(colorwayHasNumber(cw, "122-488-01754-478"), false);
  assert.equal(colorwayHasNumber({ kicId: "", storeItemNumber: null, webItemNumber: null }, "122-488-01744-220"), false);
});

test("a saved change reaches the running monitor live (no restart)", async () => {
  const { setLiveConfig, liveAnf, liveVersion } = await import("../liveconfig");
  setLiveConfig(JSON.parse(JSON.stringify(readSettings().config)));
  const v = liveVersion();
  updateSettings((c) => ((c.anf!.deals![0].minPercentOff = 55), "55%"));
  assert.equal(liveVersion(), v + 1);
  assert.equal(liveAnf().deals![0].minPercentOff, 55);
});

test("price-error rules per hunt: off, custom %, custom $, no ping", async () => {
  const { findDeals, everyoneReason } = await import("../anf/deals");
  const l = { productId: "1", name: "Tee", collectionId: "c", kicId: "", pdpUrl: "", department: "men's", kids: false, original: 50, sale: 9, member: null, memberLabel: null, flag: "clearance", bagPct: 0, promo: null };
  const base = { name: "H", categories: ["1"], discord: ["X"], minPercentOff: 60 };
  assert.equal(findDeals(base, [l], {})[0].kind, "NEW DEAL"); // 82% off: under the default 85
  assert.equal(findDeals({ ...base, priceErrors: { percentOff: 80 } }, [l], {})[0].kind, "PRICE ERROR");
  assert.equal(findDeals({ ...base, priceErrors: { under: 10 } }, [l], {})[0].kind, "PRICE ERROR");
  assert.equal(findDeals({ ...base, priceErrors: false }, [{ ...l, sale: 2 }], {})[0].kind, "NEW DEAL");
  const pe = { kind: "PRICE ERROR" as const, pct: 90, price: 5, was: null };
  assert.match(everyoneReason({ ...base, everyone: { percentOff: 95 } }, pe, true)!, /price error/);
  assert.equal(everyoneReason({ ...base, everyone: { percentOff: 95 }, priceErrors: { ping: false } }, pe, true), null);
});

test("'add back what's missing' keeps what you have and adds only what's gone", async () => {
  const { mergeMissing } = await import("./manage");
  const now = { stores: [], anf: { intervalSeconds: 45, watches: [{ name: "A", productId: "1" }], deals: [{ name: "Men's Deals", minPercentOff: 50 }] } } as any;
  const old = { stores: [], anf: { intervalSeconds: 45, watches: [], deals: [{ name: "Men's Deals", minPercentOff: 60 }, { name: "Woman's Deals" }], accountAlerts: { discord: ["P"] }, report: { times: ["09:00"], timezone: "America/New_York", discord: ["H"] } } } as any;
  const { config, added } = mergeMissing(now, old);
  assert.deepEqual(added, ["hunt Woman's Deals", "coupon + bag alerts", "snapshot report"]);
  assert.equal(config.anf!.deals![0].minPercentOff, 50, "your current Men's settings are kept");
  assert.equal(config.anf!.watches.length, 1);
});

test("channel labels from channel names", async () => {
  const { labelFromName } = await import("./hooks");
  assert.equal(labelFromName("womens-deals"), "WOMENS_DEALS");
  assert.equal(labelFromName("💸 price drops"), "PRICE_DROPS");
  assert.equal(labelFromName("✨"), "CHANNEL");
});
