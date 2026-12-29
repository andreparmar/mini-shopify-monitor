// What the bot shows: the live-check block added to a post, store lists, best price, bag,
// rewards, status, deal lists. Pure functions (tested), no Discord or A&F calls here.

import { anfAppLinkShort, anfStoreName, productImage } from "../notifier";
import { applyCoupon, couponLabel } from "../anf/coupons";
import { bestPrice, fmt, percentOff, type DealListing } from "../anf/deals";
import { lowestPrice } from "../anf/monitor";
import type { AnfCoupon, AnfBagDetails } from "../anf/account";
import type { AnfCollection, AnfSku } from "../anf/types";
import type { AnfStoreStock } from "../anf/stores";

export const COLOR = { info: 0x5865f2, ok: 0x2ecc71, warn: 0xf39c12, bad: 0xe74c3c, gray: 0x95a5a6, deal: 0xf1c40f } as const;
export const BAG_URL = "https://www.abercrombie.com/shop/us/bag";

export const ts = (ms: number, style: "R" | "t" | "f" = "R") => `<t:${Math.floor(ms / 1000)}:${style}>`;
const sz = (s: AnfSku) => (s.length ? `${s.size} ${s.length}` : s.size);
const units = (s: AnfSku) => (s.available ? (s.orderNote ?? `${s.inventory} left`) : "sold out");

// "XS, S, M Regular · L Tall"
export function compact(skus: AnfSku[]): string {
  const by = new Map<string, string[]>();
  for (const s of skus) by.set(s.length ?? "", [...(by.get(s.length ?? "") ?? []), s.size]);
  return [...by].map(([len, sizes]) => `${sizes.join(", ")}${len ? ` ${len}` : ""}`).join(" · ");
}

export function money(v: unknown): number | null {
  const m = /\$\s*([\d,]+(?:\.\d+)?)/.exec(String(v ?? ""));
  return m ? Number(m[1].replace(/,/g, "")) : null;
}

export interface LiveView {
  soldOut: boolean; // none of your sizes is buyable
  price: number | null; // lowest price for your sizes now (or any size, if yours are out)
  lines: string[];
}

export function liveView(m: { mine: AnfSku[]; own: AnfSku[]; whose: string }, postedPrice: number | null, at: number): LiveView {
  const avail = m.mine.filter((s) => s.available);
  const price = lowestPrice(avail.length ? avail : m.own);
  const vs =
    price === null || postedPrice === null ? "" :
    price < postedPrice - 0.009 ? ` · ⬇️ down from ${fmt(postedPrice)}` :
    price > postedPrice * 1.03 ? ` · ⬆️ up from ${fmt(postedPrice)}` : " · same price";
  const lines = [`Checked ${ts(at)}${price !== null ? ` · **${fmt(price)}**${vs}` : ""}`];
  const list = m.mine.length > 8 ? [...m.mine.filter((s) => s.available).slice(0, 8)] : m.mine;
  for (const s of list) lines.push(`${s.available ? "🟢" : "⚫"} **${sz(s)}** — ${units(s)}`);
  if (m.mine.length > 8 && !avail.length) lines.push(`⚫ your ${m.mine.length} sizes — all sold out`);
  const others = m.own.filter((s) => s.available && !m.mine.includes(s));
  if (others.length && m.mine.length !== m.own.length) lines.push(`Other sizes in stock: ${compact(others)}`);
  if (!m.own.some((s) => s.available)) lines.push("Every size is sold out online.");
  return { soldOut: !avail.length, price, lines };
}

// Other colors of the same item that have YOUR sizes in stock (same request — no extra cost).
export function otherColorsLine(col: AnfCollection, productId: string, mine: AnfSku[]): string | null {
  const want = new Set(mine.map((s) => `${s.size}|${s.length ?? ""}`));
  if (!want.size) return null;
  const hits: string[] = [];
  for (const cw of col.colorways) {
    if (cw.productId === productId) continue;
    const have = col.skus.filter((s) => s.productId === cw.productId && s.available && want.has(`${s.size}|${s.length ?? ""}`));
    if (!have.length) continue;
    const price = lowestPrice(have);
    hits.push(`${cw.color ? cw.color.replace(/\b([a-z])/g, (m) => m.toUpperCase()) : cw.productId}${price !== null ? ` ${fmt(price)}` : ""} (${have.map(sz).join(", ")})`);
  }
  return hits.length ? `🎨 Your size in other colors: ${hits.slice(0, 6).join(" · ")}${hits.length > 6 ? ` · +${hits.length - 6} more` : ""}` : null;
}

