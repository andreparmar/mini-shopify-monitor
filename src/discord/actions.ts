// What each button does. Every action that reads A&F goes through live.ts (paced, cached,
// its own session). Only two things change anything outside Discord:
//   🛒 Add to bag — adds ONE unit to your A&F bag, after you pick the size (that's the confirm)
//   👀 Watch / 🎯 Target — change the monitor's settings (it restarts ~10 s to apply)

import { autoCart, lowestPrice } from "../anf/monitor";
import { activeCoupons } from "../anf/coupons";
import { getDealsState, lastCheck, sharedAccount } from "../anf/hub";
import { bagPercent, fmt, percentOff, sizeText, yourSkus, type DealListing } from "../anf/deals";
import { record as journal } from "../anf/journal";
import { stats, startedAt, ago } from "../anf/stats";
import { factoryResetSettings, updateSettings, restartPending } from "../settings";
import type { AnfCollection, AnfSku, AnfStoreWatch, AnfWatch } from "../anf/types";
import { activeHooks, labelsForChannel, hookUrl } from "./hooks";
import { button, decodeId, encodeId, huntKey, linkButton, row, type ItemRef, type Parsed } from "./ids";
import { T, onPost, privately, problem, reply, say, userOf, type Done, type Interaction, type Out } from "./interact";
import { anfConfig, forgetConfigCache, huntByKey, liveBatch, liveCollection, liveSearch, liveStats, liveStores, mySizes, storesFor, watchesFor, type Mine } from "./live";
import { findPost, forgetPost, markPosts, SOLD_OUT_COLOR, withBagButton, withStatus } from "./posts";
import { clearPrefs, getPrefs, muteProduct, muteWord } from "./prefs";
import { BAG_URL, COLOR, otherColorsLine, bagEmbed, bestPriceView, dealListLines, liveView, postedPriceOf, productEmbed, rewardsEmbed, storeLines, storeRows, ts, upsertField, type DealRow } from "./render";
import { discord } from "./rest";

export const APPLY_NOTE = "-# Applied — the monitor uses it from its next check (no restart).";
const CHECKOUT_URL = "https://www.abercrombie.com/shop/us/checkout";

// ── Shared steps ─────────────────────────────────────────────────────────────

interface Loaded {
  col: AnfCollection;
  at: number;
  m: Mine;
  name: string;
  pdpUrl: string;
}

export async function load(ref: Pick<ItemRef, "collectionId" | "productId" | "ctx">, fresh = false): Promise<Loaded> {
  if (!ref.collectionId || !ref.productId) throw new Error("this post doesn't say which item it's about");
  const { col, at } = await liveCollection(ref.collectionId, ref.productId, watchesFor(ref.productId)[0]?.pdpUrl, fresh);
  const cw = col.colorways.find((c) => c.productId === ref.productId);
  const name = cw?.name ?? watchesFor(ref.productId)[0]?.name ?? "item";
  return { col, at, m: mySizes(ref.ctx, ref.productId, col, name), name, pdpUrl: cw?.pdpUrl ?? watchesFor(ref.productId)[0]?.pdpUrl ?? "https://www.abercrombie.com/shop/us" };
}

// The post's embed with a fresh "🔄 Live check" block, and its sold-out / back / price-up line.
export function refreshedPost(embed: any, components: any[] | undefined, l: Loaded): { embed: any; components: any[] | undefined; soldOut: boolean } {
  const posted = postedPriceOf(embed);
  const v = liveView(l.m, posted, l.at);
  const colors = l.col?.colorways ? otherColorsLine(l.col, l.m.own[0]?.productId ?? "", l.m.mine) : null;
  let e = upsertField(embed, "🔄 Live check", [...v.lines, ...(colors ? [colors] : [])].join("\n"));
  const t = ts(l.at, "t");
  if (v.soldOut) {
    e = withStatus(e, `⛔ **SOLD OUT in your size** · ${t}`, SOLD_OUT_COLOR);
  } else if (posted !== null && v.price !== null && v.price > posted * 1.03) {
    e = withStatus(e, `⚠️ **PRICE UP** — now ${fmt(v.price)} · ${t}`, SOLD_OUT_COLOR);
  } else if (/^(⛔|⚠️) \*\*/.test(String(embed?.description ?? ""))) {
    e = withStatus(e, `🔁 **BACK in your size** · ${t}`, COLOR.ok);
  }
  return { embed: e, components: withBagButton(components, !v.soldOut), soldOut: v.soldOut };
}

