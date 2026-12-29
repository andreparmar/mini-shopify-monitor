// Account watcher (Discord only): your coupons and your bag, read-only, on the session the
// server already holds for auto-cart.
//
//   Coupons — every ~hour: a NEW coupon/reward the moment it lands on your account (and every
//             current one once, when this is first turned on), plus a heads-up 3 days and
//             1 day before one expires.
//   Bag     — every 15–25 min: a markdown on anything in your bag, an item selling out or
//             coming back, and when your bag total unlocks a coupon's minimum spend.

import type { AnfAccount, AnfBagDetails, AnfBagLine, AnfCoupon } from "./account";
import { COUPON_STATE_NAME, couponAdvice, couponLabel, setActiveCoupons } from "./coupons";
import { Health, Pacer, jitter, sleep } from "./monitor";
import { record as journal } from "./journal";
import { loadState, saveState } from "../state";
import { sendAnfAccountAlert } from "../notifier";
import { sharedAccount } from "./hub";
import type { AnfConfig } from "./types";

const COUPON_EVERY_MS = 55 * 60_000; // coupons change rarely: about hourly
const WARN_BEFORE: Array<{ key: string; ms: number; text: string }> = [
  { key: "3d", ms: 3 * 24 * 3600_000, text: "in 3 days" },
  { key: "1d", ms: 24 * 3600_000, text: "within 24 hours" },
];
const DEFAULT_RANGE_MIN: [number, number] = [15, 25];

interface CouponMemory {
  seen: number;
  warned: string[];
  gone?: number;
}
interface BagMemory {
  price: number | null;
  soldOut: boolean;
  name: string;
}
export interface AccountWatchState {
  coupons: Record<string, CouponMemory>;
  couponList: AnfCoupon[]; // last live list (coupon math reads it after a restart)
  couponsInitialized: boolean;
  bag: Record<string, BagMemory>; // shortSku → last seen
  bagInitialized: boolean;
  unlocked: Record<string, boolean>; // coupon key → bag total met its minimum at the last check
  stableKeys?: boolean; // memory is keyed by couponKey (not A&F's rotating id)
}

// A&F's coupon `id` is an encrypted token that changes every so often for the SAME coupon
// (seen 2026-12-13: one "$20 off $99+" got a new id every ~15–60 min → repeated NEW COUPON
// alerts). What it is + when it ends is what makes a coupon the same coupon.
export function couponKey(c: Pick<AnfCoupon, "kind" | "description" | "badge" | "expiresText">): string {
  return [c.kind, c.description, c.badge, c.expiresText].map((x) => String(x ?? "").trim().toLowerCase()).join("|");
}

export type AccountEvent =
  | { type: "NEW COUPON" | "YOUR COUPON"; coupon: AnfCoupon }
  | { type: "COUPON EXPIRING"; coupon: AnfCoupon; when: string }
  | { type: "BAG PRICE DROP"; line: AnfBagLine; was: number }
  | { type: "BAG SOLD OUT" | "BAG BACK IN STOCK"; line: AnfBagLine }
  | { type: "COUPON UNLOCKED"; coupon: AnfCoupon; subtotal: number };

// Pure: what changed in your coupons since the last look.
export function couponEvents(list: AnfCoupon[], st: AccountWatchState, now = Date.now()): AccountEvent[] {
  const out: AccountEvent[] = [];
  for (const c of list) {
    const mem = st.coupons[couponKey(c)];
    if (!mem) out.push({ type: st.couponsInitialized ? "NEW COUPON" : "YOUR COUPON", coupon: c });
    if (c.expiresAt !== null && c.expiresAt > now) {
      // Only the most urgent un-sent warning (no 3-day notice after the 1-day one).
      const due = WARN_BEFORE.filter((w) => c.expiresAt! - now <= w.ms && !(mem?.warned ?? []).includes(w.key));
      const last = due[due.length - 1];
      if (last && mem) out.push({ type: "COUPON EXPIRING", coupon: c, when: last.text });
    }
  }
  return out;
}

// Pure: what changed in your bag since the last look.
export function bagEvents(bag: AnfBagDetails, st: AccountWatchState, coupons: AnfCoupon[]): AccountEvent[] {
  const out: AccountEvent[] = [];
  if (st.bagInitialized) {
    for (const l of bag.lines) {
      const mem = st.bag[l.shortSku];
      if (!mem) continue; // newly added: nothing to compare yet
      if (l.price !== null && mem.price !== null && l.price < mem.price - 0.009) out.push({ type: "BAG PRICE DROP", line: l, was: mem.price });
      if (l.soldOut && !mem.soldOut) out.push({ type: "BAG SOLD OUT", line: l });
      if (!l.soldOut && mem.soldOut) out.push({ type: "BAG BACK IN STOCK", line: l });
    }
  }
  if (bag.subtotal !== null) {
    for (const c of coupons) {
      if (c.offer.minSpend === undefined) continue;
      const now = bag.subtotal >= c.offer.minSpend;
      if (now && st.unlocked[couponKey(c)] === false) out.push({ type: "COUPON UNLOCKED", coupon: c, subtotal: bag.subtotal });
    }
  }
  return out;
}

export function rememberCoupons(st: AccountWatchState, list: AnfCoupon[], now = Date.now()): void {
  const ids = new Set(list.map(couponKey));
  for (const c of list) st.coupons[couponKey(c)] ??= { seen: now, warned: [] };
  for (const [id, m] of Object.entries(st.coupons)) {
    if (!ids.has(id) && !m.gone) m.gone = now;
    if (m.gone && now - m.gone > 90 * 24 * 3600_000) delete st.coupons[id];
  }
  st.couponList = list;
  st.couponsInitialized = true;
}

