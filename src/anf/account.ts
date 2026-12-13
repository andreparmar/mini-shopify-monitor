// Your A&F account, signed in on the server, so a restock can be added straight to YOUR bag.
//
// A&F's bag is server-side and belongs to the account (WebSphere Commerce "pending order"),
// not to a browser. Whatever this session adds shows up in the bag on your phone or laptop
// the moment you open the site signed in as the same account.
//
// Every call below is captured from a real signed-in session (WRAITH, 2026-11-28):
//   sign in      POST /api/bff/customer  LOGIN_MUTATION (email, password, keepMeSignedIn, doMergeBag)
//   still in?    POST /api/bff/customer  ROUTE_LOADER_USER_STATE_QUERY → userState.isLoggedIn
//   bag          POST /api/bff/checkout  FetchMiniBag → bagItems.items[].item.productContent
//   add          POST /api/bff/product   addToBagRequest(shortSku, quantity)
// Sign-in carries no captcha (reCAPTCHA only loads on the checkout page) and every auth
// cookie (WC_AUTHENTICATION_*, ANF_AUTH, …) is set by the server, not by page JavaScript.
//
// This session is separate from the stock-polling one: it stays quiet (sign in, an
// occasional "still signed in?" check, adds on restock), so polling volume never touches
// your account, and a polling block/reset never signs you out.

import { AnfClient, type ExportedCookie } from "./http";
import type { AnfCartOutcome } from "./types";

const ORIGIN = "https://www.abercrombie.com";
const HOME_URL = `${ORIGIN}/shop/us`;
const STD_PARAMS = "storeId=10051&catalogId=10901&langId=-1&brand=anf&store=a-us&country=US";
const CUSTOMER_BFF = `/api/bff/customer?brand=anf&catalogId=10901&country=US&langId=-1&store=a-us&storeId=10051`;
const CHECKOUT_BFF = `/api/bff/checkout?brand=anf&catalogId=10901&country=US&langId=-1&page=mini&store=a-us&storeId=10051`;
const CHECKOUT_HEADERS = { "graphql-client-name": "checkout-mfe", "graphql-client-version": "8.0.0" };

export const LOGIN_MUTATION = `mutation LOGIN_MUTATION($email: String!, $password: String!, $keepMeSignedIn: Boolean, $isLoyaltyConversionTermsAccepted: Boolean, $doMergeBag: Boolean, $fastEnrollCampaignId: String) {
  login(
    email: $email
    password: $password
    keepMeSignedIn: $keepMeSignedIn
    isLoyaltyConversionTermsAccepted: $isLoyaltyConversionTermsAccepted
    doMergeBag: $doMergeBag
    fastEnrollCampaignId: $fastEnrollCampaignId
  ) {
    success
    userId
    isPasswordUpdateRequired
    mfaRequiredForAssociates
    errors {
      ...error
      __typename
    }
    __typename
  }
}

fragment error on Error {
  message {
    key
    value
    __typename
  }
  status
  __typename
}
`;

export const USER_STATE_QUERY = `query ROUTE_LOADER_USER_STATE_QUERY {
  userState {
    isLoggedIn
    __typename
  }
}
`;

// The site's FetchMiniBag, trimmed to what we read (the BFF runs any valid query text).
export const BAG_QUERY = `query FetchMiniBag {
  bagItems {
    items {
      item {
        headers {
          badgeStatusMessage { key value }
          headerMessage
        }
        productContent {
          name
          size
          color
          shortSku
          orderItemId
          quantity
          productId
          collectionId
          kicId
          isFinalSale
          productPrice { description originalPrice discountPrice priceFlag originalUSD discountUSD }
          promotions { shortDesc amount }
          __typename
        }
        __typename
      }
      __typename
    }
    __typename
  }
  orderTotals { subTotalFmt }
  freeShippingProgressInfo { isVisible amountToFreeShipping }
  promoInfo { promotionCode shortDesc amount isRewardPromo }
}
`;

