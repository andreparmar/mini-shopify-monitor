// What each button carries (Discord's custom_id, max 100 chars): the action, the product
// (collection id + colorway id) and whose sizes it's about —
//   w        a restock watch (its sizes come from the watch)
//   h<key>   a deal hunt (its sizes; key = short hash of the hunt name)
//   a        any size
// e.g. "rc|718691|64219319|w". Nothing secret, and it still works after restarts/deploys.

import crypto from "crypto";

export type Ctx = "w" | "a" | `h${string}`;

export interface ItemRef {
  collectionId: string;
  productId: string;
  ctx: Ctx;
}

export interface Parsed extends ItemRef {
  act: string;
  extra: string;
}

export function huntKey(name: string): string {
  return crypto.createHash("sha1").update(name).digest("hex").slice(0, 6);
}

export function encodeId(act: string, ref: Partial<ItemRef> = {}, extra = ""): string {
  const id = [act, ref.collectionId ?? "", ref.productId ?? "", ref.ctx ?? "a", extra].join("|");
  if (id.length > 100) throw new Error(`custom_id too long (${id.length}): ${id}`);
  return id;
}

export function decodeId(id: string): Parsed | null {
  const [act, collectionId = "", productId = "", ctx = "a", ...rest] = String(id).split("|");
  if (!act || !/^(w|a|h[0-9a-f]{6})$/.test(ctx)) return null;
  return { act, collectionId, productId, ctx: ctx as Ctx, extra: rest.join("|") };
}

// ── Buttons ──────────────────────────────────────────────────────────────────

type Style = 1 | 2 | 3 | 4; // primary, secondary, success, danger
export interface Button {
  type: 2;
  style: Style | 5;
  label: string;
  emoji?: { name: string };
  custom_id?: string;
  url?: string;
  disabled?: boolean;
}

export const button = (label: string, emoji: string, custom_id: string, style: Style = 2, disabled = false): Button => ({
  type: 2, style, label: label.slice(0, 80), emoji: { name: emoji }, custom_id, ...(disabled ? { disabled } : {}),
});
export const linkButton = (label: string, url: string, emoji?: string): Button => ({ type: 2, style: 5, label: label.slice(0, 80), url, ...(emoji ? { emoji: { name: emoji } } : {}) });
export const row = (...components: Button[]) => ({ type: 1 as const, components: components.slice(0, 5) });
export type Row = ReturnType<typeof row>;

export type AlertButtons = "restock" | "instore" | "deal" | "priceerror" | "pricewatch" | "dealstore" | "promo" | "account" | "report";

export function alertButtons(kind: AlertButtons, ref?: ItemRef): Row[] {
  const r = ref ?? { collectionId: "", productId: "", ctx: "a" as Ctx };
  const id = (act: string, extra = "") => encodeId(act, r, extra);
  switch (kind) {
    case "restock":
      return [row(button("Recheck", "🔄", id("rc"), 1), button("Add to bag", "🛒", id("ab"), 3), button("Stores", "🏬", id("st")), button("Target", "🎯", id("tg")), button("Mute", "🔕", id("mu")))];
    case "instore":
      return [row(button("Recheck stores", "🔄", id("st"), 1), button("Got it", "✅", id("ok"), 3), button("Not there", "❌", id("no")), button("Add to bag", "🛒", id("ab")), button("Mute", "🔕", id("mu")))];
    case "deal":
    case "priceerror":
      return [
        row(button(kind === "priceerror" ? "Verify" : "Still live?", "🔄", id("rc"), 1), button("Add to bag", "🛒", id("ab"), 3), button("Stores", "🏬", id("st")), button("Best price", "🏷️", id("bp"))),
        row(button("Watch", "👀", id("wa")), button("Not for me", "🙈", id("nf"))),
      ];
    case "pricewatch":
      return [row(button("Recheck", "🔄", id("rc"), 1), button("Add to bag", "🛒", id("ab"), 3), button("Stores", "🏬", id("st")), button("Best price", "🏷️", id("bp")), button("Target", "🎯", id("tg")))];
    case "dealstore":
      return [row(button("Recheck stores", "🔄", id("st"), 1), button("Got it", "✅", id("ok"), 3), button("Not there", "❌", id("no")), button("Watch", "👀", id("wa")))];
    case "promo":
      return [row(button("Best deals in my sizes", "📋", encodeId("pb", { ctx: r.ctx })))];
    case "account":
      return [row(button("My bag", "👜", encodeId("mb"), 1), button("Rewards", "🎟️", encodeId("rw")))];
    case "report":
      return [row(button("Live status", "📊", encodeId("ss"), 1))];
  }
}