export function upsertField(embed: any, name: string, value: string, before = "Links"): any {
  const fields = [...(embed?.fields ?? [])].filter((f: any) => f.name !== name);
  const at = fields.findIndex((f: any) => f.name === before);
  const field = { name, value: value.slice(0, 1024), inline: false };
  if (at >= 0) fields.splice(at, 0, field);
  else fields.push(field);
  return { ...embed, fields: fields.slice(0, 25) };
}

// The price a post was made at: a deal's "Price" field, else the first $ amount in the text.
export function postedPriceOf(embed: any): number | null {
  const f = (embed?.fields ?? []).find((x: any) => x.name === "Price" || x.name === "Online it was");
  return money(f?.value) ?? money(embed?.description);
}

export interface StoreRow {
  store: AnfStoreStock;
  per: Array<{ sku: AnfSku; qty: number }>;
}

export function storeRows(stores: AnfStoreStock[], skus: AnfSku[], only: string[]): StoreRow[] {
  const picked = only.length ? stores.filter((s) => only.includes(s.storeNumber)) : stores;
  return [...picked]
    .sort((a, b) => a.distanceMiles - b.distanceMiles)
    .map((store) => ({ store, per: skus.map((sku) => ({ sku, qty: store.stock.find((x) => x.shortSku === sku.shortSku)?.quantity ?? 0 })).filter((x) => x.qty > 0) }));
}

export function storeLines(rows: StoreRow[], at: number, total: number): string[] {
  const has = rows.filter((r) => r.per.length);
  const lines = [`Checked ${ts(at)} · ${has.length ? `${has.length} of ${total} store${total === 1 ? "" : "s"} have it` : `none of ${total} store${total === 1 ? "" : "s"}`}`];
  for (const r of has.slice(0, 8)) {
    lines.push(`**${anfStoreName(r.store)}** · ${Math.round(r.store.distanceMiles)} mi${r.store.phone ? ` · ${r.store.phone}` : ""}`);
    lines.push(`  ${r.per.map((x) => `${sz(x.sku)} ×${x.qty}`).join(" · ")}`);
  }
  if (has.length) lines.push("Store prices can differ — call to check and ask them to hold it.");
  return lines;
}

// ── Best price ───────────────────────────────────────────────────────────────

export interface PriceStep {
  label: string;
  price: number;
}

// Every way to pay less, cheapest last. Coupons are shown "if not excluded": A&F excludes
// some items, and only the bag shows the final word.
export function bestPriceView(
  name: string,
  skus: AnfSku[],
  listing: DealListing | null,
  coupons: AnfCoupon[],
  bagPctFromPost = 0
): { lines: string[]; lowest: number | null; how: string } {
  const lines: string[] = [];
  const list = Math.max(0, ...skus.map((s) => money(s.originalPrice ?? s.price) ?? 0)) || listing?.original || null;
  const sale = Math.min(...skus.map((s) => money(s.price) ?? Infinity));
  const member = Math.min(...skus.map((s) => money(s.memberPrice) ?? Infinity));
  let base = Number.isFinite(sale) ? sale : (listing?.sale ?? listing?.original ?? null);
  if (base === null) return { lines: ["No price available right now."], lowest: null, how: "" };
  let how = "sale price";
  if (list && list > base) lines.push(`List **${fmt(list)}** → now **${fmt(base)}** (${percentOff(base, list)}% off)`);
  else lines.push(`Price **${fmt(base)}**`);
  const bag = listing?.bagPct || bagPctFromPost;
  if (bag) {
    const after = Math.round(base * (1 - bag / 100) * 100) / 100;
    lines.push(`In-bag promo: extra ${bag}% off → **${fmt(after)}** (automatic)`);
    base = after;
    how = `sale + extra ${bag}% in bag`;
  } else if (listing) {
    const bp = bestPrice(listing);
    if (bp && bp.price < base) {
      base = bp.price;
      how = bp.how;
    }
  }
  if (Number.isFinite(member) && member < base) {
    lines.push(`App/member price: **${fmt(member)}**${skus.find((s) => s.memberLabel)?.memberLabel ? ` (${skus.find((s) => s.memberLabel)!.memberLabel})` : ""}`);
    base = member;
    how = "app/member price";
  }
  let lowest = base;
  let couponHow = "";
  const couponLines: string[] = [];
  for (const c of coupons) {
    const r = applyCoupon(base, c);
    if (!r) continue;
    if ("after" in r && r.after < base) {
      couponLines.push(`🎟️ "${couponLabel(c)}" → **${fmt(r.after)}**`);
      if (r.after < lowest) {
        lowest = r.after;
        couponHow = ` + "${couponLabel(c)}"`;
      }
    } else if ("short" in r) couponLines.push(`🎟️ "${couponLabel(c)}" — add ${fmt(r.short)} more to the bag to use it`);
  }
  if (couponLines.length) lines.push("", "**Your rewards**", ...couponLines);
  else lines.push("", "No rewards on your account apply right now.");
  lines.push("", `**Lowest you can pay: ${fmt(lowest)}**${list ? ` (${percentOff(lowest, list)}% off list)` : ""}`);
  lines.push(`-# ${how}${couponHow}${couponHow ? " — if the item isn't excluded from the coupon" : ""}. The bag at checkout has the final word.`);
  return { lines, lowest, how: `${how}${couponHow}` };
}