// Your account's coupons and rewards — the query behind A&F's "My Rewards" page (captured
// 2026-11-28; returned a live "$20 off $99+" offer on 2026-12-13). Rewards = loyalty cash /
// birthday; Promotions = offers on your account ("Just for you").
export const COUPONS_QUERY = `query MY_REWARDS_DATA_QUERY {
  coupons {
    ... on Reward { id title { key value } description { key value } badge expiration { key value } exclusionLink __typename }
    ... on Promotion { id title { key value } description { key value } badge expiration { key value } exclusionLink __typename }
    __typename
  }
}
`;

export const ADD_TO_BAG_MUTATION = `mutation addToBagRequest($shortSku: String!, $quantity: Int!) {
  addToBagRequest(shortSku: $shortSku, quantity: $quantity) {
    success
    responseData {
      cartUnitsAdded
      orderSubtotal
      __typename
    }
    errors {
      message {
        key
        value
        __typename
      }
      status
      __typename
    }
    __typename
  }
}
`;

// ── Errors ───────────────────────────────────────────────────────────────────

// A&F said no to the credentials themselves (wrong password, locked, reset required).
// Retrying would only risk locking the account, so the caller stops until fixed.
export class AnfLoginRejectedError extends Error {}

export class AnfCartError extends Error {}

// ── Pure response parsers (unit-tested against recorded replies) ─────────────

// The site batches customer calls, so replies are usually [ {data…} ]; accept both.
function first(json: any): any {
  return Array.isArray(json) ? json[0] : json;
}

function errorText(errors: any): string | null {
  if (!Array.isArray(errors) || errors.length === 0) return null;
  const e = errors[0];
  return String(e?.message?.value ?? e?.message?.key ?? e?.message ?? "unknown error");
}

export function parseLoginResponse(json: any): { userId: string } {
  const r = first(json);
  const gqlErr = errorText(r?.errors);
  const login = r?.data?.login;
  if (!login) throw new Error(`sign-in reply had no result${gqlErr ? `: ${gqlErr}` : ""}`);
  if (login.success !== true) {
    throw new AnfLoginRejectedError(`A&F rejected the sign-in: ${errorText(login.errors) ?? gqlErr ?? "no reason given"}`);
  }
  if (login.isPasswordUpdateRequired) {
    throw new AnfLoginRejectedError("A&F requires a password update on this account — sign in on the site once and set a new password");
  }
  return { userId: String(login.userId ?? "") };
}

export function parseUserState(json: any): boolean {
  const r = first(json);
  const v = r?.data?.userState?.isLoggedIn;
  if (typeof v !== "boolean") throw new Error(`sign-in check had no answer${errorText(r?.errors) ? `: ${errorText(r.errors)}` : ""}`);
  return v;
}

export interface AnfBagLine {
  shortSku: string;
  orderItemId: string;
  quantity: number;
  name: string;
  size: string;
  color: string;
  // A&F accepts adding a sold-out SKU (verified 2026-11-29: Home Alone at 0 stock went in)
  // and marks the line "Sold Out" (badge CAT_SOLDOUT / headerMessage "soldOut") — such a
  // line can't be checked out, so it never counts as "in your bag".
  soldOut: boolean;
  productId: string;
  collectionId: string;
  kicId: string;
  price: number | null; // what one unit costs now (sale price if marked down)
  originalPrice: number | null;
  finalSale: boolean;
}

export interface AnfBagDetails {
  lines: AnfBagLine[];
  subtotal: number | null;
  toFreeShipping: number | null; // $ more for free shipping (null = already free / not shown)
  promos: Array<{ code: string; desc: string; amount: number | null }>; // promos A&F applied to the bag
}

const usd = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(String(v).replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) && String(v).match(/\d/) ? n : null;
};

export function parseBagDetails(json: any): AnfBagDetails {
  const r = first(json);
  const d = r?.data ?? {};
  return {
    lines: parseBag(json),
    subtotal: usd(d.orderTotals?.subTotalFmt),
    toFreeShipping: d.freeShippingProgressInfo?.isVisible ? usd(d.freeShippingProgressInfo?.amountToFreeShipping) : null,
    promos: (Array.isArray(d.promoInfo) ? d.promoInfo : []).map((p: any) => ({ code: String(p?.promotionCode ?? ""), desc: String(p?.shortDesc ?? ""), amount: usd(p?.amount) })),
  };
}

