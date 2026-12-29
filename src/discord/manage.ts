// Everything else cli.py can change, as Discord commands — so the whole monitor is run from
// Discord. (Only your private details stay in cli.py: the A&F sign-in, your home location and
// shipping info — typing those into Discord would leave them in Discord's logs, and only your
// Mac can write the server's secrets.)
//
// Every change goes through settings.ts (validated with the monitor's own startup check,
// saved with a backup) and applies live from the monitor's next check.

import fs from "fs";
import path from "path";
import { liveConfigPath } from "../config";
import { CATEGORY_NAMES } from "../anf/deals";
import { summarize, readSince } from "../anf/journal";
import { getDealsState, sharedAccount } from "../anf/hub";
import { readSettings, scheduleRestart, updateSettings, writeSettings } from "../settings";
import { recentLogs } from "../logbuffer";
import type { AnfDealHunt, AnfWatch } from "../anf/types";
import type { MonitorConfig, StoreConfig, Target } from "../types";
import { APPLY_NOTE } from "./actions";
import { activeHooks, forgetChannel, labelForChannel } from "./hooks";
import { button, decodeId, encodeId, row } from "./ids";
import { optionsOf, privately, reply, say, type Done, type Interaction, type Out } from "./interact";
import { anfConfig, forgetConfigCache, liveCollection } from "./live";
import { sizeText } from "../anf/deals";
import { COLOR, ts } from "./render";

const STR = 3, INT = 4, BOOL = 5, CHANNEL = 7, NUM = 10, SUB = 1;
const TEXT_CHANNELS = [0, 5];
const chan = (description = "Discord channel to post to") => ({ type: CHANNEL, name: "channel", description, channel_types: TEXT_CHANNELS });
const huntOpt = { type: STR, name: "hunt", description: "Which deal hunt", required: true, autocomplete: true };
const watchOpt = { type: STR, name: "watch", description: "Which watch", required: true, autocomplete: true };

// A&F sections the deal hunter can scan (category ids, from the live site).
export const SECTIONS: Array<{ id: string; label: string }> = [
  { id: "12202", label: "Men's — everything (full price + sale)" },
  { id: "12204", label: "Men's clearance" },
  { id: "12835", label: "Men's new arrivals" },
  { id: "6570709", label: "Men's tops" },
  { id: "12203", label: "Women's — everything (full price + sale)" },
  { id: "12205", label: "Women's clearance" },
  { id: "12266", label: "Women's new arrivals" },
];
const SECTION_START: Record<string, string[]> = {
  men: ["12202", "12204"], men_clearance: ["12204"], men_new: ["12835"],
  women: ["12203", "12205"], women_clearance: ["12205"], women_new: ["12266"], search: [],
};

// ── Definitions (merged into commands.ts) ────────────────────────────────────

export const WATCH_SUBS = [
  { type: SUB, name: "edit", description: "Change a watch: sizes, name, phone/Discord, channel, auto-cart, stock pings", options: [
    watchOpt,
    { type: STR, name: "sizes", description: "e.g. L, XL Regular (replaces the sizes)" },
    { type: STR, name: "name", description: "New name" },
    { type: STR, name: "where", description: "Where alerts go", choices: [{ name: "Discord only", value: "discord" }, { name: "Phone + Discord", value: "phone" }] },
    chan("Post this watch to this channel"),
    { type: BOOL, name: "auto_cart", description: "Add it to your bag the moment it restocks" },
    { type: BOOL, name: "stock_pings", description: "Ping on every unit-count change" },
  ] },
  { type: SUB, name: "keywords", description: "Catch the item if A&F re-lists it as a new product", options: [
    watchOpt,
    { type: BOOL, name: "on", description: "On or off", required: true },
    { type: STR, name: "search", description: "What to search A&F for (default: the item's first words)" },
    { type: STR, name: "name_has", description: "Name must contain (comma-separated; default: the search)" },
    { type: BOOL, name: "kids", description: "Include kids' items (default no)" },
    { type: BOOL, name: "auto_cart", description: "Add found items to your bag when in stock" },
  ] },
];

export const HUNT_SUBS = [
  { type: SUB, name: "add", description: "New deal hunt (sales, clearance, price errors)", options: [
    { type: STR, name: "name", description: "e.g. Women's Deals", required: true },
    { type: STR, name: "sections", description: "Where to look (fine-tune after)", required: true, choices: [
      { name: "Men's — everything + clearance", value: "men" }, { name: "Men's clearance", value: "men_clearance" }, { name: "Men's new arrivals", value: "men_new" },
      { name: "Women's — everything + clearance", value: "women" }, { name: "Women's clearance", value: "women_clearance" }, { name: "Women's new arrivals", value: "women_new" },
      { name: "Only a search term (set below)", value: "search" },
    ] },
    { type: STR, name: "search", description: "Also a search term, e.g. hoodie" },
    { type: STR, name: "who", description: "For the search: men's or women's", choices: [{ name: "Men's", value: "men's" }, { name: "Women's", value: "women's" }] },
    { type: STR, name: "sizes", description: "Top sizes, e.g. S, M (blank = any size)" },
    { type: STR, name: "bottom_sizes", description: "Bottom sizes, e.g. 26, 27" },
    { type: STR, name: "lengths", description: "e.g. Regular" },
    { type: INT, name: "min_off", description: "Post at this % off or more (default 60)", min_value: 10, max_value: 95 },
    { type: NUM, name: "max_price", description: "…or at/under this price", min_value: 1 },
    chan("Post deals to this channel (default: this one)"),
  ] },
  { type: SUB, name: "sections", description: "Pick which A&F sections a hunt scans", options: [huntOpt] },
  { type: SUB, name: "search", description: "A hunt's search term (or 'none')", options: [huntOpt, { type: STR, name: "term", description: "e.g. hoodie, or none", required: true }, { type: STR, name: "who", description: "Search results from", choices: [{ name: "Men's", value: "men's" }, { name: "Women's", value: "women's" }, { name: "Both", value: "any" }] }] },
  { type: SUB, name: "only", description: "Only post items named… (or 'none' for everything)", options: [huntOpt, { type: STR, name: "words", description: "e.g. hoodie, sweater — or none", required: true }] },
  { type: SUB, name: "alerts", description: "@everyone + price-error rules", options: [
    huntOpt,
    { type: INT, name: "everyone_off", description: "@everyone at this % off or more (0 = never)", min_value: 0, max_value: 100 },
    { type: INT, name: "everyone_drop", description: "@everyone when the price falls this % since the last scan (0 = never)", min_value: 0, max_value: 100 },
    { type: BOOL, name: "price_errors", description: "Flag possible price errors at all" },
    { type: INT, name: "error_off", description: "A price error is this % off or more (default 85)", min_value: 50, max_value: 99 },
    { type: NUM, name: "error_under", description: "…or under this price (default $3)", min_value: 0, max_value: 50 },
    { type: BOOL, name: "error_ping", description: "@everyone for price errors (default yes)" },
  ] },
  { type: SUB, name: "stores", description: "When a deal sells out online, check your stores", options: [huntOpt, { type: BOOL, name: "on", description: "On or off", required: true }] },
  { type: SUB, name: "channel", description: "Which channel a hunt posts to", options: [huntOpt, { ...chan(), required: true }] },
  { type: SUB, name: "rename", description: "Rename a hunt (keeps what it learned)", options: [huntOpt, { type: STR, name: "name", description: "New name", required: true }] },
  { type: SUB, name: "remove", description: "Delete a deal hunt (asks first)", options: [huntOpt] },
  { type: SUB, name: "speed", description: "How often deal scans run", options: [
    { type: INT, name: "full_min", description: "Full scan: shortest wait (minutes, ≥ 10)", min_value: 10, max_value: 240 },
    { type: INT, name: "full_max", description: "Full scan: longest wait (minutes)", min_value: 11, max_value: 240 },
    { type: BOOL, name: "fast_lane", description: "Cheapest + newest items between full scans" },
    { type: INT, name: "fast_min", description: "Fast lane: shortest wait (minutes, ≥ 2)", min_value: 2, max_value: 60 },
    { type: INT, name: "fast_max", description: "Fast lane: longest wait (minutes)", min_value: 3, max_value: 60 },
  ] },
];

