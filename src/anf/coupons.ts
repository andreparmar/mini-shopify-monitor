// Coupon math shared by every alert that shows a price: deals, your bag, watched items.
// The account watcher keeps the live coupon list here; the others read it.

import type { AnfCoupon } from "./account";
import { loadState } from "../state";

let active: AnfCoupon[] = [];
let loaded = false;
export const COUPON_STATE_NAME = "anf-account-watch";

export function setActiveCoupons(list: AnfCoupon[]): void {
  active = list;
  loaded = true;
}

// Coupons still valid now. Before the first live read after a restart, falls back to the
// list saved on the volume (so deal alerts carry coupon math straight away).
export function activeCoupons(now = Date.now()): AnfCoupon[] {
  if (!loaded) {
    loaded = true;
    try {
      const saved = loadState<{ couponList?: AnfCoupon[] }>(COUPON_STATE_NAME).couponList;
      if (Array.isArray(saved)) active = saved;
    } catch {
      active = [];
    }
  }
  return active.filter((c) => c.expiresAt === null || c.expiresAt > now);
}

const money = (n: number) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;
const round2 = (n: number) => Math.round(n * 100) / 100;

export function couponLabel(c: AnfCoupon): string {
  return c.description || c.title || c.badge || "coupon";
}

// What a coupon does to a basket worth `total`: the new total, or how much more is needed.
export function applyCoupon(total: number, c: AnfCoupon): { after: number } | { short: number } | null {
  const o = c.offer;
  if (o.minSpend !== undefined && total < o.minSpend) return { short: round2(o.minSpend - total) };
  if (o.percentOff !== undefined) return { after: round2(total * (1 - o.percentOff / 100)) };
  if (o.amountOff !== undefined) return { after: round2(Math.max(0, total - o.amountOff)) };
  return null;
}

// One line for an alert, e.g.
//   "🎟️ $79 with your $20 off $99+ coupon (if the item isn't excluded)"
//   "🎟️ Add $61.82 more to use your $20 off $99+ coupon"
// Picks the coupon that saves the most now; otherwise the one closest to unlocking.
export function couponAdvice(total: number, coupons: AnfCoupon[] = activeCoupons()): string | null {
  let best: { c: AnfCoupon; after: number } | null = null;
  let nearest: { c: AnfCoupon; short: number } | null = null;
  for (const c of coupons) {
    const r = applyCoupon(total, c);
    if (!r) continue;
    if ("after" in r && r.after < total && (!best || r.after < best.after)) best = { c, after: r.after };
    if ("short" in r && (!nearest || r.short < nearest.short)) nearest = { c, short: r.short };
  }
  if (best) return `🎟️ ${money(best.after)} with your "${couponLabel(best.c)}" coupon (unless the item is excluded)`;
  if (nearest) return `🎟️ Add ${money(nearest.short)} more to use your "${couponLabel(nearest.c)}" coupon`;
  return null;
}