export interface AnfCoupon {
  id: string;
  kind: "Reward" | "Promotion";
  title: string; // "Just for you"
  description: string; // "$20 off $99+ Almost Everything*"
  badge: string; // "$20"
  expiresText: string; // "Exp: 01/06/2027 11:59pm EST"
  expiresAt: number | null;
  exclusionUrl: string | null;
  offer: AnfCouponOffer;
}

export interface AnfCouponOffer {
  amountOff?: number; // $ off
  percentOff?: number; // % off
  minSpend?: number; // only on a bag of at least this
}

// "$20 off $99+", "$15 off $75 or more", "25% off", "$10 Reward" → what it takes off.
export function parseCouponOffer(text: string): AnfCouponOffer {
  const t = text.replace(/,/g, "");
  const out: AnfCouponOffer = {};
  const pct = /(\d{1,2})\s*%\s*off/i.exec(t);
  const amt = /\$\s*(\d+(?:\.\d+)?)\s*(?:off|reward|in\s+rewards?)/i.exec(t);
  const min = /(?:off|on)\s+(?:your\s+)?(?:purchase\s+of\s+|orders?\s+of\s+)?\$\s*(\d+(?:\.\d+)?)\s*(?:\+|or\s+more|and\s+up)/i.exec(t);
  if (pct) out.percentOff = Number(pct[1]);
  else if (amt) out.amountOff = Number(amt[1]);
  if (min) out.minSpend = Number(min[1]);
  return out;
}

// "Exp: 01/06/2027 11:59pm EST" → epoch ms (A&F's times are US Eastern).
export function parseCouponExpiry(text: string): number | null {
  const m = /(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})\s*(am|pm))?/i.exec(text);
  if (!m) return null;
  let h = m[4] ? Number(m[4]) % 12 : 23;
  if (m[6]?.toLowerCase() === "pm") h += 12;
  const min = m[5] ? Number(m[5]) : 59;
  const utc = Date.UTC(Number(m[3]), Number(m[1]) - 1, Number(m[2]), h, min);
  // Eastern is UTC-5 (EST) or UTC-4 (EDT, mid-March to early November).
  const month = Number(m[1]);
  const offsetH = month > 3 && month < 11 ? 4 : 5;
  return utc + offsetH * 3600_000;
}

export function parseCoupons(json: any): AnfCoupon[] {
  const r = first(json);
  const list = r?.data?.coupons;
  if (!Array.isArray(list)) throw new Error(`coupons reply had no list${errorText(r?.errors) ? `: ${errorText(r.errors)}` : ""}`);
  return list
    .filter((c: any) => c?.id)
    .map((c: any) => {
      const description = String(c.description?.value ?? "").trim();
      const expiresText = String(c.expiration?.value ?? "").trim();
      return {
        id: String(c.id),
        kind: c.__typename === "Reward" ? ("Reward" as const) : ("Promotion" as const),
        title: String(c.title?.value ?? "").trim(),
        description,
        badge: String(c.badge ?? "").trim(),
        expiresText,
        expiresAt: parseCouponExpiry(expiresText),
        exclusionUrl: c.exclusionLink ? (String(c.exclusionLink).startsWith("http") ? String(c.exclusionLink) : `${ORIGIN}${c.exclusionLink}`) : null,
        offer: parseCouponOffer(`${description} ${c.badge ?? ""}`),
      };
    });
}

export function parseBag(json: any): AnfBagLine[] {
  const r = first(json);
  const items = r?.data?.bagItems?.items;
  if (!Array.isArray(items)) throw new Error(`bag reply had no item list${errorText(r?.errors) ? `: ${errorText(r.errors)}` : ""}`);
  return items
    .filter((x: any) => x?.item?.productContent)
    .map((x: any) => ({ p: x.item.productContent, h: x.item.headers ?? {} }))
    .map(({ p, h }: any) => ({
      shortSku: String(p.shortSku ?? ""),
      orderItemId: String(p.orderItemId ?? ""),
      quantity: Number(p.quantity ?? 0),
      name: String(p.name ?? "").replace(/&quot;/g, '"').replace(/&amp;/g, "&"),
      size: String(p.size ?? ""),
      color: String(p.color ?? ""),
      soldOut:
        h.headerMessage === "soldOut" ||
        h.badgeStatusMessage?.key === "CAT_SOLDOUT" ||
        /sold\s*out/i.test(String(h.badgeStatusMessage?.value ?? "")),
      productId: String(p.productId ?? ""),
      collectionId: String(p.collectionId ?? ""),
      kicId: String(p.kicId ?? ""),
      price: usd(p.productPrice?.discountUSD) ?? usd(p.productPrice?.discountPrice) ?? usd(p.productPrice?.originalUSD) ?? usd(p.productPrice?.originalPrice),
      originalPrice: usd(p.productPrice?.originalUSD) ?? usd(p.productPrice?.originalPrice),
      finalSale: p.isFinalSale === true,
    }));
}

