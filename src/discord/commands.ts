// Slash commands: look things up, and run the whole monitor from Discord.
// Registered per server (instant), re-registered only when this list changes.

import fs from "fs";
import path from "path";
import { readSince } from "../anf/journal";
import { fmt, percentOff, sizeText, yourSkus, type DealListing } from "../anf/deals";
import { lowestPrice } from "../anf/monitor";
import { liveConfigPath } from "../config";
import { readSettings, readSettingsText, updateSettings, writeSettings } from "../settings";
import type { AnfDealHunt } from "../anf/types";
import type { MonitorConfig } from "../types";
import { APPLY_NOTE, bagMessage, bestDeals, deleteWatch, labelsFor, load, refreshedPost, rewardsMessage, saveWatch, statusEmbed, storeCheck } from "./actions";
import { labelsForChannel, activeHooks, hookUrl } from "./hooks";
import { alertButtons, button, decodeId, encodeId, row, type ItemRef } from "./ids";
import { T, durationText, optionsOf, parseDuration, privately, reply, say, type Done, type Interaction, type Out } from "./interact";
import { anfConfig, ctxFor, forgetConfigCache, huntForGender, liveBatch, liveCollection, liveSearch, liveStores, PickError, resolveItem, scoreName, watchesFor } from "./live";
import { recentPosts } from "./posts";
import { getPrefs, muteProduct, muteWord, pauseHunt, resumeHunt, setPause, setQuiet, unmute } from "./prefs";
import { COLOR, dealListLines, productEmbed, ts, type DealRow } from "./render";
import { anfStoreName, postDiscord } from "../notifier";
import { HUNT_SUBS, MANAGE_COMMANDS, SETTINGS_SUBS, WATCH_SUBS, manageSuggest, onManageCommand, onManageComponent } from "./manage";
import { readStoreLocation } from "../anf/monitor";
import type { AnfStoreWatch } from "../anf/types";

// ── Definitions ──────────────────────────────────────────────────────────────

const STR = 3, INT = 4, BOOL = 5, NUM = 10, SUB = 1;
const item = (description = "Item name, A&F link (+ item # if you have it), or pick from the list") => ({ type: STR, name: "item", description, required: true, autocomplete: true });
const huntOpt = (required = true) => ({ type: STR, name: "hunt", description: "Which deal hunt", required, autocomplete: true });
const dur = (description: string) => ({ type: STR, name: "for", description, required: false });