export const MANAGE_COMMANDS = [
  {
    name: "alerts", description: "Coupon + bag alerts, the snapshot report, the bot's look", options: [
      { type: SUB, name: "coupons", description: "Your coupons/rewards + bag price drops, sold out, back", options: [{ type: BOOL, name: "on", description: "On or off", required: true }, chan(), { type: INT, name: "every_min", description: "Bag check: shortest wait (minutes, ≥ 10)", min_value: 10, max_value: 240 }, { type: INT, name: "every_max", description: "Bag check: longest wait (minutes)", min_value: 11, max_value: 240 }] },
      { type: SUB, name: "snapshot", description: "Health + stock snapshot at set times", options: [{ type: BOOL, name: "on", description: "On or off", required: true }, { type: STR, name: "times", description: "24h times, e.g. 09:00, 21:00" }, chan()] },
      { type: SUB, name: "look", description: "The bot's name + avatar on alerts", options: [{ type: STR, name: "name", description: "Name shown on alerts" }, { type: STR, name: "avatar_url", description: "A permanent image link (or 'none')" }] },
    ],
  },
  {
    name: "speed", description: "How often restock + in-store checks run", options: [
      { type: INT, name: "online_min", description: "Online check: shortest wait (seconds, ≥ 20)", min_value: 20, max_value: 1800 },
      { type: INT, name: "online_max", description: "Online check: longest wait (seconds)", min_value: 21, max_value: 1800 },
      { type: INT, name: "store_min", description: "In-store check: shortest wait (seconds, ≥ 60)", min_value: 60, max_value: 1800 },
      { type: INT, name: "store_max", description: "In-store check: longest wait (seconds)", min_value: 61, max_value: 1800 },
    ],
  },
  {
    name: "channel", description: "The channels the monitor posts to", options: [
      { type: SUB, name: "list", description: "Every channel and what posts there" },
      { type: SUB, name: "add", description: "Let the monitor post in a channel (the bot sets it up)", options: [{ ...chan("The channel"), required: true }, { type: STR, name: "label", description: "Short name, e.g. WOMENS_DEALS (default: the channel name)" }] },
      { type: SUB, name: "remove", description: "Forget a channel you added here", options: [{ type: STR, name: "label", description: "Which", required: true, autocomplete: true }] },
    ],
  },
  {
    name: "shopify", description: "Shopify stores (restocks + new drops)", options: [
      { type: SUB, name: "list", description: "Your Shopify stores" },
      { type: SUB, name: "add", description: "Watch a Shopify store", options: [
        { type: STR, name: "url", description: "e.g. https://shop.example.com", required: true },
        { type: STR, name: "name", description: "Short name" },
        { type: STR, name: "keywords", description: "Only products with these words (comma-separated; blank = everything)" },
        { type: STR, name: "exclude", description: "Never these words" },
        { type: INT, name: "every", description: "Check every N seconds (default 60, ≥ 5)", min_value: 5, max_value: 3600 },
        { type: BOOL, name: "new_products", description: "Alert on brand-new products too (default yes)" },
      ] },
      { type: SUB, name: "remove", description: "Stop watching a store", options: [{ type: STR, name: "store", description: "Which", required: true, autocomplete: true }] },
      { type: SUB, name: "target", description: "Add what to watch in a store", options: [
        { type: STR, name: "store", description: "Which", required: true, autocomplete: true },
        { type: STR, name: "type", description: "What kind", required: true, choices: [{ name: "Keywords", value: "keywords" }, { name: "Product handle (from its link)", value: "handle" }, { name: "Product type", value: "product_type" }, { name: "Everything", value: "all" }] },
        { type: STR, name: "value", description: "Words / handle / type (not needed for Everything)" },
        { type: STR, name: "exclude", description: "Keywords only: never these words" },
      ] },
      { type: SUB, name: "untarget", description: "Remove something a store watches", options: [{ type: STR, name: "store", description: "Which", required: true, autocomplete: true }, { type: INT, name: "number", description: "Its number in /shopify list", required: true, min_value: 1 }] },
      { type: SUB, name: "set", description: "Store settings", options: [
        { type: STR, name: "store", description: "Which", required: true, autocomplete: true },
        { type: INT, name: "every", description: "Check every N seconds (≥ 5)", min_value: 5, max_value: 3600 },
        { type: BOOL, name: "new_products", description: "Alert on brand-new products" },
        { type: STR, name: "cart_links", description: "Cart buttons on alerts", choices: [{ name: "Off", value: "off" }, { name: "Add to cart", value: "cart" }, { name: "Fast checkout", value: "checkout" }] },
      ] },
    ],
  },
  { name: "account", description: "Your A&F account on the server (read-only check)" },
  { name: "restart", description: "Restart the monitor (asks first; ~10 s, nothing lost)" },
  { name: "report", description: "What the monitor did: checks, gaps, failures, alerts", options: [{ type: INT, name: "hours", description: "How far back (default 12)", min_value: 1, max_value: 336 }] },
  {
    name: "logs", description: "The server's latest log lines", options: [
      { type: STR, name: "show", description: "Which", choices: [{ name: "Alerts sent", value: "alerts" }, { name: "Deal hunter", value: "deals" }, { name: "Restock checks", value: "restock" }, { name: "Problems only", value: "errors" }, { name: "Everything", value: "all" }] },
      { type: INT, name: "lines", description: "How many (default 25)", min_value: 5, max_value: 60 },
    ],
  },
];