export async function storeCheck(l: Loaded): Promise<{ lines: string[]; any: boolean }> {
  const st = storesFor(l.m);
  const skus = l.m.mine.length ? l.m.mine : l.m.own;
  const { stores, at } = await liveStores(skus.map((s) => s.shortSku), st.radiusMiles, l.pdpUrl);
  const rows = storeRows(stores, skus, st.storeNumbers);
  const total = st.storeNumbers.length ? st.storeNumbers.length : stores.length;
  return { lines: storeLines(rows, at, total), any: rows.some((r) => r.per.length) };
}

// The Discord channels (labels) a new watch posts to: this channel, else your watch's channel.
export function labelsFor(i: Interaction): string[] {
  const here = i.channel_id ? labelsForChannel(i.channel_id) : [];
  if (here.length) return here.slice(0, 1);
  const a = anfConfig();
  return a.watches.find((w) => w.discord?.length)?.discord?.slice(0, 1) ?? (a.deals ?? []).find((h) => h.discord?.length)?.discord?.slice(0, 1) ?? [];
}

export interface WatchOpts {
  phone: boolean;
  labels: string[];
  target?: number;
  autoCart?: boolean;
  stockChanges?: boolean;
  stores?: AnfStoreWatch;
}

// Adds (or updates) a restock + price watch for this colorway and your sizes.
export function saveWatch(col: AnfCollection, productId: string, sizes: AnfSku[], o: WatchOpts): string {
  const cw = col.colorways.find((c) => c.productId === productId);
  if (!cw) throw new Error("A&F didn't return this colorway");
  if (!/^https:\/\/www\.abercrombie\.com\/shop\//.test(cw.pdpUrl)) throw new Error("this item has no usable product link");
  if (!o.phone && !o.labels.length) throw new Error("no Discord channel to post this watch to — use it in one of the monitor's channels");
  const own = col.skus.filter((s) => s.productId === productId);
  const picked = sizes.length ? sizes : own;
  const what = updateSettings((c) => {
    const anf = c.anf!;
    const existing = anf.watches.find((w) => w.productId === productId);
    if (existing) {
      if (o.target !== undefined) existing.targetPrice = o.target;
      if (o.stores) existing.stores = o.stores;
      if (o.phone) delete existing.phone;
      for (const l of o.labels) if (!(existing.discord ?? []).includes(l)) existing.discord = [...(existing.discord ?? []), l];
      return `updated the watch on ${existing.name}${o.target !== undefined ? ` (target ${fmt(o.target)})` : ""}`;
    }
    const w: AnfWatch = {
      name: cw.name,
      pdpUrl: cw.pdpUrl,
      productId,
      collectionId: col.collectionId,
      shortSkus: picked.map((s) => s.shortSku),
      sizeLabels: picked.map(sizeText),
      sizes: [...new Set(picked.map((s) => s.size))],
      lengths: [...new Set(picked.map((s) => s.length).filter((x): x is string => !!x))],
      color: cw.color,
      kicId: cw.kicId,
      imageUrl: cw.imageUrl,
      ...(o.labels.length ? { discord: o.labels } : {}),
      ...(o.phone ? {} : { phone: false }),
      autoCart: o.autoCart ?? false,
      stockChanges: o.stockChanges ?? false,
      ...(o.target !== undefined ? { targetPrice: o.target } : {}),
      ...(o.stores ? { stores: o.stores } : {}),
    };
    anf.watches.push(w);
    return `now watching ${cw.name} (${w.sizeLabels!.join(", ")})`;
  });
  forgetConfigCache();
  return what;
}

export function deleteWatch(productId: string): string {
  const what = updateSettings((c) => {
    const before = c.anf!.watches.length;
    const name = c.anf!.watches.find((w) => w.productId === productId)?.name;
    c.anf!.watches = c.anf!.watches.filter((w) => w.productId !== productId);
    if (c.anf!.watches.length === before) throw new Error("that item isn't watched");
    if (!c.anf!.watches.length && !(c.anf!.deals ?? []).length) throw new Error("that's your only watch and there are no deal hunts — the monitor needs at least one");
    return `stopped watching ${name}`;
  });
  forgetConfigCache();
  return what;
}

// The word to offer for "hide everything like this": the item type at the end of the name.
export function itemWord(name: string): string | null {
  const w = name.toLowerCase().replace(/[^a-z\s-]/g, " ").split(/\s+/).filter((x) => x.length > 2);
  const last = w[w.length - 1];
  if (!last) return null;
  return last.length > 4 && last.endsWith("s") && !last.endsWith("ss") ? last.slice(0, -1) : last;
}

async function deletePost(i: Interaction, messageId: string): Promise<boolean> {
  const known = findPost(messageId);
  const hook = known?.ref.hook ?? (i.message?.webhook_id ? activeHooks().find((h) => h.id === i.message.webhook_id) : undefined);
  const url = typeof hook === "string" ? hook : hook ? hookUrl(hook) : undefined;
  if (!url) return false;
  await discord(`${url}/messages/${messageId}`, { method: "DELETE", auth: false });
  forgetPost(messageId);
  return true;
}

export function statusEmbed(): any {
  const snap = stats.snapshot();
  const w = snap.window;
  const p = getPrefs();
  const deals = getDealsState();
  const a = anfConfig();
  const now = Date.now();
  const lastAgo = (t?: number) => (t ? ts(t) : "not yet");
  const hunts = (a.deals ?? []).map((h) => {
    const hs = deals?.hunts?.[h.name];
    const watched = hs ? Object.values(hs.products ?? {}).filter((m: any) => m.back).length : 0;
    const paused = p.pausedHunts[h.name] ? ` · ⏸️ paused until ${ts(p.pausedHunts[h.name], "t")}` : "";
    return `**${h.name}** — last check ${lastAgo(lastCheck[`deals:${h.name}`])} · full scan ${hs?.lastFullAt ? ts(hs.lastFullAt) : "not yet"} · ${Object.keys(hs?.products ?? {}).length.toLocaleString()} products · ${watched} deals watched for your size${paused}`;
  });
  const acc = sharedAccount();
  const mutes = Object.keys(p.mutedProducts).length + Object.keys(p.mutedWords).length;
  const paused = [p.pause.deals ? `deals until ${ts(p.pause.deals, "t")}` : "", p.pause.phone ? `phone until ${ts(p.pause.phone, "t")}` : ""].filter(Boolean);
  return {
    title: "📊 Monitor status",
    color: restartPending() ? COLOR.warn : COLOR.ok,
    description: [
      `Running for **${ago(now - startedAt)}**${process.env.FLY_IMAGE_REF ? ` · ${process.env.FLY_IMAGE_REF.split(":").pop()}` : ""}${restartPending() ? " · ♻️ restarting to apply your changes" : ""}`,
      `Restock checks: last ${lastAgo(lastCheck.online)} · in-store ${lastAgo(lastCheck.store)}`,
      `Since ${ts(w.since)}: ${w.ok.online} online ✓ · ${w.blocked.online + w.failed.online} failed · ${w.ok["in-store"]} in-store ✓ · alerts ${Object.entries(w.alerts).map(([k, n]) => `${k} ${n}`).join(", ") || "none"}`,
    ].join("\n"),
    fields: [
      { name: `Watches (${a.watches.length})`, value: a.watches.map((x) => `• ${x.name} — ${(x.sizeLabels ?? x.sizes).join(", ") || "all sizes"}${x.targetPrice ? ` · 🎯 ${fmt(x.targetPrice)}` : ""}${x.phone === false ? " · Discord only" : ""}`).join("\n").slice(0, 1024) || "none", inline: false },
      { name: "Deal hunts", value: hunts.join("\n").slice(0, 1024) || "none", inline: false },
      { name: "A&F account", value: acc.account ? (acc.account.rejectedReason ? `🔴 ${acc.account.rejectedReason}` : "🟢 on the server (auto-cart + 🛒 buttons)") : `🔴 ${acc.whyNot}`, inline: true },
      { name: "Your switches", value: [mutes ? `${mutes} muted` : "", paused.length ? `⏸️ ${paused.join(", ")}` : "", p.quiet ? `🌙 quiet ${p.quiet.start}–${p.quiet.end}` : ""].filter(Boolean).join("\n") || "none", inline: true },
      { name: "Bot", value: `${liveStats.requests} A&F checks · ${liveStats.cached} from cache${liveStats.blocks ? ` · ${liveStats.blocks} slow-downs` : ""}`, inline: true },
    ],
    footer: { text: "Live from the server" },
    timestamp: new Date().toISOString(),
  };
}

// The best deals the hunt knows of right now in your sizes, re-checked live (one request).
export async function bestDeals(huntName?: string, limit = 10): Promise<any> {
  const st = getDealsState();
  const hunts = (anfConfig().deals ?? []).filter((h) => !huntName || h.name === huntName);
  if (!st || !hunts.length) return { content: "No deal-hunt data yet — give it a scan or two." };
  type C = { hunt: string; id: string; name: string; price: number; original: number | null; collectionId: string; url: string };
  const cands: C[] = [];
  for (const h of hunts) {
    for (const [id, m] of Object.entries<any>(st.hunts?.[h.name]?.products ?? {})) {
      if (!m.back?.info || m.back.had === false || getPrefs().mutedProducts[id]) continue;
      cands.push({ hunt: h.name, id, name: m.back.info.name, price: m.price, original: m.back.info.original, collectionId: m.back.info.collectionId, url: m.back.info.pdpUrl });
    }
  }
  cands.sort((x, y) => percentOff(y.price, y.original) - percentOff(x.price, x.original) || x.price - y.price);
  const top = cands.slice(0, 8);
  const rows: DealRow[] = [];
  if (top.length) {
    const cols = await liveBatch(top.map((c) => ({ collectionId: c.collectionId, productId: c.id })), top[0].url);
    for (const c of top) {
      const col = cols.get(c.id);
      const h = hunts.find((x) => x.name === c.hunt)!;
      if (!col) continue;
      const mine = yourSkus(h, c.id, col, c.name).filter((s) => s.available);
      if (!mine.length) continue;
      const price = Math.min(c.price, lowestPrice(mine) ?? Infinity);
      rows.push({ name: c.name, price, original: c.original, sizes: mine.map((s) => `${sizeText(s)} ×${s.inventory}`).join(", "), url: c.url.split("?")[0] });
    }
  }
  for (const c of cands.slice(8)) if (rows.length < limit) rows.push({ name: c.name, price: c.price, original: c.original, sizes: "(not re-checked)", url: c.url.split("?")[0] });
  return {
    embeds: [{
      title: `📋 Best deals in your sizes${huntName ? ` — ${huntName}` : ""}`,
      color: COLOR.deal,
      description: rows.length ? dealListLines(rows.slice(0, limit)).join("\n").slice(0, 4096) : "Nothing in your sizes right now.",
      footer: { text: "Top ones re-checked live just now" },
    }],
  };
}

// ── Buttons ──────────────────────────────────────────────────────────────────

export async function onButton(i: Interaction): Promise<Out> {
  const { onManageComponent } = await import("./manage");
  const managed = await onManageComponent(i);
  if (managed) return managed;
  const p = decodeId(i.data?.custom_id ?? "");
  if (!p) return say("That button is from an older version — it no longer does anything.");
  const msg = i.message;
  const embed = msg?.embeds?.[0];
  switch (p.act) {
    case "rc":
      return onPost(async () => {
        const l = await load(p, true);
        const r = refreshedPost(embed, msg?.components, l);
        if (r.soldOut) markPosts(p.productId, { type: "soldout" });
        return { message: { embeds: [r.embed, ...(msg?.embeds ?? []).slice(1)], components: r.components } };
      });
    case "st":
      return onPost(async () => {
        const l = await load(p);
        const s = await storeCheck(l);
        return { message: { embeds: [upsertField(embed, "🏬 Stores (live)", s.lines.join("\n")), ...(msg?.embeds ?? []).slice(1)], components: msg?.components } };
      });
    case "ab":
      return privately(() => bagPicker(p));
    case "abx":
      return onPost(() => addToBag(p));
    case "bp":
      return privately(async () => {
        const l = await load(p);
        const fromPost = bagPercent((embed?.fields ?? []).map((f: any) => f.value).join(" "));
        return { message: { embeds: [await bestPriceEmbed(l, p, fromPost)] } };
      });
    case "wa":
      return privately(async () => watchMenu(p));
    case "wad":
    case "wap":
      return onPost(async () => {
        const l = await load(p);
        const what = saveWatch(l.col, p.productId, l.m.mine, { phone: p.act === "wap", labels: labelsFor(i) });
        return { message: { content: `👀 ${cap(what)} — restocks of your size and any markdown, ${p.act === "wap" ? "on your phone + Discord" : "in Discord"}.\n${APPLY_NOTE}`, components: [] } };
      });
    case "wrm":
      return onPost(async () => ({ message: { content: `🗑️ ${cap(deleteWatch(p.productId))}.\n${APPLY_NOTE}`, components: [] } }));
    case "tg":
    case "wat":
      return { now: { type: T.MODAL, data: targetModal(p) } };
    case "nf":
      return notForMe(p, i);
    case "nfi":
    case "nfd":
    case "nfw":
      return onPost(async () => {
        const name = (p.act === "nfw" ? p.extra : findPost(p.extra)?.ref.name) ?? "this item";
        if (p.act === "nfw") muteWord(p.extra, null);
        else muteProduct(p.productId, name, null);
        let deleted = false;
        if (p.act === "nfd" && p.extra) deleted = await deletePost(i, p.extra).catch(() => false);
        const what = p.act === "nfw" ? `anything with **"${p.extra}"** in the name` : "this item";
        return { message: { content: `🙈 Hidden ${what} from deal posts${deleted ? " and deleted the post" : ""}. Undo with \`/mute remove\`.`, components: [] } };
      });
    case "mu":
      return reply({
        content: "🔕 Mute this item's **stock-change pings and price posts** for how long? (Restock alerts still come — those are the point.)",
        components: [row(...[["1 h", "1"], ["8 h", "8"], ["24 h", "24"], ["1 week", "168"], ["Until I unmute", "0"]].map(([label, h]) => button(label, "🔕", encodeId("mux", p, h))))],
      });
    case "mux":
      return onPost(async () => {
        const hours = Number(p.extra);
        const name = watchesFor(p.productId)[0]?.name ?? findPost(i.message?.id ?? "")?.ref.name ?? "this item";
        muteProduct(p.productId, name, hours ? Date.now() + hours * 3_600_000 : null);
        return { message: { content: `🔕 Muted **${name}** ${hours ? `for ${hours} h` : "until you unmute it"} (stock-change pings + price posts). Restocks still alert. Undo: \`/mute remove\`.`, components: [] } };
      });
    case "ok":
    case "no":
      return onPost(async () => {
        const who = userOf(i)?.username ?? "you";
        journal({ t: Date.now(), k: "alert", kind: p.act === "ok" ? "STORE GOT IT" : "STORE NOT THERE", name: embed?.title ?? "item", sizes: [] });
        const footer = String(embed?.footer?.text ?? "").replace(/ · (✅|❌).*$/, "");
        const mark = p.act === "ok" ? `✅ ${who} got it` : `❌ wasn't there (${who})`;
        return { message: { embeds: [{ ...embed, footer: { ...(embed?.footer ?? {}), text: `${footer} · ${mark}` } }, ...(msg?.embeds ?? []).slice(1)], components: msg?.components } };
      });
    case "pb":
      return privately(async () => ({ message: await bestDeals(p.ctx.startsWith("h") ? huntByKey(p.ctx.slice(1))?.name : undefined) }));
    case "mb":
      return privately(async () => ({ message: await bagMessage() }));
    case "rw":
      return privately(async () => ({ message: await rewardsMessage() }));
    case "ss":
      return reply({ embeds: [statusEmbed()] });
    case "frx":
      return { now: { type: T.UPDATE, data: { content: "✖️ Cancelled — nothing changed.", embeds: [], components: [] } } };
    case "frs":
      return onPost(async () => {
        const { backup } = factoryResetSettings();
        clearPrefs();
        forgetConfigCache();
        console.log(`[discord] factory reset (backup ${backup})`);
        return { message: { content: `🏭 **Factory reset done.** Settings are back to the starting template; mutes, pauses and quiet hours are cleared.\n↩️ Changed your mind? \`/settings undo\` brings the settings back (backup kept: \`${backup}\`).\n${APPLY_NOTE}`, embeds: [], components: [] } };
      });
    default:
      return say("That button isn't supported anymore.");
  }
}

export async function onModal(i: Interaction): Promise<Out> {
  const p = decodeId(i.data?.custom_id ?? "");
  if (!p || p.act !== "tgm") return say("That form is from an older version.");
  const raw = String(i.data?.components?.[0]?.components?.[0]?.value ?? "").trim();
  return privately(async () => {
    const clear = /^(none|off|clear|remove|0)$/i.test(raw);
    const price = clear ? undefined : Number(raw.replace(/[$,\s]/g, ""));
    if (!clear && !(Number.isFinite(price) && price! > 0 && price! < 10_000)) throw new Error(`"${raw}" isn't a price — type something like 45 or 39.99`);
    const watched = watchesFor(p.productId).length > 0;
    if (clear) {
      if (!watched) return { message: { content: "Nothing to clear — this item isn't watched." } };
      updateSettings((c) => {
        for (const w of c.anf!.watches) if (w.productId === p.productId) delete w.targetPrice;
        return "cleared the target price";
      });
      forgetConfigCache();
      return { message: { content: `🎯 Target cleared — you'll still get any markdown.\n${APPLY_NOTE}` } };
    }
    if (watched) {
      updateSettings((c) => {
        for (const w of c.anf!.watches) if (w.productId === p.productId) w.targetPrice = price;
        return `target ${fmt(price!)}`;
      });
      forgetConfigCache();
      return { message: { content: `🎯 Target set: **${fmt(price!)}** — you'll get a post when it's at or under that (and on any markdown).\n${APPLY_NOTE}` } };
    }
    const l = await load(p);
    const what = saveWatch(l.col, p.productId, l.m.mine, { phone: false, labels: labelsFor(i), target: price });
    return { message: { content: `🎯 ${cap(what)} with a **${fmt(price!)}** target (Discord).\n${APPLY_NOTE}` } };
  });
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function targetModal(p: Parsed): any {
  const current = watchesFor(p.productId).find((w) => w.targetPrice !== undefined)?.targetPrice;
  return {
    custom_id: encodeId("tgm", p),
    title: "Target price",
    components: [{
      type: 1,
      components: [{ type: 4, custom_id: "price", label: "Tell me when it's at or under ($)", style: 1, min_length: 1, max_length: 10, required: true, placeholder: "e.g. 39.99 (or 'none' to clear)", ...(current ? { value: String(current) } : {}) }],
    }],
  };
}

async function bagPicker(p: Parsed): Promise<Done> {
  const l = await load(p, true);
  const inStock = l.m.mine.filter((s) => s.available);
  const others = l.m.own.filter((s) => s.available && !l.m.mine.includes(s));
  if (!inStock.length) {
    return { message: { content: `⛔ **${l.name}** — your size is sold out online right now${others.length ? ` (in stock: ${others.map(sizeText).join(", ")})` : ""} — tap 🏬 Stores on the post to check your stores.`, components: [] } };
  }
  const pick = [...inStock, ...others].slice(0, 10);
  const btn = (s: AnfSku) => button(`${sizeText(s)} · ${fmt(lowestPrice([s]) ?? 0)}${l.m.mine.includes(s) ? "" : " (not your size)"}`, "🛒", encodeId("abx", p, s.shortSku), l.m.mine.includes(s) ? 3 : 2);
  const rows = [row(...pick.slice(0, 5).map(btn)), ...(pick.length > 5 ? [row(...pick.slice(5, 10).map(btn))] : [])];
  return { message: { content: `🛒 Add **${l.name}** to your A&F bag — tap the size (adds 1):`, components: rows } };
}

async function addToBag(p: Parsed): Promise<Done> {
  const { account, whyNot } = sharedAccount();
  if (!account) throw new Error(`can't add to your bag: ${whyNot}. Fix: cli.py → A&F account → Sign in on this Mac → send to Fly`);
  const l = await load(p);
  const sku = l.m.own.find((s) => s.shortSku === p.extra);
  if (!sku) throw new Error("that size isn't listed anymore");
  const cart = await autoCart(account, account.rejectedReason ?? "not signed in", [sku], l.pdpUrl);
  const o = cart.outcomes[0];
  journal({ t: Date.now(), k: "alert", kind: "BOT ADD TO BAG", name: l.name, sizes: [sizeText(sku)], cart: cart.error ?? (o ? `${o.shortSku} ${o.status}` : "?") });
  const links = [row(linkButton("Open bag", BAG_URL, "👜"), linkButton("Checkout", CHECKOUT_URL, "💳"))];
  if (cart.error) throw new Error(`couldn't add it — ${cart.error}`);
  if (!o || o.status === "failed") throw new Error(`A&F refused the add${o && "reason" in o ? `: ${o.reason}` : ""}`);
  return { message: { content: o.status === "already" ? `🛍️ **${l.name}** (${sizeText(sku)}) was already in your bag.` : `🛍️ Added **${l.name}** — **${sizeText(sku)}** to your bag. Being in the bag doesn't hold it — check out soon.`, components: links } };
}

async function bestPriceEmbed(l: Loaded, p: Parsed, bagFromPost: number): Promise<any> {
  const avail = l.m.mine.filter((s) => s.available);
  let listing: DealListing | null = null;
  try {
    listing = (await liveSearch(l.name)).find((x) => x.productId === p.productId) ?? null;
  } catch {
    listing = null; // the post's promo text is the fallback
  }
  const v = bestPriceView(l.name, avail.length ? avail : l.m.own, listing, activeCoupons(), bagFromPost);
  return productEmbed(l.col, p.productId, { title: `🏷️ Best price — ${l.name}`, lines: [`-# ${avail.length ? `your sizes (${l.m.whose})` : "your size is sold out — any size"}`, ...v.lines], color: COLOR.deal });
}

function watchMenu(p: Parsed): Done {
  const watched = watchesFor(p.productId)[0];
  if (watched) {
    return { message: {
      content: `👀 Already watching **${watched.name}** (${(watched.sizeLabels ?? watched.sizes).join(", ") || "all sizes"}${watched.targetPrice ? ` · target ${fmt(watched.targetPrice)}` : ""}).`,
      components: [row(button("Set target", "🎯", encodeId("wat", p)), button("Stop watching", "🗑️", encodeId("wrm", p), 4))],
    } };
  }
  return { message: {
    content: "👀 Watch this for **your size coming back** and **any markdown**. Where?",
    components: [row(button("Discord only", "💬", encodeId("wad", p), 1), button("Phone + Discord", "📱", encodeId("wap", p)), button("With a target price…", "🎯", encodeId("wat", p)))],
  } };
}

function notForMe(p: Parsed, i: Interaction): Out {
  const name = i.message?.embeds?.[0]?.title ?? "";
  const word = itemWord(name);
  const mid = i.message?.id ?? "";
  return reply({
    content: `🙈 Hide **${name || "this item"}** from future deal posts?`,
    components: [row(
      button("Hide this item", "🙈", encodeId("nfi", p, mid), 2),
      button("Hide + delete this post", "🗑️", encodeId("nfd", p, mid), 4),
      ...(word && word.length <= 30 ? [button(`Hide all "${word}"`, "🚫", encodeId("nfw", p, word))] : []),
    )],
  });
}

export async function bagMessage(): Promise<any> {
  const { account, whyNot } = sharedAccount();
  if (!account) throw new Error(`no A&F account on the server: ${whyNot}`);
  const bag = await account.bagDetails();
  return { embeds: [bagEmbed(bag, activeCoupons())], components: [row(linkButton("Open bag", BAG_URL, "👜"), linkButton("Checkout", CHECKOUT_URL, "💳"))] };
}

export async function rewardsMessage(): Promise<any> {
  const { account } = sharedAccount();
  let list = activeCoupons();
  let note = "saved list";
  if (account) {
    try {
      list = await account.coupons();
      note = "live";
    } catch {
      // the saved list
    }
  }
  const e = rewardsEmbed(list);
  return { embeds: [{ ...e, footer: { text: `From your A&F account (${note}, read-only)` } }] };
}