export const COMMANDS = [
  { name: "stock", description: "Live stock + price of an item, with buttons", options: [item()] },
  { name: "instore", description: "Which of your stores have an item right now", options: [item(), { type: INT, name: "radius", description: "Miles around you (default: your stores)", min_value: 5, max_value: 250 }] },
  {
    name: "search", description: "Search A&F for deals in your sizes", options: [
      { type: STR, name: "query", description: "What to look for, e.g. hoodie", required: true },
      { type: INT, name: "min_off", description: "At least this % off", min_value: 0, max_value: 95 },
      { type: NUM, name: "max_price", description: "At or under this price ($)", min_value: 1 },
      { type: STR, name: "who", description: "Men's or women's (default: both)", choices: [{ name: "Men's", value: "men's" }, { name: "Women's", value: "women's" }] },
    ],
  },
  {
    name: "watch", description: "Restock + price watches", options: [
      { type: SUB, name: "add", description: "Watch an item for your size + markdowns", options: [
        item(),
        { type: STR, name: "where", description: "Where alerts go", choices: [{ name: "Discord only", value: "discord" }, { name: "Phone + Discord", value: "phone" }] },
        { type: NUM, name: "target", description: "Also tell me at/under this price ($)", min_value: 1 },
        { type: STR, name: "sizes", description: "e.g. L, XL Regular (default: your hunt's sizes)" },
        { type: BOOL, name: "auto_cart", description: "Add it to your bag the moment it restocks" },
        { type: BOOL, name: "stock_pings", description: "Ping on every unit-count change too" },
        { type: BOOL, name: "in_store", description: "Also check your stores (same stores as your other watches/hunts)" },
      ] },
      { type: SUB, name: "stores", description: "Turn in-store checks on/off for a watch, and pick the stores", options: [
        { type: STR, name: "watch", description: "Which watch", required: true, autocomplete: true },
        { type: BOOL, name: "on", description: "On or off", required: true },
        { type: INT, name: "radius", description: "Miles around you to look (default: same as your other stores)", min_value: 5, max_value: 250 },
      ] },
      { type: SUB, name: "list", description: "Your watches" },
      { type: SUB, name: "remove", description: "Stop watching an item", options: [{ type: STR, name: "watch", description: "Which watch", required: true, autocomplete: true }] },
      { type: SUB, name: "target", description: "Set or clear a target price", options: [{ type: STR, name: "watch", description: "Which watch", required: true, autocomplete: true }, { type: NUM, name: "price", description: "Target $ (0 clears it)", required: true, min_value: 0 }] },
    ],
  },
  {
    name: "hunt", description: "Deal hunts", options: [
      { type: SUB, name: "list", description: "Your deal hunts and their rules" },
      { type: SUB, name: "set", description: "Change a hunt's rules", options: [
        huntOpt(),
        { type: INT, name: "min_off", description: "Post at this % off or more", min_value: 10, max_value: 95 },
        { type: NUM, name: "max_price", description: "…or at/under this price (0 = no price rule)", min_value: 0 },
        { type: STR, name: "sizes", description: "Top sizes, e.g. L, XL" },
        { type: STR, name: "bottom_sizes", description: "Bottom sizes, e.g. M, 32, 30" },
        { type: STR, name: "lengths", description: "e.g. Regular, 32" },
        { type: INT, name: "everyone_off", description: "@everyone at this % off or more (0 = off)", min_value: 0, max_value: 100 },
      ] },
      { type: SUB, name: "exclude", description: "Never post items with this word", options: [huntOpt(), { type: STR, name: "word", description: "e.g. sock", required: true }] },
      { type: SUB, name: "unexclude", description: "Stop excluding a word", options: [huntOpt(), { type: STR, name: "word", description: "The excluded word", required: true }] },
      { type: SUB, name: "pause", description: "Pause a hunt", options: [huntOpt(), dur("How long: 2h, 1d… (default 2h)")] },
      { type: SUB, name: "resume", description: "Resume a paused hunt", options: [huntOpt()] },
    ],
  },
  {
    name: "mute", description: "Hide items or words from deal posts (and quiet an item's pings)", options: [
      { type: SUB, name: "item", description: "Mute one item", options: [item(), dur("How long: 8h, 7d, forever (default forever)")] },
      { type: SUB, name: "word", description: "Hide every deal with this word, e.g. dress", options: [{ type: STR, name: "word", description: "Word or phrase", required: true }, dur("How long (default forever)")] },
      { type: SUB, name: "list", description: "What's muted" },
      { type: SUB, name: "remove", description: "Unmute", options: [{ type: STR, name: "what", description: "Item or word", required: true, autocomplete: true }] },
    ],
  },
  {
    name: "quiet", description: "Quiet hours — no @everyone overnight", options: [
      { type: SUB, name: "set", description: "Set quiet hours", options: [
        { type: STR, name: "start", description: "e.g. 23:00", required: true },
        { type: STR, name: "end", description: "e.g. 08:00", required: true },
        { type: BOOL, name: "price_errors", description: "Still ping for a possible price error (default yes)" },
      ] },
      { type: SUB, name: "off", description: "Turn quiet hours off" },
    ],
  },
  {
    name: "pause", description: "Pause deal posts or phone pings for a while", options: [
      { type: STR, name: "what", description: "What to pause", required: true, choices: [{ name: "Deal posts", value: "deals" }, { name: "Phone pings (restocks still post to Discord)", value: "phone" }, { name: "Both", value: "all" }] },
      dur("How long: 30m, 2h, 1d (default 2h, max 7d)"),
    ],
  },
  { name: "resume", description: "Resume what /pause paused", options: [{ type: STR, name: "what", description: "What to resume", required: true, choices: [{ name: "Deal posts", value: "deals" }, { name: "Phone pings", value: "phone" }, { name: "Both", value: "all" }] }] },
  {
    name: "deals", description: "What the deal hunter found", options: [
      { type: SUB, name: "today", description: "Everything posted today" },
      { type: SUB, name: "best", description: "Best deals in your sizes right now (re-checked live)", options: [huntOpt(false)] },
    ],
  },
  { name: "bag", description: "Your A&F bag (read-only)" },
  { name: "rewards", description: "Your A&F rewards and coupons" },
  { name: "status", description: "Is everything running?" },
  { name: "test", description: "Post a test alert with buttons in this channel" },
  { name: "help", description: "What every button and command does" },
  { name: "reset", description: "Factory reset the monitor's settings (asks first; /settings undo brings them back)" },
  {
    name: "settings", description: "The monitor's settings", options: [
      { type: SUB, name: "show", description: "A summary" },
      { type: SUB, name: "export", description: "Download the settings file" },
      { type: SUB, name: "undo", description: "Put back the settings from before the last change" },
    ],
  },
];

// Everything else cli.py can do (manage.ts), merged in.
for (const c of COMMANDS as any[]) {
  if (c.name === "watch") c.options.push(...WATCH_SUBS);
  if (c.name === "hunt") c.options.push(...HUNT_SUBS);
  if (c.name === "settings") c.options.push(...SETTINGS_SUBS);
}
(COMMANDS as any[]).push(...MANAGE_COMMANDS);

// ── Helpers ──────────────────────────────────────────────────────────────────

const words = (s: string | undefined) => (s ?? "").split(/[,/]+|\s+(?=\S)/).map((x) => x.trim()).filter(Boolean);
const sizeList = (s: string | undefined) => words(s).map((x) => x.toUpperCase());
const lengthList = (s: string | undefined) => words(s).map((x) => x.charAt(0).toUpperCase() + x.slice(1).toLowerCase());

function hunt(name: string): AnfDealHunt {
  const h = (anfConfig().deals ?? []).find((x) => x.name === name) ?? (anfConfig().deals ?? []).find((x) => x.name.toLowerCase() === String(name).toLowerCase());
  if (!h) throw new Error(`no deal hunt called "${name}"`);
  return h;
}

function editHunt(name: string, fn: (h: AnfDealHunt) => string): string {
  const real = hunt(name).name;
  const what = updateSettings((c: MonitorConfig) => {
    const h = c.anf!.deals!.find((x) => x.name === real)!;
    return `${real}: ${fn(h)}`;
  });
  forgetConfigCache();
  return what;
}

export function huntRule(h: AnfDealHunt): string {
  const sizes = `${h.sizes?.length ? h.sizes.join("/") : "any size"}${h.bottomSizes?.length ? ` · bottoms ${h.bottomSizes.join("/")}` : ""}${h.lengths?.length ? ` · ${h.lengths.join("/")}` : ""}`;
  const e = h.everyone ? ` · @everyone ${h.everyone.percentOff ? `${h.everyone.percentOff}%+` : ""}${h.everyone.drop ? ` / fell ${h.everyone.drop}%` : ""}` : "";
  return `${h.minPercentOff ?? 60}%+ off${h.maxPrice !== undefined ? ` or ≤ ${fmt(h.maxPrice)}` : ""} · ${sizes}${h.exclude?.length ? ` · excludes ${h.exclude.length} words` : ""}${e}`;
}