// ── Bag + rewards ────────────────────────────────────────────────────────────

export function bagEmbed(bag: AnfBagDetails, coupons: AnfCoupon[]): any {
  const lines = bag.lines.slice(0, 15).map((l) => {
    const price = l.price !== null ? fmt(l.price) : "?";
    const off = l.originalPrice && l.price !== null && l.price < l.originalPrice ? ` ~~${fmt(l.originalPrice)}~~` : "";
    return `${l.soldOut ? "⚫" : "🟢"} **${l.name}** — ${[l.size, l.color].filter(Boolean).join(" · ")} · ${price}${off}${l.quantity > 1 ? ` ×${l.quantity}` : ""}${l.soldOut ? " · **sold out**" : ""}`;
  });
  if (bag.lines.length > 15) lines.push(`…and ${bag.lines.length - 15} more`);
  const tips: string[] = [];
  if (bag.subtotal !== null) {
    for (const c of coupons) {
      const r = applyCoupon(bag.subtotal, c);
      if (!r) continue;
      tips.push("after" in r ? `🎟️ "${couponLabel(c)}" → **${fmt(r.after)}**` : `🎟️ "${couponLabel(c)}" — add ${fmt(r.short)} more`);
    }
  }
  return {
    title: `👜 Your A&F bag — ${bag.lines.length} item${bag.lines.length === 1 ? "" : "s"}`,
    url: BAG_URL,
    color: COLOR.info,
    description: lines.join("\n") || "Your bag is empty.",
    fields: [
      ...(bag.subtotal !== null ? [{ name: "Subtotal", value: `**${fmt(bag.subtotal)}**`, inline: true }] : []),
      ...(tips.length ? [{ name: "Rewards", value: tips.join("\n").slice(0, 1024), inline: false }] : []),
    ],
    footer: { text: "Read-only — nothing in your bag was changed" },
  };
}

export function rewardsEmbed(coupons: AnfCoupon[], now = Date.now()): any {
  const live = coupons.filter((c) => c.expiresAt === null || c.expiresAt > now);
  return {
    title: `🎟️ Your rewards — ${live.length}`,
    url: BAG_URL,
    color: 0x9b59b6,
    description:
      live
        .map((c) => {
          const what = c.offer.percentOff !== undefined ? `${c.offer.percentOff}% off` : c.offer.amountOff !== undefined ? `$${c.offer.amountOff} off` : c.badge || "offer";
          const min = c.offer.minSpend !== undefined ? ` on $${c.offer.minSpend}+` : "";
          const exp = c.expiresAt ? ` · ends ${ts(c.expiresAt, "R")}` : c.expiresText ? ` · ${c.expiresText}` : "";
          return `**${couponLabel(c)}** — ${what}${min}${exp}`;
        })
        .join("\n") || "No rewards on your account right now.",
    footer: { text: "From your A&F account (read-only)" },
  };
}

// ── Lists ────────────────────────────────────────────────────────────────────

export interface DealRow {
  name: string;
  price: number;
  original: number | null;
  sizes: string;
  url: string;
}

export function dealListLines(rows: DealRow[]): string[] {
  return rows.map((r, i) => `**${i + 1}.** [${r.name}](${r.url}) — **${fmt(r.price)}**${r.original ? ` ~~${fmt(r.original)}~~ · ${percentOff(r.price, r.original)}% off` : ""}${r.sizes ? ` · ${r.sizes}` : ""}`);
}

export function productEmbed(col: AnfCollection, productId: string, extra: { title?: string; lines: string[]; color?: number }): any {
  const cw = col.colorways.find((c) => c.productId === productId);
  return {
    author: { name: "www.abercrombie.com" },
    title: (extra.title ?? cw?.name ?? "Item").slice(0, 256),
    url: cw ? anfAppLinkShort({ collectionId: col.collectionId, kicId: cw.kicId, pdpUrl: cw.pdpUrl }) : undefined,
    description: [cw?.color ? cw.color.replace(/\b([a-z])/g, (m) => m.toUpperCase()) : "", ...extra.lines].filter(Boolean).join("\n").slice(0, 4096),
    color: extra.color ?? COLOR.info,
    ...productImage(cw?.imageUrl),
    footer: { text: `Abercrombie & Fitch${cw?.kicId ? ` · #${cw.kicId.replace(/^KIC_/, "")}` : ""}` },
  };
}