export const SETTINGS_SUBS = [{ type: SUB, name: "backups", description: "Saved versions of the settings — restore one (asks first)" }];

// ── Helpers ──────────────────────────────────────────────────────────────────

const list = (s: string | undefined) => (s ?? "").split(",").map((x) => x.trim()).filter(Boolean);
const sizeList = (s: string | undefined) => (s ?? "").split(/[,/]+|\s+/).map((x) => x.trim().toUpperCase()).filter(Boolean);
const lengthList = (s: string | undefined) => list(s).map((x) => x.charAt(0).toUpperCase() + x.slice(1).toLowerCase());
const none = (s: unknown) => /^(none|off|clear|-|no)$/i.test(String(s ?? "").trim());
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function change(fn: (c: MonitorConfig) => string): string {
  const what = updateSettings(fn);
  forgetConfigCache();
  return what;
}
const done = (what: string, extra = ""): Done => ({ message: { content: `✅ ${cap(what)}.${extra ? `\n${extra}` : ""}\n${APPLY_NOTE}`, components: [] } });

function findHunt(c: MonitorConfig, name: string): AnfDealHunt {
  const h = (c.anf?.deals ?? []).find((x) => x.name === name) ?? (c.anf?.deals ?? []).find((x) => x.name.toLowerCase() === String(name).toLowerCase());
  if (!h) throw new Error(`no deal hunt called "${name}"`);
  return h;
}
function findWatches(c: MonitorConfig, productId: string): AnfWatch[] {
  const ws = (c.anf?.watches ?? []).filter((w) => w.productId === productId);
  if (!ws.length) throw new Error("pick one of your watches from the list");
  return ws;
}
function findStore(c: MonitorConfig, name: string): StoreConfig {
  const s = c.stores.find((x) => x.name === name) ?? c.stores.find((x) => x.name.toLowerCase() === String(name).toLowerCase());
  if (!s) throw new Error(`no Shopify store called "${name}"`);
  return s;
}

// The label for a channel picked in a command (sets the channel up for the bot if needed),
// else this channel's label.
async function channelLabel(i: Interaction, channelId: string | undefined): Promise<string | undefined> {
  if (!channelId) return undefined;
  const ch = i.data?.resolved?.channels?.[channelId];
  const r = await labelForChannel(channelId, ch?.name ?? channelId, i.guild_id ?? ch?.guild_id ?? "");
  return r.label;
}
async function hereLabel(i: Interaction): Promise<string | undefined> {
  if (!i.channel_id) return undefined;
  const ch = i.channel ?? { name: i.channel_id };
  return (await labelForChannel(i.channel_id, ch.name ?? i.channel_id, i.guild_id ?? "")).label;
}

export function sectionName(h: AnfDealHunt, id: string): string {
  return SECTIONS.find((x) => x.id === id)?.label ?? h.categoryNames?.[id] ?? CATEGORY_NAMES[id] ?? `section ${id}`;
}

function sectionPicker(h: AnfDealHunt, note: string): Done {
  const current = h.categories ?? [];
  const extra = current.filter((id) => !SECTIONS.some((x) => x.id === id));
  const options = [...SECTIONS.map((x) => ({ label: x.label, value: x.id })), ...extra.map((id) => ({ label: sectionName(h, id).slice(0, 100), value: id }))].map((o) => ({ ...o, default: current.includes(o.value) }));
  return {
    message: {
      content: `${note}\n**Sections ${h.name} scans** — pick any (deals in your sizes from all of them):${h.search ? `\n-# plus the search "${h.search}"` : ""}`,
      components: [{ type: 1, components: [{ type: 3, custom_id: encodeId("hsec", {}, h.name.slice(0, 80)), placeholder: "Sections to scan", min_values: h.search ? 0 : 1, max_values: options.length, options }] }],
    },
  };
}

// ── Handlers ─────────────────────────────────────────────────────────────────

export async function onManageCommand(i: Interaction): Promise<Out | null> {
  const { sub, opts } = optionsOf(i);
  const name = i.data?.name;
  const s = sub[0];
  if (name === "watch" && s === "edit") return privately(() => watchEdit(i, opts));
  if (name === "watch" && s === "keywords") return privately(async () => watchKeywords(opts));
  if (name === "hunt" && ["add", "sections", "search", "only", "alerts", "stores", "channel", "rename", "remove", "speed"].includes(s)) return huntManage(i, s, opts);
  if (name === "alerts") return privately(() => alertsCmd(i, s, opts));
  if (name === "speed") return privately(async () => speedCmd(opts));
  if (name === "channel") return channelCmd(i, s, opts);
  if (name === "shopify") return shopifyCmd(s, opts);
  if (name === "account") return privately(accountCmd);
  if (name === "restart") return reply({ content: "♻️ Restart the monitor now? It's back in ~10 s with everything kept. (Settings changes never need this — it's for when something seems stuck.)", components: [row(button("Restart", "♻️", encodeId("rst"), 4), button("Cancel", "✖️", encodeId("rsx")))] });
  if (name === "report") return privately(async () => reportCmd(opts.hours ?? 12));
  if (name === "logs") return reply({ embeds: [logsEmbed(opts.show ?? "alerts", opts.lines ?? 25)] });
  if (name === "settings" && s === "backups") return privately(async () => backupsMenu());
  return null;
}