// A product card (ephemeral): live sizes + price, the deal buttons.
async function card(ref: ItemRef, title?: string): Promise<Done> {
  const l = await load(ref, true);
  const base = productEmbed(l.col, ref.productId, { title, lines: [`-# ${l.m.whose}`] });
  const r = refreshedPost(base, undefined, l);
  const kind = watchesFor(ref.productId).length ? "pricewatch" : "deal";
  const buttons = alertButtons(kind, ref).map((rw) => ({ ...rw, components: rw.components.filter((b) => !String(b.custom_id ?? "").startsWith("nf|")) })).filter((rw) => rw.components.length);
  return { message: { embeds: [r.embed], components: buttons } };
}

async function itemRef(input: string): Promise<ItemRef> {
  const r = await resolveItem(input);
  const { col } = await liveCollection(r.collectionId, r.productId, r.pdpUrl);
  return { collectionId: r.collectionId, productId: r.productId, ctx: ctxFor(r.productId, col) };
}

function startOfDay(tz: string, now = new Date()): number {
  const p = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const n = (t: string) => Number(p.find((x) => x.type === t)!.value);
  return now.getTime() - ((n("hour") * 60 + n("minute")) * 60 + n("second")) * 1000 - now.getMilliseconds();
}

const tz = () => anfConfig().report?.timezone ?? "America/New_York";

// The stores your other watches / hunts use (same picks), else every store within 50 mi.
export function defaultStores(): AnfStoreWatch {
  const a = anfConfig();
  const st = a.watches.find((w) => w.stores)?.stores ?? (a.deals ?? []).find((h) => h.stores)?.stores;
  return st ? JSON.parse(JSON.stringify(st)) : { radiusMiles: Number((a as { lastRadius?: number }).lastRadius) || 50, storeNumbers: [] };
}

function storesText(st: AnfStoreWatch): string {
  return st.storeNumbers.length ? st.storeNumbers.map((n) => st.storeNames?.[n] ?? `#${n}`).join(", ") : `every store within ${st.radiusMiles} mi`;
}

function setWatchStores(productId: string, stores: AnfStoreWatch | null): string {
  const what = updateSettings((c) => {
    const ws = c.anf!.watches.filter((w) => w.productId === productId);
    if (!ws.length) throw new Error("pick one of your watches from the list");
    for (const w of ws) stores ? (w.stores = stores) : delete w.stores;
    return stores ? `in-store on for ${ws[0].name}: ${storesText(stores)}` : `in-store off for ${ws[0].name}`;
  });
  forgetConfigCache();
  return what;
}

// On: saves your usual stores right away, then offers the stores near you to fine-tune.
async function watchStores(productId: string, on: boolean, radius?: number): Promise<Done> {
  const w = watchesFor(productId)[0];
  if (!w) throw new Error("pick one of your watches from the list");
  if (!on) return { message: { content: `🏬 ${setWatchStores(productId, null)}.\n${APPLY_NOTE}` } };
  if (!readStoreLocation()) throw new Error("in-store checks need your location on the server (ANF_STORE_LOCATION) — set it in cli.py → store setup");
  const base = w.stores ?? defaultStores();
  const st: AnfStoreWatch = { ...base, radiusMiles: radius ?? base.radiusMiles };
  // Stores near you that carry this item's sizes (one request), nearest first.
  const ref = { collectionId: w.collectionId ?? "", productId, ctx: "w" as const };
  const l = await load(ref);
  const skus = (l.m.mine.length ? l.m.mine : l.m.own).map((x) => x.shortSku);
  const { stores } = await liveStores(skus, st.radiusMiles, l.pdpUrl);
  const near = [...stores].sort((a, b) => a.distanceMiles - b.distanceMiles).slice(0, 25);
  // Keep only picks that are still in range.
  st.storeNumbers = st.storeNumbers.filter((n) => near.some((x) => x.storeNumber === n));
  st.storeNames = Object.fromEntries(st.storeNumbers.map((n) => [n, anfStoreName(near.find((x) => x.storeNumber === n)!)]));
  const saved = setWatchStores(productId, st);
  if (!near.length) return { message: { content: `🏬 ${saved} — but A&F lists no stores within ${st.radiusMiles} mi of you. Try a bigger \`radius\`.\n${APPLY_NOTE}` } };
  return {
    message: {
      content: `🏬 ${saved}.\nWant different stores? Pick them below (pick none = every store within ${st.radiusMiles} mi).\n${APPLY_NOTE}`,
      components: [{
        type: 1,
        components: [{
          type: 3, custom_id: encodeId("wst", ref, String(st.radiusMiles)), placeholder: "Stores to check", min_values: 0, max_values: near.length,
          options: near.map((x) => ({ label: anfStoreName(x).slice(0, 100), description: `${Math.round(x.distanceMiles)} mi${x.city ? ` · ${x.city}` : ""}`.slice(0, 100), value: x.storeNumber, default: st.storeNumbers.includes(x.storeNumber) })),
        }],
      }],
    },
  };
}

// A near-miss (discontinued link, item # not exact) → a pick-list instead of an error.
async function pickable(fn: () => Promise<Done>): Promise<Done> {
  try {
    return await fn();
  } catch (err) {
    if (!(err instanceof PickError)) throw err;
    return {
      message: {
        content: `🔎 ${err.message}`,
        components: [{ type: 1, components: [{ type: 3, custom_id: encodeId("pick"), placeholder: "Pick the item (opens it with Watch, Add to bag, Stores…)", options: err.options }] }],
      },
    };
  }
}

// ── Handlers ─────────────────────────────────────────────────────────────────