export function rememberBag(st: AccountWatchState, bag: AnfBagDetails, coupons: AnfCoupon[]): void {
  st.bag = Object.fromEntries(bag.lines.map((l) => [l.shortSku, { price: l.price, soldOut: l.soldOut, name: l.name }]));
  st.bagInitialized = true;
  if (bag.subtotal !== null) {
    for (const c of coupons) if (c.offer.minSpend !== undefined) st.unlocked[couponKey(c)] = bag.subtotal >= c.offer.minSpend;
  }
}

// Reads its settings every round (turning it on/off or changing its channel applies live),
// and idles while it's off. The account is the one shared with auto-cart and the bot.
export async function runAccountWatch(settings: () => AnfConfig): Promise<void> {
  const discordNow = () => {
    const c = settings();
    return { labels: c.accountAlerts?.discord ?? [], username: c.discordUsername, avatarUrl: c.discordAvatarUrl };
  };
  const st = loadState<AccountWatchState>(COUPON_STATE_NAME);
  st.coupons ??= {};
  st.couponList ??= [];
  st.bag ??= {};
  st.unlocked ??= {};
  if (st.couponList.length) setActiveCoupons(st.couponList);
  const rangeNow = () => settings().accountAlerts?.intervalRangeMinutes ?? DEFAULT_RANGE_MIN;
  let range = rangeNow();
  let pacer = new Pacer(range[0] * 60, range[1] * 60);
  const health = new Health("account watch");
  let lastCoupons = 0;
  if (discordNow().labels.length) console.log(`[anf][account-watch] Starting — coupons ~hourly, bag every ${range[0]}–${range[1]} min → Discord ${discordNow().labels.join(", ")}`);

  const send = async (ev: AccountEvent): Promise<boolean> => {
    try {
      await sendAnfAccountAlert(ev, discordNow());
      journal({ t: Date.now(), k: "alert", kind: ev.type, name: "coupon" in ev ? couponLabel(ev.coupon) : ev.line.name, sizes: [] });
      return true;
    } catch (err) {
      console.error(`[anf][ERROR] account alert (${ev.type}) failed — retrying next check:`, (err as Error).message);
      return false;
    } finally {
      await sleep(2100); // Discord pacing
    }
  };

  const tick = async (account: AnfAccount) => {
    if (!(await account.isSignedIn().catch(() => false))) {
      console.warn("[anf][account-watch] the saved session is signed out — skipping (the auto-cart check reports this)");
      return;
    }
    const now = Date.now();
    let coupons = st.couponList;
    if (now - lastCoupons >= COUPON_EVERY_MS) {
      coupons = await account.coupons();
      lastCoupons = now;
      setActiveCoupons(coupons);
      if (!st.stableKeys && st.couponsInitialized) {
        // One-time move off A&F's rotating ids: today's coupons were already announced.
        st.coupons = Object.fromEntries(coupons.map((c) => [couponKey(c), { seen: now, warned: [] }]));
        st.unlocked = {};
      }
      st.stableKeys = true;
      for (const ev of couponEvents(coupons, st, now)) {
        const ok = await send(ev);
        if (!ok) continue;
        if (ev.type === "COUPON EXPIRING") {
          const m = st.coupons[couponKey(ev.coupon)];
          // Mark this warning and any earlier one as sent.
          for (const w of WARN_BEFORE) if (ev.coupon.expiresAt! - now <= w.ms && !m.warned.includes(w.key)) m.warned.push(w.key);
        } else if ("coupon" in ev) {
          st.coupons[couponKey(ev.coupon)] = { seen: now, warned: [] };
        }
      }
      // Coupons whose announcement failed stay unknown, so they're retried next time.
      const announced = coupons.filter((c) => st.coupons[couponKey(c)]);
      rememberCoupons(st, announced, now);
      st.couponList = coupons;
      console.log(`[anf][account-watch] coupons: ${coupons.length ? coupons.map(couponLabel).join(" · ") : "none"}`);
    }

    await sleep(jitter(4000));
    const bag = await account.bagDetails();
    const live = coupons.filter((c) => c.expiresAt === null || c.expiresAt > now);
    for (const ev of bagEvents(bag, st, live)) await send(ev);
    rememberBag(st, bag, live);
    saveState(COUPON_STATE_NAME, st);
    console.log(
      `[anf][account-watch] bag: ${bag.lines.length} item(s), subtotal ${bag.subtotal !== null ? `$${bag.subtotal.toFixed(2)}` : "?"}${bag.subtotal !== null ? ` · ${couponAdvice(bag.subtotal, live) ?? "no coupon applies"}` : ""}`
    );
  };

  await sleep(jitter(120_000)); // after the restock monitor's own startup checks
  let warned = false;
  for (;;) {
    if (!discordNow().labels.length) {
      await sleep(60_000); // off in the settings: look again in a minute
      continue;
    }
    const r = rangeNow();
    if (r[0] !== range[0] || r[1] !== range[1]) {
      range = r;
      pacer = new Pacer(range[0] * 60, range[1] * 60);
    }
    const { account, whyNot } = sharedAccount();
    if (!account) {
      if (!warned) console.error(`[anf][account-watch] OFF — ${whyNot} (cli.py → A&F account → Sign in on this Mac → send to Fly)`);
      warned = true;
      await sleep(5 * 60_000);
      continue;
    }
    warned = false;
    if (!health.paused("account")) {
      try {
        await tick(account);
        await health.ok("account");
      } catch (err) {
        await health.failed("account", err, { reset() {} } as any, "account watch (coupons + bag)");
      }
    }
    await sleep(pacer.nextMs());
  }
}