async function watchEdit(i: Interaction, o: Record<string, any>): Promise<Done> {
  const label = await channelLabel(i, o.channel);
  // New sizes: picked from the item's live sizes (so the exact SKUs are right).
  let picked: { shortSkus: string[]; sizeLabels: string[]; sizes: string[]; lengths: string[] } | null = null;
  if (o.sizes) {
    const w = findWatches(readSettings().config, String(o.watch))[0];
    if (!w.collectionId) throw new Error("this watch has no product group saved — remove and re-add it");
    const { col } = await liveCollection(w.collectionId, w.productId, w.pdpUrl);
    const own = col.skus.filter((k) => k.productId === w.productId);
    const want = sizeList(o.sizes);
    const sizeWords = want.filter((x) => own.some((k) => k.size.toUpperCase() === x));
    const lenWords = want.filter((x) => own.some((k) => (k.length ?? "").toUpperCase() === x));
    const skus = own.filter((k) => (!sizeWords.length || sizeWords.includes(k.size.toUpperCase())) && (!lenWords.length || lenWords.includes((k.length ?? "").toUpperCase())));
    if (!skus.length || (!sizeWords.length && !lenWords.length)) throw new Error(`none of "${o.sizes}" exists for this item — it has ${[...new Set(own.map(sizeText))].join(", ")}`);
    picked = { shortSkus: skus.map((k) => k.shortSku), sizeLabels: skus.map(sizeText), sizes: [...new Set(skus.map((k) => k.size))], lengths: [...new Set(skus.map((k) => k.length).filter((x): x is string => !!x))] };
  }
  const what = change((c) => {
    const ws = findWatches(c, String(o.watch));
    const parts: string[] = [];
    for (const w of ws) {
      if (o.name) w.name = String(o.name).trim();
      if (o.where === "phone") delete w.phone;
      if (o.where === "discord") w.phone = false;
      if (label) w.discord = [label];
      if (o.auto_cart !== undefined) o.auto_cart ? (w.autoCart = true) : delete w.autoCart;
      if (o.stock_pings !== undefined) o.stock_pings ? delete w.stockChanges : (w.stockChanges = false);
      if (picked) Object.assign(w, picked);
    }
    if (o.name) parts.push(`renamed to ${o.name}`);
    if (o.where) parts.push(o.where === "phone" ? "phone + Discord" : "Discord only");
    if (label) parts.push(`posts to ${label}`);
    if (o.auto_cart !== undefined) parts.push(`auto-cart ${o.auto_cart ? "on" : "off"}`);
    if (o.stock_pings !== undefined) parts.push(`stock pings ${o.stock_pings ? "on" : "off"}`);
    if (picked) parts.push(`sizes ${picked.sizeLabels.join(", ")}`);
    if (!parts.length) throw new Error("nothing to change — pick at least one option");
    return `${ws[0].name}: ${parts.join(", ")}`;
  });
  return done(what);
}

function watchKeywords(o: Record<string, any>): Done {
  const what = change((c) => {
    const w = findWatches(c, String(o.watch))[0];
    if (!o.on) {
      delete w.keywords;
      return `keyword search off for ${w.name}`;
    }
    const term = String(o.search ?? w.keywords?.search ?? w.name.toLowerCase().split(/\s+/).slice(0, 2).join(" ")).trim();
    if (term.length < 3) throw new Error("the search needs at least 3 letters");
    const phrases = list(o.name_has);
    w.keywords = { search: term, ...(phrases.length && !(phrases.length === 1 && phrases[0].toLowerCase() === term.toLowerCase()) ? { nameIncludes: phrases } : {}), ...(o.kids ? { includeKids: true } : {}), ...(o.auto_cart ? { autoCart: true } : {}) };
    return `keyword search on for ${w.name}: "${term}" every 4–7 min`;
  });
  return done(what, "New listings that match get an alert, then are watched for the same sizes.");
}