export async function onCommand(i: Interaction): Promise<Out> {
  const managed = await onManageCommand(i);
  if (managed) return managed;
  const { sub, opts } = optionsOf(i);
  const name = i.data?.name;
  const s = sub[0];
  switch (name) {
    case "stock":
      return privately(() => pickable(async () => card(await itemRef(opts.item))));
    case "instore":
      return privately(() => pickable(async () => {
        const ref = await itemRef(opts.item);
        const l = await load(ref);
        if (opts.radius) l.m.stores = { radiusMiles: opts.radius, storeNumbers: [] };
        const st = await storeCheck(l);
        return { message: { embeds: [productEmbed(l.col, ref.productId, { title: `🏬 ${l.name}`, lines: [`-# ${l.m.whose}`, ...st.lines], color: st.any ? COLOR.ok : COLOR.gray })] } };
      }));
    case "search":
      return privately(() => search(opts));
    case "watch":
      return watchCmd(s, opts, i);
    case "hunt":
      return huntCmd(s, opts);
    case "mute":
      return muteCmd(s, opts);
    case "quiet": {
      if (s === "off") {
        setQuiet(null);
        return say("🌙 Quiet hours off.");
      }
      const ok = (t: string) => /^([01]?\d|2[0-3]):[0-5]\d$/.test(t);
      if (!ok(opts.start) || !ok(opts.end)) return say("⚠️ Use 24-hour times like 23:00 and 08:00.");
      const pad = (t: string) => t.padStart(5, "0");
      setQuiet({ start: pad(opts.start), end: pad(opts.end), tz: tz(), keepPriceErrors: opts.price_errors ?? true });
      return say(`🌙 Quiet hours **${pad(opts.start)}–${pad(opts.end)}** (${tz()}): deal posts still go, but no @everyone${opts.price_errors ?? true ? " — except a possible price error" : ""}. Restock alerts are never quieted.`);
    }
    case "pause": {
      const ms = parseDuration(opts.for, 2 * 3_600_000);
      if (ms === null || ms > 7 * 86_400_000) return say("⚠️ Pause for at most 7 days (e.g. 2h, 1d).");
      const until = Date.now() + ms;
      if (opts.what !== "phone") setPause("deals", until);
      if (opts.what !== "deals") setPause("phone", until);
      return say(`⏸️ Paused ${opts.what === "all" ? "deal posts and phone pings" : opts.what === "deals" ? "deal posts" : "phone pings"} until ${ts(until, "f")} (${durationText(ms)}).${opts.what !== "deals" ? " Restocks still post to Discord on watches that have a channel." : ""} \`/resume\` to undo.`);
    }
    case "resume":
      if (opts.what !== "phone") setPause("deals", null);
      if (opts.what !== "deals") setPause("phone", null);
      return say(`▶️ Resumed ${opts.what === "all" ? "everything" : opts.what === "deals" ? "deal posts" : "phone pings"}.`);
    case "deals":
      if (s === "best") return privately(async () => ({ message: await bestDeals(opts.hunt ? hunt(opts.hunt).name : undefined) }));
      return privately(async () => ({ message: dealsToday() }));
    case "bag":
      return privately(async () => ({ message: await bagMessage() }));
    case "rewards":
      return privately(async () => ({ message: await rewardsMessage() }));
    case "status":
      return reply({ embeds: [statusEmbed()] });
    case "test":
      return privately(() => testPost(i));
    case "help":
      return reply({ embeds: [helpEmbed()] });
    case "settings":
      return settingsCmd(s);
    case "reset":
      return reply(resetPrompt());
    default:
      return say("Unknown command — it may be from an older version. Try /help.");
  }
}

async function search(opts: Record<string, any>): Promise<Done> {
  const q = String(opts.query ?? "").trim();
  if (q.length < 2) throw new Error("type at least 2 letters");
  const results = (await liveSearch(q)).filter((l) => !l.kids && (!opts.who || l.department === opts.who));
  const priced = results
    .map((l) => ({ l, price: Math.min(...[l.member, l.sale !== null && l.bagPct ? Math.round(l.sale * (100 - l.bagPct)) / 100 : l.sale, l.original].filter((x): x is number => x !== null)) }))
    .filter((x) => Number.isFinite(x.price))
    .map((x) => ({ ...x, pct: percentOff(x.price, x.l.original) }))
    .filter((x) => (opts.min_off === undefined || x.pct >= opts.min_off) && (opts.max_price === undefined || x.price <= opts.max_price))
    .sort((a, b) => b.pct - a.pct || a.price - b.price);
  if (!priced.length) return { message: { content: `Nothing on A&F for "${q}" matches${opts.min_off ? ` ${opts.min_off}%+ off` : ""}${opts.max_price ? ` ≤ ${fmt(opts.max_price)}` : ""}.` } };
  // Your sizes, live, for the top 8 (one request).
  const top = priced.slice(0, 8);
  const cols = await liveBatch(top.map((x) => ({ collectionId: x.l.collectionId, productId: x.l.productId })), top[0].l.pdpUrl);
  const rows: Array<DealRow & { l: DealListing }> = [];
  for (const x of top) {
    const col = cols.get(x.l.productId);
    const h = huntForGender(x.l.department === "men's" ? "M" : x.l.department === "women's" ? "F" : null);
    const mine = col ? (h ? yourSkus(h, x.l.productId, col, x.l.name) : col.skus.filter((s) => s.productId === x.l.productId)).filter((s) => s.available) : [];
    rows.push({ l: x.l, name: x.l.name, price: mine.length ? Math.min(x.price, lowestPrice(mine) ?? Infinity) : x.price, original: x.l.original, sizes: col ? (mine.length ? `🟢 ${mine.map(sizeText).join(", ")}` : "⚫ not in your size") : "", url: x.l.pdpUrl.split("?")[0] });
  }
  for (const x of priced.slice(8, 15)) rows.push({ l: x.l, name: x.l.name, price: x.price, original: x.l.original, sizes: "", url: x.l.pdpUrl.split("?")[0] });
  const options = rows.slice(0, 25).map((r) => ({ label: r.name.slice(0, 100), description: `${fmt(r.price)}${r.original ? ` · ${percentOff(r.price, r.original)}% off` : ""}`.slice(0, 100), value: `p:${r.l.collectionId}:${r.l.productId}` }));
  return {
    message: {
      embeds: [{ title: `🔎 "${q}" — ${priced.length} result${priced.length === 1 ? "" : "s"}`, color: COLOR.info, description: dealListLines(rows).join("\n").slice(0, 4096), footer: { text: "Best % off first · top 8 checked live for your sizes" } }],
      components: [{ type: 1, components: [{ type: 3, custom_id: encodeId("pick"), placeholder: "Open one (stock, bag, stores, watch)…", options }] }],
    },
  };
}