export function parseAddToBag(json: any): { unitsAdded: number } {
  const r = first(json);
  const res = r?.data?.addToBagRequest;
  if (!res) throw new AnfCartError(`add-to-bag reply had no result${errorText(r?.errors) ? `: ${errorText(r.errors)}` : ""}`);
  if (res.success !== true) throw new AnfCartError(`A&F refused the add: ${errorText(res.errors) ?? "no reason given"}`);
  const unitsAdded = Number(res.responseData?.cartUnitsAdded ?? 0);
  if (!(unitsAdded > 0)) throw new AnfCartError("A&F answered success but added 0 units (likely sold out again)");
  return { unitsAdded };
}

// ── Credentials ──────────────────────────────────────────────────────────────

// ANF_EMAIL / ANF_PASSWORD — env only (Fly secrets / local .env). Never config.json:
// the repo is public.
export function readAccountCredentials(env = process.env): { email: string; password: string } | null {
  const email = (env.ANF_EMAIL ?? "").trim();
  const password = env.ANF_PASSWORD ?? "";
  return email && password ? { email, password } : null;
}

// ── Saved session (sign in on the Mac, use it on the server) ─────────────────
//
// The server's datacenter IP gets HTTP 403 on A&F's sign-in call, but the signed-in
// account calls (session check, bag, add-to-bag) go through. So the CLI signs in from
// your Mac (home internet) and hands the session cookies to the server as ANF_SESSION
// (a Fly secret — it's as sensitive as the password, never in the repo).

export interface AnfSavedSession {
  v: 1;
  userId: string;
  savedAt: number;
  cookies: ExportedCookie[];
}

// Fastly's challenge/clearance cookies are tied to the machine that earned them —
// replaying them from another IP is pointless at best, so they're never carried over.
const NOT_CARRIED = /^_fs/;

export function encodeSession(s: AnfSavedSession): string {
  return Buffer.from(JSON.stringify(s)).toString("base64url");
}

export function decodeSession(raw: string): AnfSavedSession {
  let s: any;
  try {
    s = JSON.parse(Buffer.from(raw.trim(), "base64url").toString("utf8"));
  } catch {
    throw new Error("ANF_SESSION isn't a saved A&F session (couldn't decode it)");
  }
  if (s?.v !== 1 || !s.userId || !Array.isArray(s.cookies) || !s.cookies.some((c: any) => /^WC_AUTHENTICATION_/.test(c?.[0]))) {
    throw new Error("ANF_SESSION isn't a signed-in A&F session (no WC_AUTHENTICATION cookie)");
  }
  return s as AnfSavedSession;
}

export function readAccountSession(env = process.env): string | null {
  const raw = (env.ANF_SESSION ?? "").trim();
  return raw || null;
}

export const RESYNC_HINT = "re-sync it from your Mac: cli.py → A&F watches → A&F account → Sign in on this Mac → send to Fly";

// ── Session ──────────────────────────────────────────────────────────────────

export class AnfAccount {
  private client = new AnfClient();
  private signingIn: Promise<void> | null = null;
  private signedInAt = 0;
  private rejected: string | null = null; // set once A&F rejects the credentials
  userId: string | null = null;
  readonly savedSessionAt: number | null = null; // set when running on a session from the Mac