function huntManage(i: Interaction, s: string, o: Record<string, any>): Out {
  if (s === "remove") {
    const h = findHunt(readSettings().config, o.hunt);
    return reply({ content: `🗑️ Delete the deal hunt **${h.name}**? Its posts stay in Discord.`, components: [row(button("Delete it", "🗑️", encodeId("hrm", {}, h.name.slice(0, 80)), 4), button("Cancel", "✖️", encodeId("rsx")))] });
  }
  if (s === "sections") return privately(async () => sectionPicker(findHunt(readSettings().config, o.hunt), "🗂️"));
  return privately(async () => {
    if (s === "add") {
      const label = (await channelLabel(i, o.channel)) ?? (await hereLabel(i));
      if (!label) throw new Error("run this in one of your server's channels, or pick a channel");
      const cats = SECTION_START[o.sections] ?? [];
      if (!cats.length && !o.search) throw new Error("a search-only hunt needs a search term");
      const name = String(o.name).trim();
      change((c) => {
        if ((c.anf!.deals ?? []).some((h) => h.name.toLowerCase() === name.toLowerCase())) throw new Error(`there's already a hunt called "${name}"`);
        const h: AnfDealHunt = {
          name,
          ...(cats.length ? { categories: cats } : {}),
          ...(o.search ? { search: String(o.search).trim(), ...(o.who ? { departments: [o.who] } : {}) } : {}),
          ...(o.sizes ? { sizes: sizeList(o.sizes) } : {}),
          ...(o.bottom_sizes ? { bottomSizes: sizeList(o.bottom_sizes) } : {}),
          ...(o.lengths ? { lengths: lengthList(o.lengths) } : {}),
          minPercentOff: o.min_off ?? 60,
          ...(o.max_price !== undefined ? { maxPrice: o.max_price } : {}),
          discord: [label],
        };
        c.anf!.deals = [...(c.anf!.deals ?? []), h];
        return `new hunt ${name}`;
      });
      const h = findHunt(readSettings().config, name);
      const picker = sectionPicker(h, `✅ **${name}** created — posting to ${label}. Its first scan posts what's already on sale in your sizes (quietly, no @everyone), then only new deals, drops and price errors.\n${APPLY_NOTE}`);
      return picker;
    }
    if (s === "search") {
      const what = change((c) => {
        const h = findHunt(c, o.hunt);
        if (none(o.term)) {
          if (!h.categories?.length) throw new Error("this hunt has no sections — it needs its search term (add sections first with /hunt sections)");
          delete h.search;
          delete h.departments;
          return `${h.name}: no search term`;
        }
        h.search = String(o.term).trim();
        if (o.who === "any") delete h.departments;
        else if (o.who) h.departments = [o.who];
        return `${h.name}: also searches "${h.search}"${h.departments ? ` (${h.departments[0]})` : ""}`;
      });
      return done(what);
    }
    if (s === "only") {
      const what = change((c) => {
        const h = findHunt(c, o.hunt);
        if (none(o.words)) delete h.include;
        else h.include = list(o.words).map((x) => x.toLowerCase());
        return h.include ? `${h.name}: only items named ${h.include.join(" / ")}` : `${h.name}: every item (no "only" words)`;
      });
      return done(what);
    }
    if (s === "alerts") {
      const what = change((c) => {
        const h = findHunt(c, o.hunt);
        const parts: string[] = [];
        if (o.everyone_off !== undefined || o.everyone_drop !== undefined) {
          const e = { ...(h.everyone ?? {}) };
          if (o.everyone_off !== undefined) o.everyone_off > 0 ? (e.percentOff = o.everyone_off) : delete e.percentOff;
          if (o.everyone_drop !== undefined) o.everyone_drop > 0 ? (e.drop = o.everyone_drop) : delete e.drop;
          if (e.percentOff === undefined && e.drop === undefined) delete h.everyone;
          else h.everyone = e;
          parts.push(h.everyone ? `@everyone ${[e.percentOff ? `at ${e.percentOff}%+ off` : "", e.drop ? `when it falls ${e.drop}%+` : ""].filter(Boolean).join(" or ")}` : "no @everyone for deals");
        }
        if (o.price_errors === false) {
          h.priceErrors = false;
          parts.push("price errors off (they post as normal deals)");
        } else if (o.price_errors === true || o.error_off !== undefined || o.error_under !== undefined || o.error_ping !== undefined) {
          const pe = h.priceErrors === false || !h.priceErrors ? {} : { ...h.priceErrors };
          if (o.error_off !== undefined) pe.percentOff = o.error_off;
          if (o.error_under !== undefined) pe.under = o.error_under;
          if (o.error_ping !== undefined) o.error_ping ? delete pe.ping : (pe.ping = false);
          h.priceErrors = pe;
          if (!Object.keys(pe).length) delete h.priceErrors;
          parts.push(`price errors at ${pe.percentOff ?? 85}%+ off or under $${pe.under ?? 3}${pe.ping === false ? ", no @everyone" : ", with @everyone"}`);
        }
        if (!parts.length) throw new Error("nothing to change — pick at least one option");
        return `${h.name}: ${parts.join(" · ")}`;
      });
      return done(what, "-# @everyone needs at least one @everyone rule on the hunt; never on a hunt's first scan; at most 3 per scan.");
    }
    if (s === "stores") {
      const what = change((c) => {
        const h = findHunt(c, o.hunt);
        if (!o.on) {
          delete h.stores;
          return `${h.name}: no in-store look`;
        }
        const st = (c.anf!.watches.find((w) => w.stores)?.stores ?? (c.anf!.deals ?? []).find((x) => x.stores)?.stores);
        if (!st) throw new Error("pick your stores on a watch first (/watch stores), then turn this on");
        h.stores = JSON.parse(JSON.stringify(st));
        return `${h.name}: when a deal you were sent sells out online, it checks ${st.storeNumbers.length ? Object.values(st.storeNames ?? {}).join(", ") || `${st.storeNumbers.length} stores` : `every store within ${st.radiusMiles} mi`}`;
      });
      return done(what);
    }
    if (s === "channel") {
      const label = await channelLabel(i, o.channel);
      const what = change((c) => {
        const h = findHunt(c, o.hunt);
        h.discord = [label!];
        return `${h.name} posts to ${label}`;
      });
      return done(what);
    }
    if (s === "rename") {
      const to = String(o.name).trim();
      const from = findHunt(readSettings().config, o.hunt).name;
      const what = change((c) => {
        if ((c.anf!.deals ?? []).some((h) => h.name.toLowerCase() === to.toLowerCase())) throw new Error(`there's already a hunt called "${to}"`);
        findHunt(c, from).name = to;
        return `renamed ${from} → ${to}`;
      });
      renameHuntMemory(from, to);
      return done(what);
    }
    // speed
    const what = change((c) => {
      const a = c.anf!;
      const parts: string[] = [];
      if (o.full_min !== undefined || o.full_max !== undefined) {
        const cur = a.dealIntervalRangeMinutes ?? [10, 15];
        a.dealIntervalRangeMinutes = [o.full_min ?? cur[0], o.full_max ?? Math.max(cur[1], (o.full_min ?? cur[0]) + 1)];
        parts.push(`full scan every ${a.dealIntervalRangeMinutes.join("–")} min`);
      }
      if (o.fast_lane === false) {
        a.dealFastLaneMinutes = false;
        parts.push("fast lane off");
      } else if (o.fast_lane === true || o.fast_min !== undefined || o.fast_max !== undefined) {
        const cur = a.dealFastLaneMinutes || [2, 4];
        a.dealFastLaneMinutes = [o.fast_min ?? cur[0], o.fast_max ?? Math.max(cur[1], (o.fast_min ?? cur[0]) + 1)];
        parts.push(`fast lane every ${a.dealFastLaneMinutes.join("–")} min`);
      }
      if (!parts.length) throw new Error("nothing to change — pick at least one option");
      return `deal scans: ${parts.join(", ")}`;
    });
    return done(what);
  });
}

// A renamed hunt keeps what it learned (prices seen, what was posted).
function renameHuntMemory(from: string, to: string): void {
  try {
    const file = path.join(process.cwd(), "data", "state-anf-deals.json");
    if (!fs.existsSync(file)) return;
    // The deal hunter holds this in memory too — rename there (it saves it on its next scan).
    const st = getDealsState();
    if (st?.hunts?.[from] && !st.hunts[to]) {
      st.hunts[to] = st.hunts[from];
      delete st.hunts[from];
    }
  } catch {
    // worst case the renamed hunt re-baselines quietly
  }
}

async function alertsCmd(i: Interaction, s: string, o: Record<string, any>): Promise<Done> {
  if (s === "look") {
    const what = change((c) => {
      const a = c.anf!;
      const parts: string[] = [];
      if (o.name) (a.discordUsername = String(o.name).trim().slice(0, 80)), parts.push(`name "${a.discordUsername}"`);
      if (o.avatar_url !== undefined) {
        if (none(o.avatar_url)) delete a.discordAvatarUrl, parts.push("default avatar");
        else {
          const u = String(o.avatar_url).trim();
          if (!/^https:\/\/\S+$/.test(u)) throw new Error("the avatar needs an https:// image link");
          if (/cdn\.discordapp\.com\/attachments\/.*[?&]ex=/.test(u)) throw new Error("that's an expiring Discord attachment link — it would break in a day. Use a permanent image link");
          a.discordAvatarUrl = u;
          parts.push("new avatar");
        }
      }
      if (!parts.length) throw new Error("give a name and/or an avatar_url");
      return `alerts now show ${parts.join(" + ")}`;
    });
    return done(what);
  }
  const label = (await channelLabel(i, o.channel)) ?? undefined;
  if (s === "coupons") {
    const what = change((c) => {
      const a = c.anf!;
      if (!o.on) {
        delete a.accountAlerts;
        return "coupon + bag alerts off";
      }
      const to = label ?? a.accountAlerts?.discord?.[0];
      if (!to) throw new Error("pick a channel for them");
      const cur = a.accountAlerts?.intervalRangeMinutes;
      const range: [number, number] | undefined = o.every_min !== undefined || o.every_max !== undefined ? [o.every_min ?? cur?.[0] ?? 15, o.every_max ?? Math.max(cur?.[1] ?? 25, (o.every_min ?? 15) + 1)] : cur;
      a.accountAlerts = { discord: [to], ...(range ? { intervalRangeMinutes: range } : {}) };
      return `coupon + bag alerts on → ${to}${range ? ` (bag every ${range.join("–")} min)` : ""}`;
    });
    return done(what, sharedAccount().account ? "" : `⚠️ There's no A&F sign-in on the server yet (${sharedAccount().whyNot}) — add it in cli.py → Account.`);
  }
  // snapshot
  const what = change((c) => {
    const a = c.anf!;
    if (!o.on) {
      delete a.report;
      return "snapshot report off";
    }
    const times = o.times ? list(o.times).map((t) => t.padStart(5, "0")) : a.report?.times ?? ["09:00", "21:00"];
    const to = label ?? a.report?.discord?.[0];
    if (!to) throw new Error("pick a channel for it");
    a.report = { times, timezone: a.report?.timezone ?? "America/New_York", discord: [to] };
    return `snapshot at ${times.join(" & ")} → ${to}`;
  });
  return done(what);
}