async function watchCmd(s: string, opts: Record<string, any>, i: Interaction): Promise<Out> {
  if (s === "list") {
    const ws = anfConfig().watches;
    return reply({ embeds: [{ title: `👀 Watches (${ws.length})`, color: COLOR.info, description: ws.map((w) => `**${w.name}** — ${(w.sizeLabels ?? w.sizes).join(", ") || "all sizes"}${w.targetPrice ? ` · 🎯 ${fmt(w.targetPrice)}` : ""} · ${w.phone === false ? "Discord only" : "phone"}${w.discord?.length ? ` + ${w.discord.join(", ")}` : ""}${w.autoCart ? " · auto-cart" : ""}${w.stores ? " · in-store" : ""}`).join("\n").slice(0, 4096) || "No watches." }] });
  }
  if (s === "remove") return privately(async () => ({ message: { content: `🗑️ ${deleteWatch(String(opts.watch))}.\n${APPLY_NOTE}` } }));
  if (s === "stores") return privately(() => watchStores(String(opts.watch), !!opts.on, opts.radius));
  if (s === "target") {
    return privately(async () => {
      const pid = String(opts.watch);
      if (!watchesFor(pid).length) throw new Error("pick one of your watches from the list");
      const price = Number(opts.price);
      updateSettings((c) => {
        for (const w of c.anf!.watches) if (w.productId === pid) price > 0 ? (w.targetPrice = price) : delete w.targetPrice;
        return price > 0 ? `target ${fmt(price)}` : "target cleared";
      });
      forgetConfigCache();
      return { message: { content: `🎯 ${price > 0 ? `Target **${fmt(price)}** set` : "Target cleared"} for ${watchesFor(pid)[0]?.name}.\n${APPLY_NOTE}` } };
    });
  }
  // add
  return privately(() => pickable(async () => {
    const ref = await itemRef(opts.item);
    const l = await load(ref);
    let sizes = l.m.mine;
    if (opts.sizes) {
      const want = words(opts.sizes).map((x) => x.toUpperCase());
      sizes = l.m.own.filter((sku) => want.some((w) => w === sku.size.toUpperCase() || w === sizeText(sku).toUpperCase() || (sku.length && w === sku.length.toUpperCase())));
      const sizeWords = want.filter((w) => l.m.own.some((sku) => sku.size.toUpperCase() === w));
      if (sizeWords.length) sizes = sizes.filter((sku) => sizeWords.includes(sku.size.toUpperCase()));
      if (!sizes.length) throw new Error(`none of "${opts.sizes}" exists for this item — it has ${[...new Set(l.m.own.map(sizeText))].join(", ")}`);
    }
    if (opts.in_store && !readStoreLocation()) throw new Error("in-store checks need your location on the server (ANF_STORE_LOCATION) — set it in cli.py → store setup");
    const what = saveWatch(l.col, ref.productId, sizes, { phone: opts.where === "phone", labels: labelsFor(i), target: opts.target, autoCart: opts.auto_cart, stockChanges: opts.stock_pings, ...(opts.in_store ? { stores: defaultStores() } : {}) });
    return { message: { content: `👀 ${what.charAt(0).toUpperCase() + what.slice(1)} — ${opts.where === "phone" ? "phone + Discord" : "Discord"}${opts.target ? `, target ${fmt(opts.target)}` : ""}${opts.auto_cart ? ", auto-cart on" : ""}${opts.in_store ? `, in-store at ${storesText(defaultStores())}` : ""}.\n${APPLY_NOTE}` } };
  }));
}