  // creds: sign in with email/password (works from home internet; blocked from the server).
  // saved: a session signed in elsewhere — used as-is, no sign-in call needed.
  constructor(private readonly creds: { email: string; password: string } | null, saved?: AnfSavedSession) {
    if (saved) {
      this.client.importCookies(saved.cookies.filter(([name]) => !NOT_CARRIED.test(name)));
      this.userId = saved.userId;
      this.signedInAt = saved.savedAt;
      this.savedSessionAt = saved.savedAt;
    }
  }

  // This session's cookies, ready to hand to another machine (see AnfSavedSession).
  exportSession(): string {
    if (!this.userId || !this.signedInAt) throw new Error("not signed in — nothing to export");
    return encodeSession({
      v: 1,
      userId: this.userId,
      savedAt: Date.now(),
      cookies: this.client.exportCookies().filter(([name]) => !NOT_CARRIED.test(name)),
    });
  }

  // Why sign-in is permanently off (bad credentials), or null.
  get rejectedReason(): string | null {
    return this.rejected;
  }

  // Signs in from scratch: home page first (picks up the session cookies a browser gets),
  // then the sign-in call. Concurrent callers share one attempt.
  async signIn(): Promise<void> {
    if (this.rejected) throw new AnfLoginRejectedError(this.rejected);
    if (!this.creds) throw new Error(`the saved session is signed out and there's no password to sign in with — ${RESYNC_HINT}`);
    const creds = this.creds;
    if (!this.signingIn) {
      this.signingIn = (async () => {
        try {
          this.client.reset();
          // Best-effort, like a browser landing on the site first. If the PAGE is
          // bot-challenged, carry on: the sign-in API call is not served the challenge.
          await this.client.getPage(HOME_URL).catch((err) => {
            console.warn(`[anf][account] home page not loaded before sign-in (${(err as Error).message}) — signing in anyway`);
          });
          const json = await this.client.postJson(
            CUSTOMER_BFF,
            [
              {
                operationName: "LOGIN_MUTATION",
                variables: { email: creds.email, password: creds.password, keepMeSignedIn: true, doMergeBag: true },
                query: LOGIN_MUTATION,
              },
            ],
            HOME_URL,
            "LOGIN_MUTATION"
          );
          const { userId } = parseLoginResponse(json);
          this.userId = userId;
          this.signedInAt = Date.now();
          console.log(`[anf][account] signed in (account ${userId})`);
        } catch (err) {
          if (err instanceof AnfLoginRejectedError) this.rejected = err.message;
          throw err;
        } finally {
          this.signingIn = null;
        }
      })();
    }
    return this.signingIn;
  }

  async isSignedIn(): Promise<boolean> {
    if (!this.signedInAt) return false;
    const json = await this.client.postJson(
      `/api/bff/customer?storeId=10051&catalogId=10901&langId=-1`,
      [{ operationName: "ROUTE_LOADER_USER_STATE_QUERY", variables: {}, query: USER_STATE_QUERY }],
      `${ORIGIN}/shop/us`,
      "ROUTE_LOADER_USER_STATE_QUERY",
      { storeid: "10051", catalogid: "10901", langid: "-1" }
    );
    return parseUserState(json);
  }

  // Confirms the session is signed in (re-signing in if A&F dropped it). Must pass before
  // any add: adding while signed out would put the item in an invisible guest bag here.
  // Returns true if it had to sign in again (A&F had dropped the session).
  async ensureSignedIn(): Promise<boolean> {
    if (await this.isSignedIn().catch(() => false)) return false;
    try {
      await this.signIn();
    } catch (err) {
      // Running on the Mac's session and signing in here failed (e.g. 403 from a server IP):
      // say what actually fixes it.
      if (this.savedSessionAt && !(err instanceof AnfLoginRejectedError) && this.creds) {
        throw new Error(`the saved session is signed out, and signing in from here failed (${(err as Error).message.split("\n")[0].trim()}) — ${RESYNC_HINT}`);
      }
      throw err;
    }
    if (!(await this.isSignedIn())) throw new Error("signed in, but A&F still reports this session as signed out");
    return true;
  }

  async bag(): Promise<AnfBagLine[]> {
    return (await this.bagDetails()).lines;
  }