function speedCmd(o: Record<string, any>): Done {
  const what = change((c) => {
    const a = c.anf!;
    const parts: string[] = [];
    if (o.online_min !== undefined || o.online_max !== undefined) {
      const cur = a.intervalRangeSeconds ?? [Math.round(a.intervalSeconds * 0.75), Math.round(a.intervalSeconds * 1.25)];
      const r: [number, number] = [o.online_min ?? cur[0], o.online_max ?? Math.max(cur[1], (o.online_min ?? cur[0]) + 1)];
      a.intervalRangeSeconds = r;
      a.intervalSeconds = Math.round((r[0] + r[1]) / 2);
      parts.push(`online every ${r.join("–")} s`);
    }
    if (o.store_min !== undefined || o.store_max !== undefined) {
      const base = a.storeIntervalSeconds ?? 120;
      const cur = a.storeIntervalRangeSeconds ?? [Math.round(base * 0.75), Math.round(base * 1.25)];
      const r: [number, number] = [o.store_min ?? cur[0], o.store_max ?? Math.max(cur[1], (o.store_min ?? cur[0]) + 1)];
      a.storeIntervalRangeSeconds = r;
      a.storeIntervalSeconds = Math.round((r[0] + r[1]) / 2);
      parts.push(`in-store every ${r.join("–")} s`);
    }
    if (!parts.length) {
      throw new Error(`nothing to change. Now: online every ${(a.intervalRangeSeconds ?? [a.intervalSeconds, a.intervalSeconds]).join("–")} s, in-store every ${(a.storeIntervalRangeSeconds ?? [a.storeIntervalSeconds ?? 120, a.storeIntervalSeconds ?? 120]).join("–")} s`);
    }
    return `restock checks: ${parts.join(", ")}`;
  });
  return done(what, "-# Faster = sooner alerts, but more requests to A&F from one IP (30–60 s is the tested pace).");
}

function channelCmd(i: Interaction, s: string, o: Record<string, any>): Out {
  if (s === "list") {
    const a = anfConfig();
    const uses = (l: string) => [
      ...a.watches.filter((w) => w.discord?.includes(l)).map((w) => `watch: ${w.name}`),
      ...(a.deals ?? []).filter((h) => h.discord?.includes(l)).map((h) => `deals: ${h.name}`),
      ...(a.accountAlerts?.discord?.includes(l) ? ["coupons + bag"] : []),
      ...(a.report?.discord?.includes(l) ? ["snapshot"] : []),
    ];
    const lines = activeHooks().map((h) => `**${h.label}** → <#${h.channelId}>${h.managed ? " (added here)" : ""}\n-# ${uses(h.label).join(" · ") || "nothing posts here yet"}`);
    return reply({ embeds: [{ title: "💬 Channels", color: COLOR.info, description: lines.join("\n").slice(0, 4096) || "No channels yet — /channel add." }] });
  }
  if (s === "remove") {
    return privately(async () => {
      const l = String(o.label);
      const a = anfConfig();
      const used = a.watches.some((w) => w.discord?.includes(l)) || (a.deals ?? []).some((h) => h.discord?.includes(l)) || a.accountAlerts?.discord?.includes(l) || a.report?.discord?.includes(l);
      if (used) throw new Error(`${l} is still used — move those to another channel first (see /channel list)`);
      const rec = activeHooks().find((h) => h.label === l);
      if (!rec) throw new Error("no such channel");
      if (!rec.managed) throw new Error(`${l} was set up in cli.py (a webhook secret) — remove it there`);
      await forgetChannel(l);
      return { message: { content: `🗑️ Forgot ${l}.` } };
    });
  }
  return privately(async () => {
    const ch = i.data?.resolved?.channels?.[o.channel];
    const r = await labelForChannel(o.channel, ch?.name ?? o.channel, i.guild_id ?? "", o.label);
    return { message: { content: `💬 <#${o.channel}> is ready as **${r.label}**${r.created ? "" : " (it already was)"} — pick it with \`channel:\` on /watch, /hunt or /alerts.` } };
  });
}

