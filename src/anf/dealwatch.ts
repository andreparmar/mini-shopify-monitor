// "Back in your size" for deals (owner's ask 2026-12-14): a deal you were pinged on that
// sold out in your size, or a deal that never had your size, is rechecked against the live
// stock API for a while. Clearance returns trickle back in one unit at a time, and the
// listing scan alone never re-posts something it already told you about at that price.
//
// Pure decisions only; deals.ts does the requests and the sending.

export interface BackInfo {
  name: string;
  collectionId: string;
  pdpUrl: string;
  kicId: string;
  original: number | null;
  bagPct: number;
  how: string;
}

export interface BackWatch {
  price: number; // the deal price it's watched at (a higher live price ends the watch)
  until: number; // stop watching after this
  posted: boolean; // you were sent this deal
  had: boolean | null; // your size in stock at the last check (null = not checked yet)
  checked: number; // last check (0 = check as soon as there's room)
  lastAlert?: number; // last BACK IN SIZE post
  storeChecked?: number; // last in-store look after it sold out online
  info: BackInfo;
}

export const POSTED_WATCH_MS = 7 * 24 * 60 * 60_000; // a deal you were sent: watched a week
export const MISSED_WATCH_MS = 3 * 24 * 60 * 60_000; // a deal that never had your size: 3 days
export const REALERT_GAP_MS = 12 * 60 * 60_000; // at most one BACK IN SIZE per item per 12 h (stock counts flap)

// How often each kind of watched deal is looked at. A sold-out deal you were sent is the
// one you want back, so it's checked most; an in-stock one only to notice when it sells out.
export const INTERVAL_MS = {
  postedSoldOut: 10 * 60_000,
  inStock: 30 * 60_000,
  neverHad: 60 * 60_000,
};

export function backInterval(w: BackWatch): number {
  if (w.had === null) return 0;
  if (w.had) return INTERVAL_MS.inStock;
  return w.posted ? INTERVAL_MS.postedSoldOut : INTERVAL_MS.neverHad;
}

// The watches due now, most overdue first (never-checked first, then sent deals), at most `max`.
export function pickDue<T extends { back: BackWatch }>(list: T[], now: number, max: number): T[] {
  const score = (w: BackWatch) => {
    const iv = backInterval(w);
    return iv === 0 || w.checked === 0 ? Infinity : (now - w.checked) / iv;
  };
  return list
    .map((x) => ({ x, s: score(x.back) }))
    .filter(({ s }) => s >= 1)
    .sort((a, b) => b.s - a.s || Number(b.x.back.posted) - Number(a.x.back.posted) || a.x.back.checked - b.x.back.checked)
    .slice(0, max)
    .map(({ x }) => x);
}

export type BackEvent = "back" | "soldout" | null;

// What one check means. The first check of a watch only records the state (no flood after
// a deploy); after that: your size returning → "back" (rate-limited), and a sent deal
// selling out → "soldout" (the in-store look).
export function backEvent(w: BackWatch, inStock: boolean, now: number): BackEvent {
  if (w.had === null) return null;
  if (!w.had && inStock) return w.lastAlert !== undefined && now - w.lastAlert < REALERT_GAP_MS ? null : "back";
  if (w.had && !inStock && w.posted) return "soldout";
  return null;
}

// Start (or extend) a watch. A sent deal keeps its posted flag and the longer window.
export function enrollBack(prev: BackWatch | undefined, o: { price: number; posted: boolean; had: boolean | null; info: BackInfo }, now: number): BackWatch {
  const posted = o.posted || !!prev?.posted;
  const until = Math.max(prev?.until ?? 0, now + (posted ? POSTED_WATCH_MS : MISSED_WATCH_MS));
  return {
    price: o.price,
    until,
    posted,
    had: o.had,
    checked: o.had === null ? 0 : now,
    ...(prev?.lastAlert !== undefined ? { lastAlert: prev.lastAlert } : {}),
    ...(prev?.storeChecked !== undefined ? { storeChecked: prev.storeChecked } : {}),
    info: o.info,
  };
}

// A watch ends when its window is over or the item is no longer at the deal price.
export function backExpired(w: BackWatch, listPrice: number | undefined, now: number): boolean {
  return now > w.until || (listPrice !== undefined && listPrice > w.price * 1.03);
}