  // The bag with prices, subtotal, free-shipping progress and applied promos (read-only).
  async bagDetails(): Promise<AnfBagDetails> {
    const json = await this.client.postJson(
      CHECKOUT_BFF,
      { operationName: "FetchMiniBag", variables: {}, query: BAG_QUERY },
      HOME_URL,
      "FetchMiniBag",
      CHECKOUT_HEADERS
    );
    return parseBagDetails(json);
  }

  // Your coupons and rewards (read-only).
  async coupons(): Promise<AnfCoupon[]> {
    const json = await this.client.postJson(
      CUSTOMER_BFF,
      [{ operationName: "MY_REWARDS_DATA_QUERY", variables: {}, query: COUPONS_QUERY }],
      `${ORIGIN}/shop/us/my-account/rewards`,
      "MY_REWARDS_DATA_QUERY"
    );
    return parseCoupons(json);
  }

  // Adds each SKU (qty each) to the account's bag, skipping any already in it so a
  // flicker restock or a redeploy never stacks duplicates. Never throws per-SKU: the
  // outcome list says exactly what happened to each one.
  async addToBag(shortSkus: string[], pdpUrl: string, quantity = 1): Promise<AnfCartOutcome[]> {
    await this.ensureSignedIn();
    const inBag = await this.bag();
    const out: AnfCartOutcome[] = [];
    for (const shortSku of shortSkus) {
      const lines = inBag.filter((l) => l.shortSku === shortSku);
      const have = lines.reduce((a, l) => a + l.quantity, 0);
      if (have > 0) {
        out.push(
          lines.every((l) => l.soldOut)
            ? { shortSku, status: "failed", reason: "it's in your bag, but A&F still marks it Sold Out there" }
            : { shortSku, status: "already", units: have }
        );
        continue;
      }
      try {
        const pdp = new URL(pdpUrl);
        const json = await this.client.postJson(
          `/api/bff/product?${pdp.searchParams.toString() ? `${pdp.searchParams.toString()}&` : ""}${STD_PARAMS}&urlRoot=/shop/us&currency=USD`,
          [{ operationName: "addToBagRequest", variables: { shortSku, quantity }, query: ADD_TO_BAG_MUTATION }],
          pdpUrl,
          "addToBagRequest"
        );
        out.push({ shortSku, status: "added", units: parseAddToBag(json).unitsAdded });
      } catch (err) {
        out.push({ shortSku, status: "failed", reason: (err as Error).message });
      }
    }
    // A&F says "added" even for a SKU that's sold out (the bag line then reads "Sold Out"),
    // so confirm each add against the bag before calling it "in your bag".
    if (out.some((o) => o.status === "added")) {
      const after = await this.bag().catch(() => null);
      for (let i = 0; i < out.length; i++) {
        const o = out[i];
        if (o.status !== "added" || !after) continue;
        const lines = after.filter((l) => l.shortSku === o.shortSku);
        if (lines.length > 0 && lines.every((l) => l.soldOut)) {
          out[i] = { shortSku: o.shortSku, status: "failed", reason: "A&F put it in your bag but marks it Sold Out (it sold out again)" };
        }
      }
    }
    return out;
  }

  // For the local test script only: removes one bag line (the site's RemoveBagItem).
  async removeLine(orderItemId: string): Promise<void> {
    const json = await this.client.postJson(
      `/api/bff/checkout?brand=anf&catalogId=10901&country=US&filter=condensedDetails&langId=-1&orderStatus=P&page=bag&store=a-us&storeId=10051`,
      {
        operationName: "RemoveBagItem",
        variables: { orderItemId },
        query: `mutation RemoveBagItem($orderItemId: String!) {\n  removeBagItem(orderItemId: $orderItemId) {\n    bagItems {\n      items {\n        item {\n          productContent {\n            shortSku\n            orderItemId\n            __typename\n          }\n          __typename\n        }\n        __typename\n      }\n      __typename\n    }\n    __typename\n  }\n}\n`,
      },
      `${ORIGIN}/shop/OrderItemDisplayView?storeId=10051&catalogId=10901&langId=-1&orderStatus=P`,
      "RemoveBagItem",
      CHECKOUT_HEADERS
    );
    const r = first(json);
    if (!r?.data?.removeBagItem) throw new Error(`remove failed${errorText(r?.errors) ? `: ${errorText(r.errors)}` : ""}`);
  }
}