function shopifyCmd(s: string, o: Record<string, any>): Out {
  if (s === "list") {
    const st = readSettings().config.stores;
    const t = (x: Target) => (x.type === "all" ? "everything" : x.type === "keywords" ? `words: ${x.include.join(", ") || "any"}${x.exclude.length ? ` (not ${x.exclude.join(", ")})` : ""}` : `${x.type}: ${x.value}`);
    return reply({ embeds: [{ title: `🛍️ Shopify stores (${st.length})`, color: COLOR.info, description: st.map((x) => `**${x.name}** — ${x.url} · every ${x.intervalSeconds}s · new drops ${x.notifyNewProducts === false ? "off" : "on"}${x.cartLinks ? ` · cart ${x.cartLinks.mode}` : ""}\n${x.targets.map((y, n) => `  ${n + 1}. ${t(y)}`).join("\n")}`).join("\n\n").slice(0, 4096) || "No Shopify stores." }] });
  }
  return privately(async () => {
    if (s === "add") {
      let url = String(o.url).trim().replace(/\/+$/, "");
      if (!/^https?:\/\//.test(url)) url = `https://${url}`;
      try {
        const r = await fetch(`${url}/products.json?limit=1`, { signal: AbortSignal.timeout(10_000), headers: { "User-Agent": "Mozilla/5.0 (compatible; restock-monitor/1.0)" } });
        if (!r.ok) throw new Error(`it answered ${r.status}`);
        const j = (await r.json()) as { products?: unknown[] };
        if (!Array.isArray(j.products)) throw new Error("no product list");
      } catch (err) {
        throw new Error(`${url} doesn't look like a Shopify store (${(err as Error).message})`);
      }
      const name = String(o.name ?? new URL(url).hostname.replace(/^www\./, "").split(".")[0]).trim();
      const kw = list(o.keywords);
      const target: Target = kw.length ? { type: "keywords", include: kw, exclude: list(o.exclude) } : { type: "all" };
      const what = change((c) => {
        if (c.stores.some((x) => x.name.toLowerCase() === name.toLowerCase())) throw new Error(`there's already a store called "${name}"`);
        c.stores.push({ name, url, intervalSeconds: o.every ?? 60, targets: [target], ...(o.new_products === false ? { notifyNewProducts: false } : {}) } as StoreConfig);
        return `now watching ${name} (${url}) every ${o.every ?? 60}s — ${target.type === "all" ? "everything" : `products with ${kw.join(", ")}`}`;
      });
      return done(what, "-# Its first check learns what's there quietly; then restocks and new drops alert your phone.");
    }
    if (s === "remove") return done(change((c) => {
      const st = findStore(c, o.store);
      c.stores = c.stores.filter((x) => x !== st);
      if (!c.stores.length && !(c.anf?.watches.length || c.anf?.deals?.length)) throw new Error("that's the last thing the monitor watches — it needs at least one");
      return `stopped watching ${st.name}`;
    }));
    if (s === "target") return done(change((c) => {
      const st = findStore(c, o.store);
      const v = String(o.value ?? "").trim();
      if (o.type !== "all" && !v) throw new Error("give a value (the words / handle / type)");
      const t: Target = o.type === "all" ? { type: "all" } : o.type === "keywords" ? { type: "keywords", include: list(v), exclude: list(o.exclude) } : ({ type: o.type, value: o.type === "handle" ? v.replace(/^.*\/products\//, "").split(/[?#]/)[0] : v } as Target);
      st.targets.push(t);
      return `${st.name} also watches ${t.type === "all" ? "everything" : `${t.type} ${"value" in t ? t.value : (t as { include: string[] }).include.join(", ")}`}`;
    }));
    if (s === "untarget") return done(change((c) => {
      const st = findStore(c, o.store);
      const n = Number(o.number) - 1;
      if (!st.targets[n]) throw new Error(`${st.name} has ${st.targets.length} — see /shopify list`);
      if (st.targets.length === 1) throw new Error("a store needs at least one thing to watch — remove the store instead");
      st.targets.splice(n, 1);
      return `${st.name}: removed #${n + 1}`;
    }));
    return done(change((c) => {
      const st = findStore(c, o.store);
      const parts: string[] = [];
      if (o.every !== undefined) (st.intervalSeconds = o.every), parts.push(`every ${o.every}s`);
      if (o.new_products !== undefined) (o.new_products ? delete st.notifyNewProducts : (st.notifyNewProducts = false)), parts.push(`new drops ${o.new_products ? "on" : "off"}`);
      if (o.cart_links) (st.cartLinks = { mode: o.cart_links, quantity: st.cartLinks?.quantity ?? 1 }), parts.push(`cart buttons: ${o.cart_links}`);
      if (!parts.length) throw new Error("nothing to change — pick at least one option");
      return `${st.name}: ${parts.join(", ")}`;
    }));
  });
}

async function accountCmd(): Promise<Done> {
  const { account, whyNot } = sharedAccount();
  const a = anfConfig();
  const cart = a.watches.filter((w) => w.autoCart).map((w) => w.name);
  let status = account ? "checking…" : `🔴 ${whyNot}`;
  if (account) {
    if (account.rejectedReason) status = `🔴 ${account.rejectedReason}`;
    else {
      try {
        status = (await account.isSignedIn()) ? `🟢 Signed in${account.savedSessionAt ? ` (session from your Mac, saved ${ts(account.savedSessionAt)})` : ""}` : "🔴 Signed out — re-sync from your Mac: cli.py → Account → Sign in on this Mac → send to the server";
      } catch (err) {
        status = `🟡 Couldn't check right now (${(err as Error).message.slice(0, 120)})`;
      }
    }
  }
  return {
    message: {
      embeds: [{
        title: "👤 A&F account",
        color: status.startsWith("🟢") ? COLOR.ok : status.startsWith("🟡") ? COLOR.warn : COLOR.bad,
        fields: [
          { name: "Sign-in", value: status, inline: false },
          { name: "Auto-cart", value: cart.length ? cart.join("\n") : "off on every watch (`/watch edit auto_cart:True`)", inline: true },
          { name: "Coupon + bag alerts", value: a.accountAlerts ? `on → ${a.accountAlerts.discord.join(", ")}` : "off (`/alerts coupons`)", inline: true },
        ],
        footer: { text: "Sign-in / password changes stay in cli.py — never typed into Discord" },
      }],
    },
  };
}

function reportCmd(hours: number): Done {
  const now = Date.now();
  const since = now - hours * 3_600_000;
  const text = summarize(readSince(since, now), since, now);
  return { message: { content: `📊 **Last ${hours} h**\n\`\`\`\n${text.slice(0, 1850)}\n\`\`\`` } };
}

const LOG_FILTERS: Record<string, RegExp | null> = {
  alerts: /SENT|DISCORD SENT|HEALTH SENT|cart\]|ERROR|BLOCKED/,
  deals: /\[deals\]|\[account-watch\]/,
  restock: /online |in-store |SENT\]|cart\]/,
  errors: /ERROR|BLOCKED|FAILED|crash|failed|couldn't/i,
  all: null,
};

function logsEmbed(show: string, lines: number): any {
  const rows = recentLogs(LOG_FILTERS[show] ?? null, lines);
  const text = rows.map((r) => `${new Date(r.t).toISOString().slice(11, 19)} ${r.text.replace(/`/g, "'")}`).join("\n");
  return { title: `📜 Logs — ${show}`, color: COLOR.gray, description: text ? `\`\`\`\n${text.slice(-3900)}\n\`\`\`` : "Nothing yet since the last start.", footer: { text: "Times are UTC · kept in memory since the last start" } };
}

// ── Backups ──────────────────────────────────────────────────────────────────

interface Backup {
  file: string;
  at: number;
  config: MonitorConfig;
}

export function listBackups(): Backup[] {
  const dir = path.dirname(liveConfigPath());
  const out: Backup[] = [];
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    if (!/^config\.(prev|backup-\d{8}-\d{6})\.json$/.test(f)) continue;
    try {
      const full = path.join(dir, f);
      out.push({ file: f, at: fs.statSync(full).mtimeMs, config: JSON.parse(fs.readFileSync(full, "utf-8")) });
    } catch {
      // unreadable: skip
    }
  }
  return out.sort((a, b) => b.at - a.at);
}