async function huntCmd(s: string, opts: Record<string, any>): Promise<Out> {
  if (s === "list") {
    const p = getPrefs();
    return reply({ embeds: [{ title: "💸 Deal hunts", color: COLOR.deal, description: (anfConfig().deals ?? []).map((h) => `**${h.name}**${p.pausedHunts[h.name] ? ` ⏸️ until ${ts(p.pausedHunts[h.name], "t")}` : ""}\n${huntRule(h)}${h.exclude?.length ? `\n-# excludes: ${h.exclude.join(", ")}` : ""}`).join("\n\n").slice(0, 4096) || "No deal hunts." }] });
  }
  if (s === "pause") {
    const h = hunt(opts.hunt);
    const ms = parseDuration(opts.for, 2 * 3_600_000);
    if (ms === null || ms > 30 * 86_400_000) return say("⚠️ Pause for at most 30 days.");
    pauseHunt(h.name, Date.now() + ms);
    return say(`⏸️ **${h.name}** paused until ${ts(Date.now() + ms, "f")}. \`/hunt resume\` to undo.`);
  }
  if (s === "resume") {
    const h = hunt(opts.hunt);
    return say(resumeHunt(h.name) ? `▶️ **${h.name}** resumed.` : `**${h.name}** wasn't paused.`);
  }
  return privately(async () => {
    let what: string;
    if (s === "exclude") {
      const w = String(opts.word).trim().toLowerCase();
      what = editHunt(opts.hunt, (h) => {
        if (h.exclude?.includes(w)) throw new Error(`"${w}" is already excluded`);
        h.exclude = [...(h.exclude ?? []), w];
        return `excludes "${w}"`;
      });
    } else if (s === "unexclude") {
      const w = String(opts.word).trim().toLowerCase();
      what = editHunt(opts.hunt, (h) => {
        if (!h.exclude?.includes(w)) throw new Error(`"${w}" isn't excluded (excluded: ${(h.exclude ?? []).join(", ") || "nothing"})`);
        h.exclude = h.exclude.filter((x) => x !== w);
        return `no longer excludes "${w}"`;
      });
    } else {
      what = editHunt(opts.hunt, (h) => {
        const changed: string[] = [];
        if (opts.min_off !== undefined) (h.minPercentOff = opts.min_off), changed.push(`${opts.min_off}%+ off`);
        if (opts.max_price !== undefined) opts.max_price > 0 ? ((h.maxPrice = opts.max_price), changed.push(`or ≤ ${fmt(opts.max_price)}`)) : (delete h.maxPrice, changed.push("no price rule"));
        if (opts.sizes !== undefined) (h.sizes = sizeList(opts.sizes)), changed.push(`sizes ${h.sizes.join("/")}`);
        if (opts.bottom_sizes !== undefined) (h.bottomSizes = sizeList(opts.bottom_sizes)), changed.push(`bottoms ${h.bottomSizes.join("/")}`);
        if (opts.lengths !== undefined) (h.lengths = lengthList(opts.lengths)), changed.push(`lengths ${h.lengths.join("/")}`);
        if (opts.everyone_off !== undefined) {
          if (opts.everyone_off > 0) (h.everyone = { ...(h.everyone ?? {}), percentOff: opts.everyone_off }), changed.push(`@everyone at ${opts.everyone_off}%+`);
          else delete h.everyone, changed.push("no @everyone");
        }
        if (!changed.length) throw new Error("nothing to change — pick at least one option");
        return changed.join(", ");
      });
    }
    return { message: { content: `💸 ${what}.\n${APPLY_NOTE}` } };
  });
}

async function muteCmd(s: string, opts: Record<string, any>): Promise<Out> {
  if (s === "list") {
    const p = getPrefs();
    const until = (u: number | null) => (u === null ? "forever" : `until ${ts(u, "f")}`);
    const lines = [
      ...Object.entries(p.mutedProducts).map(([, v]) => `🙈 **${v.name}** — ${until(v.until)}`),
      ...Object.entries(p.mutedWords).map(([w, v]) => `🚫 "${w}" — ${until(v.until)}`),
    ];
    return reply({ embeds: [{ title: "🔕 Muted", color: COLOR.gray, description: lines.join("\n").slice(0, 4096) || "Nothing is muted." }] });
  }
  if (s === "remove") {
    const what = unmute(String(opts.what));
    return say(what ? `🔔 Unmuted ${what}.` : "That isn't muted (pick from the list).");
  }
  if (s === "word") {
    const w = String(opts.word).trim().toLowerCase();
    if (w.length < 3) return say("⚠️ Use at least 3 letters (short words match too much).");
    const ms = parseDuration(opts.for, null);
    muteWord(w, ms === null ? null : Date.now() + ms);
    return say(`🚫 Deals with **"${w}"** in the name won't be posted ${durationText(ms)}.`);
  }
  return privately(() => pickable(async () => {
    const r = await resolveItem(opts.item);
    const ms = parseDuration(opts.for, null);
    muteProduct(r.productId, r.name, ms === null ? null : Date.now() + ms);
    return { message: { content: `🙈 Muted **${r.name}** ${durationText(ms)} — no deal posts, stock-change pings or price posts for it. Restock alerts on a watch still come.` } };
  }));
}

function dealsToday(): any {
  const since = startOfDay(tz());
  const alerts = readSince(since).filter((e): e is Extract<ReturnType<typeof readSince>[number], { k: "alert" }> => e.k === "alert");
  const counts = new Map<string, number>();
  for (const a of alerts) counts.set(a.kind, (counts.get(a.kind) ?? 0) + 1);
  const deals = alerts.filter((a) => /PRICE|DEAL|BACK IN SIZE|TARGET/.test(a.kind)).slice(-15).reverse();
  return {
    embeds: [{
      title: `📅 Today — ${alerts.length} alert${alerts.length === 1 ? "" : "s"}`,
      color: COLOR.info,
      description: [
        [...counts].map(([k, n]) => `${k} ×${n}`).join(" · ") || "Nothing yet today.",
        "",
        ...deals.map((a) => `${ts(a.t, "t")} **${a.kind}** — ${a.name}${a.sizes[0] ? ` · ${a.sizes[0]}` : ""}`),
      ].join("\n").slice(0, 4096),
      footer: { text: `Since midnight (${tz()})` },
    }],
  };
}

async function testPost(i: Interaction): Promise<Done> {
  const w = anfConfig().watches.find((x) => x.collectionId);
  if (!w) throw new Error("add a watch first — the test uses a real item");
  const ref: ItemRef = { collectionId: w.collectionId!, productId: w.productId, ctx: "w" };
  const c = await card(ref, `🧪 TEST — ${w.name}`);
  const label = i.channel_id ? labelsForChannel(i.channel_id)[0] : undefined;
  const hook = label ? activeHooks().find((h) => h.label === label) : undefined;
  if (!hook) return { message: { content: "This channel isn't one the monitor posts to, so here's the test privately:", ...c.message } };
  await postDiscord(hookUrl(hook), { username: anfConfig().discordUsername || "Abercrombie & Fitch", ...(anfConfig().discordAvatarUrl ? { avatar_url: anfConfig().discordAvatarUrl } : {}), allowed_mentions: { parse: [] }, ...c.message });
  return { message: { content: "🧪 Posted a test alert in this channel — try its buttons." } };
}

function helpEmbed(): any {
  return {
    title: "🤖 A&F monitor — buttons & commands",
    color: COLOR.info,
    fields: [
      { name: "Buttons on alerts", inline: false, value: [
        "🔄 **Recheck / Still live? / Verify** — live sizes + price, right on the post",
        "🛒 **Add to bag** — pick a size → 1 goes into your A&F bag",
        "🏬 **Stores** — which of your stores have it, with phone numbers",
        "🏷️ **Best price** — sale + in-bag promo + app price + your rewards → the lowest you can pay",
        "👀 **Watch** — restocks of your size + any markdown (Discord or phone)",
        "🎯 **Target** — tell me when it's at/under a price",
        "🙈 **Not for me** — hide the item (or every \"dress\") from deal posts",
        "🔕 **Mute** — quiet an item's stock-change + price pings (restocks still come)",
        "✅/❌ — mark whether the store really had it",
      ].join("\n") },
      { name: "Look things up", inline: false, value: "`/stock` `/instore` `/search` · `/deals today|best` · `/bag` `/rewards` · `/account`" },
      { name: "Restock watches", inline: false, value: "`/watch add` · `/watch edit` (sizes, name, phone/Discord, channel, auto-cart, stock pings) · `/watch stores` · `/watch target` · `/watch keywords` · `/watch list|remove`" },
      { name: "Deal hunts", inline: false, value: "`/hunt add` · `/hunt sections` · `/hunt set` (% off, max price, sizes) · `/hunt search` · `/hunt only` · `/hunt exclude|unexclude` · `/hunt alerts` (@everyone + price errors) · `/hunt stores` · `/hunt channel` · `/hunt rename|remove` · `/hunt pause|resume` · `/hunt speed` · `/hunt list`" },
      { name: "Alerts + channels", inline: false, value: "`/alerts coupons|snapshot|look` · `/channel list|add|remove` · `/mute` · `/quiet` · `/pause` `/resume`" },
      { name: "Monitor", inline: false, value: "`/status` · `/speed` · `/logs` · `/report` · `/restart` · `/test` · `/shopify …` · `/settings show|export|undo|backups` · `/reset`" },
      { name: "Good to know", inline: false, value: "Every change applies from the monitor's next check — no restart. Posts update themselves when an item sells out, comes back or goes up in price. Every change keeps a backup (`/settings backups`). Only you can use the buttons. Your A&F sign-in and home location stay in cli.py (never typed into Discord)." },
    ],
  };
}

export function resetPrompt(): any {
  const a = anfConfig();
  const p = getPrefs();
  const mutes = Object.keys(p.mutedProducts).length + Object.keys(p.mutedWords).length;
  return {
    embeds: [{
      title: "🏭 Factory reset?",
      color: COLOR.bad,
      description: [
        "This puts the monitor's settings back to the starting template:",
        `• **${a.watches.length}** restock watch${a.watches.length === 1 ? "" : "es"} → removed`,
        `• **${(a.deals ?? []).length}** deal hunt${(a.deals ?? []).length === 1 ? "" : "s"} → back to one default Men's hunt (60%+ off, size L)`,
        "• check speeds, snapshots, coupon + bag alerts → defaults (off where the template has none)",
        `• mutes, pauses, quiet hours → cleared${mutes ? ` (${mutes} muted)` : ""}`,
        "",
        "**Kept:** your secrets (webhooks, A&F sign-in, store location), what's already been posted (so nothing re-posts), and the bot's name + avatar.",
        "**Undo:** `/settings undo` right after brings all the settings back (not the mutes); a dated backup file is also kept on the server.",
        "The monitor restarts (~10 s) to apply it.",
      ].join("\n"),
    }],
    components: [row(button("Factory reset", "🏭", encodeId("frs"), 4), button("Cancel", "✖️", encodeId("frx"), 2))],
  };
}

function settingsCmd(s: string): Out {
  if (s === "export") {
    return privately(async () => ({ message: { content: "📄 The monitor's live settings (no secrets — those stay in Fly secrets):" }, file: { name: "config.json", content: readSettingsText() } }));
  }
  if (s === "undo") {
    return privately(async () => {
      const prev = path.join(path.dirname(liveConfigPath()), "config.prev.json");
      if (!fs.existsSync(prev)) throw new Error("there's no earlier version to go back to");
      const before = JSON.parse(fs.readFileSync(prev, "utf-8")) as MonitorConfig;
      writeSettings(before, { reason: "undo — settings from before the last change" });
      forgetConfigCache();
      return { message: { content: `↩️ Put back the settings from before the last change.\n${APPLY_NOTE}` } };
    });
  }
  const { config } = readSettings();
  const a = config.anf!;
  return reply({ embeds: [{
    title: "⚙️ Settings",
    color: COLOR.info,
    fields: [
      { name: "Restock checks", value: `online every ${(a.intervalRangeSeconds ?? [a.intervalSeconds, a.intervalSeconds]).join("–")} s · in-store every ${(a.storeIntervalRangeSeconds ?? [a.storeIntervalSeconds ?? 120, a.storeIntervalSeconds ?? 120]).join("–")} s`, inline: false },
      { name: `Watches (${a.watches.length})`, value: a.watches.map((w) => `• ${w.name} — ${(w.sizeLabels ?? w.sizes).join(", ") || "all sizes"}`).join("\n").slice(0, 1024) || "none", inline: false },
      { name: "Deal hunts", value: (a.deals ?? []).map((h) => `• **${h.name}** — ${huntRule(h)}`).join("\n").slice(0, 1024) || "none", inline: false },
      { name: "Deal scans", value: `full every ${(a.dealIntervalRangeMinutes ?? [10, 15]).join("–")} min · fast lane ${a.dealFastLaneMinutes === false ? "off" : `every ${(a.dealFastLaneMinutes ?? [2, 4]).join("–")} min`}`, inline: false },
      { name: "Snapshots", value: a.report ? `${a.report.times.join(" & ")} (${a.report.timezone})` : "off", inline: true },
      { name: "Account alerts", value: a.accountAlerts ? a.accountAlerts.discord.join(", ") : "off", inline: true },
    ],
    footer: { text: "Change things with /watch, /hunt, or cli.py · /settings undo reverts the last change" },
  }] });
}

// ── Select menus (search results) ────────────────────────────────────────────

export async function onSelect(i: Interaction): Promise<Out> {
  const managed = await onManageComponent(i);
  if (managed) return managed;
  const p = decodeId(i.data?.custom_id ?? "");
  if (p?.act === "wst") {
    const picked: string[] = (i.data?.values ?? []).map(String);
    const opts: any[] = (i.message?.components ?? []).flatMap((r: any) => r.components ?? []).find((c: any) => c.custom_id === i.data?.custom_id)?.options ?? [];
    return { defer: "update", run: async () => {
      const st: AnfStoreWatch = { radiusMiles: Number(p.extra) || 50, storeNumbers: picked, storeNames: Object.fromEntries(picked.map((n) => [n, opts.find((o) => o.value === n)?.label ?? `#${n}`])) };
      return { message: { content: `🏬 ${setWatchStores(p.productId, st)}.\n${APPLY_NOTE}`, components: [] } };
    } };
  }
  const v = String(i.data?.values?.[0] ?? "");
  const m = /^p:(\d+):(\d+)$/.exec(v);
  if (!p || p.act !== "pick" || !m) return say("That menu is from an older version.");
  return privately(async () => {
    const { col } = await liveCollection(m[1], m[2]);
    return card({ collectionId: m[1], productId: m[2], ctx: ctxFor(m[2], col) });
  });
}

// ── Autocomplete ─────────────────────────────────────────────────────────────

const AC_TIMEOUT_MS = 2200;

export async function onAutocomplete(i: Interaction): Promise<Out> {
  const { opts, focused } = optionsOf(i);
  const q = String(opts[focused ?? ""] ?? "").trim();
  const choices = await suggest(focused ?? "", q).catch(() => []);
  return { now: { type: T.AUTOCOMPLETE, data: { choices: choices.slice(0, 25).map((c) => ({ name: c.name.slice(0, 100), value: c.value.slice(0, 100) })) } } };
}

async function suggest(field: string, q: string): Promise<Array<{ name: string; value: string }>> {
  const ql = q.toLowerCase();
  const match = (n: string) => !q || n.toLowerCase().includes(ql) || scoreName(q, n) >= 0.5;
  const m = manageSuggest(field, q);
  if (m) return m;
  if (field === "hunt") return (anfConfig().deals ?? []).filter((h) => match(h.name)).map((h) => ({ name: h.name, value: h.name }));
  if (field === "watch") return anfConfig().watches.filter((w) => match(w.name)).map((w) => ({ name: `${w.name} — ${(w.sizeLabels ?? w.sizes).join(", ") || "all sizes"}`, value: w.productId }));
  if (field === "what") {
    const p = getPrefs();
    return [
      ...Object.entries(p.mutedProducts).map(([id, v]) => ({ name: `🙈 ${v.name}`, value: id })),
      ...Object.keys(p.mutedWords).map((w) => ({ name: `🚫 "${w}"`, value: w })),
    ].filter((c) => match(c.name));
  }
  if (field !== "item") return [];
  const out: Array<{ name: string; value: string }> = [];
  const seen = new Set<string>();
  const add = (name: string, collectionId: string | undefined, productId: string) => {
    if (!collectionId || seen.has(productId)) return;
    seen.add(productId);
    out.push({ name, value: `p:${collectionId}:${productId}` });
  };
  for (const w of anfConfig().watches) if (match(w.name)) add(`👀 ${w.name}`, w.collectionId, w.productId);
  for (const { productId, ref } of recentPosts(60)) if (match(ref.name)) add(`🕘 ${ref.name}`, ref.collectionId, productId);
  if (q.length >= 3 && !/abercrombie\.com\//i.test(q)) {
    const live = await Promise.race([liveSearch(q, "newest").catch(() => [] as DealListing[]), new Promise<DealListing[]>((r) => setTimeout(() => r([]), AC_TIMEOUT_MS))]);
    for (const l of live.filter((x) => !x.kids).sort((a, b) => scoreName(q, b.name) - scoreName(q, a.name)).slice(0, 20)) {
      const price = Math.min(...[l.member, l.sale, l.original].filter((x): x is number => x !== null));
      add(`${l.name}${Number.isFinite(price) ? ` — ${fmt(price)}` : ""}${l.department ? ` (${l.department})` : ""}`, l.collectionId, l.productId);
    }
  }
  if (/abercrombie\.com\//i.test(q)) {
    // Picking this sends the link (+ any item # after it) — kept under Discord's 100 chars.
    const v = q.replace(/^https?:\/\/(www\.)?/i, "").replace(/\?\S*/, "");
    if (v.length <= 100) out.unshift({ name: "Use this link", value: v });
  }
  else if (q.length >= 2 && !out.length) out.push({ name: `Search A&F for "${q}"`, value: q.slice(0, 100) });
  return out;
}