const backupSummary = (c: MonitorConfig) => {
  const a = c.anf;
  return [`${a?.watches.length ?? 0} watch${a?.watches.length === 1 ? "" : "es"}`, `hunts: ${(a?.deals ?? []).map((h) => h.name).join(", ") || "none"}`, a?.accountAlerts ? "coupons on" : "", a?.report ? "snapshot on" : ""].filter(Boolean).join(" · ");
};

function backupsMenu(): Done {
  const b = listBackups();
  if (!b.length) return { message: { content: "No saved versions yet — every change from now on keeps one." } };
  return {
    message: {
      content: `🗂️ **Saved versions of the settings** (newest first). Now: ${backupSummary(readSettings().config)}\nPick one to see your options:`,
      components: [{ type: 1, components: [{ type: 3, custom_id: encodeId("bkp"), placeholder: "Pick a saved version", options: b.slice(0, 25).map((x) => ({ label: `${new Date(x.at).toLocaleString("en-US", { timeZone: anfConfig().report?.timezone ?? "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}${x.file === "config.prev.json" ? " (before the last change)" : ""}`.slice(0, 100), description: backupSummary(x.config).slice(0, 100), value: x.file })) }] }],
    },
  };
}

// "Add back what's missing": hunts / watches / channels-settings that the backup has and the
// current settings don't — everything you've set since is kept.
export function mergeMissing(current: MonitorConfig, backup: MonitorConfig): { config: MonitorConfig; added: string[] } {
  const c: MonitorConfig = JSON.parse(JSON.stringify(current));
  const added: string[] = [];
  const a = c.anf!;
  const b = backup.anf;
  if (!b) return { config: c, added };
  for (const h of b.deals ?? []) if (!(a.deals ?? []).some((x) => x.name === h.name)) (a.deals = [...(a.deals ?? []), h]), added.push(`hunt ${h.name}`);
  for (const w of b.watches) if (!a.watches.some((x) => x.productId === w.productId)) a.watches.push(w), added.push(`watch ${w.name}`);
  if (b.accountAlerts && !a.accountAlerts) (a.accountAlerts = b.accountAlerts), added.push("coupon + bag alerts");
  if (b.report && !a.report) (a.report = b.report), added.push("snapshot report");
  for (const st of backup.stores ?? []) if (!c.stores.some((x) => x.name === st.name)) c.stores.push(st), added.push(`Shopify ${st.name}`);
  return { config: c, added };
}

export async function onManageComponent(i: Interaction): Promise<Out | null> {
  const p = decodeId(i.data?.custom_id ?? "");
  if (!p) return null;
  if (p.act === "rsx") return { now: { type: 7, data: { content: "✖️ Cancelled — nothing changed.", embeds: [], components: [] } } };
  if (p.act === "rst") {
    scheduleRestart("restart from Discord");
    return { now: { type: 7, data: { content: "♻️ Restarting — back in ~10 s.", components: [] } } };
  }
  if (p.act === "hrm") {
    return { defer: "update", run: async () => done(change((c) => {
      const h = findHunt(c, p.extra);
      c.anf!.deals = (c.anf!.deals ?? []).filter((x) => x !== h);
      if (!c.stores.length && !c.anf!.watches.length && !c.anf!.deals.length) throw new Error("that's the last thing the monitor watches — add something else first");
      return `deleted the hunt ${h.name}`;
    })) };
  }
  if (p.act === "hsec") {
    const picked: string[] = (i.data?.values ?? []).map(String);
    return { defer: "update", run: async () => done(change((c) => {
      const h = findHunt(c, p.extra);
      if (!picked.length && !h.search) throw new Error("pick at least one section (or give the hunt a search term first)");
      if (picked.length) h.categories = picked;
      else delete h.categories;
      if (h.categoryNames) {
        h.categoryNames = Object.fromEntries(Object.entries(h.categoryNames).filter(([k]) => picked.includes(k)));
        if (!Object.keys(h.categoryNames).length) delete h.categoryNames;
      }
      return `${h.name} scans ${picked.length ? picked.map((id) => sectionName(h, id).split(" —")[0]).join(" + ") : "only its search"}`;
    }), "-# New sections start with a quiet first scan (what's already on sale posts once, no @everyone).") };
  }
  if (p.act === "bkp") {
    const file = String(i.data?.values?.[0] ?? "");
    const b = listBackups().find((x) => x.file === file);
    if (!b) return { now: { type: 7, data: { content: "That saved version is gone.", components: [] } } };
    const { added } = mergeMissing(readSettings().config, b.config);
    return { now: { type: 7, data: {
      content: `🗂️ **${file}** — ${backupSummary(b.config)}\n• **Add back what's missing** keeps everything you have now and adds: ${added.join(", ") || "nothing (you already have all of it)"}\n• **Restore it exactly** replaces the current settings with that version.\n-# Either way the current settings are saved first, so you can undo.`,
      components: [row(button("Add back what's missing", "➕", encodeId("bkm", {}, file), 3, !added.length), button("Restore it exactly", "↩️", encodeId("bkr", {}, file), 4), button("Cancel", "✖️", encodeId("rsx")))],
    } } };
  }
  if (p.act === "bkm" || p.act === "bkr") {
    return { defer: "update", run: async () => {
      const b = listBackups().find((x) => x.file === p.extra);
      if (!b) throw new Error("that saved version is gone");
      const current = readSettings().config;
      const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
      fs.writeFileSync(path.join(path.dirname(liveConfigPath()), `config.backup-${stamp}.json`), JSON.stringify(current, null, 2));
      if (p.act === "bkr") {
        writeSettings(b.config, { reason: `restored ${p.extra}` });
        forgetConfigCache();
        return done(`restored the settings from ${p.extra}`, `-# The settings from just before are saved too (/settings backups).`);
      }
      const { config, added } = mergeMissing(current, b.config);
      if (!added.length) return { message: { content: "Nothing missing — you already have everything in that version.", components: [] } };
      writeSettings(config, { reason: `added back from ${p.extra}: ${added.join(", ")}` });
      forgetConfigCache();
      return done(`added back ${added.join(", ")}`);
    } };
  }
  return null;
}

// Autocomplete for the new pickers.
export function manageSuggest(field: string, q: string): Array<{ name: string; value: string }> | null {
  const match = (n: string) => !q || n.toLowerCase().includes(q.toLowerCase());
  if (field === "label") return activeHooks().filter((h) => match(h.label)).map((h) => ({ name: `${h.label}${h.managed ? "" : " (from cli.py)"}`, value: h.label }));
  if (field === "store") return readSettings().config.stores.filter((s) => match(s.name)).map((s) => ({ name: s.name, value: s.name }));
  return null;
}

