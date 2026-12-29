import { buildPlainCartUrl, buildPrefilledCartUrl } from "./cartLinks";
import type { CartLinksConfig, CheckoutDetails, VariantState } from "./types";
import type { AnfCartResult, AnfColorway, AnfSku } from "./anf/types";
import { telLink, type AnfStoreStock } from "./anf/stores";
import { stats } from "./anf/stats";
import { couponAdvice } from "./anf/coupons";
import type { AccountEvent } from "./anf/accountwatch";
import { appHookFor } from "./discord/hooks";
import { alertButtons, huntKey, type AlertButtons, type ItemRef, type Row } from "./discord/ids";
import { registerPost } from "./discord/posts";
import { phonePaused } from "./discord/prefs";

const NTFY_TOPIC = process.env.NTFY_TOPIC!;
// A&F alerts + A&F health warnings can go to their own topic (set NTFY_TOPIC_ANF in .env /
// Fly secrets — never in config.json, the repo is public). Falls back to the main topic if unset,
// so a missing setting never silently drops alerts.
export function anfTopic(env = process.env): string {
  return env.NTFY_TOPIC_ANF?.trim() || env.NTFY_TOPIC!;
}
const NTFY_BASE = "https://ntfy.sh";
const RETRY_DELAYS_MS = [2000, 5000];

const HAT_KEYWORDS = ["hat", "trucker", "bucket", "dad hat", "cap", "beanie"];

function isHat(title: string): boolean {
  const lower = title.toLowerCase();
  return HAT_KEYWORDS.some((kw) => lower.includes(kw));
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// A failed restock alert can't be retried on the next poll — the variant's state
// is already marked available by then — so this send gets its own short retry
// window to ride out transient network blips reaching ntfy.sh.
export const HTTP_TIMEOUT_MS = 15_000; // per attempt — ntfy / Discord / Shopify

export async function postWithRetry(url: string, init: RequestInit): Promise<Response> {
  let lastErr: unknown;

  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      // A hung connection must never stall the monitor loop that is waiting on this alert.
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`ntfy returned ${res.status}: ${await res.text()}`);
      return res;
    } catch (err) {
      lastErr = err;
      if (attempt < RETRY_DELAYS_MS.length) {
        const delay = RETRY_DELAYS_MS[attempt];
        console.warn(`[NTFY RETRY ${attempt + 1}] ${(err as Error).message} — retrying in ${delay / 1000}s`);
        await sleep(delay);
      }
    }
  }

  throw lastErr;
}

// ntfy renders up to 3 of these as real tappable buttons on the notification itself
// (lock screen / banner) — unlike markdown links, which only render inside the app.
function buildActionsHeader(actions: Array<{ label: string; url: string }>): string {
  return actions.map(({ label, url }) => `view, ${label}, ${url}`).join("; ");
}

export async function sendRestockAlert(
  variant: VariantState,
  cartLinks: CartLinksConfig,
  storeUrl: string,
  checkoutDetails: CheckoutDetails,
  isNewProduct = false
): Promise<void> {
  const hat = isHat(variant.productTitle);
  const eventLabel = isNewProduct ? "NEW DROP" : "RESTOCK";

  const stockLine =
    variant.totalVariants === 1
      ? "1 variant in stock"
      : `${variant.availableVariants}/${variant.totalVariants} variants in stock`;

  const lines = [`${variant.variantTitle} — $${variant.price}`, stockLine];
  const actions: Array<{ label: string; url: string }> = [];

  if (cartLinks.mode === "off") {
    lines.push("", "Tap to buy now");
  } else {
    const cartUrl = buildPlainCartUrl(storeUrl, variant.variantId, cartLinks.quantity);
    actions.push({ label: `Add ${cartLinks.quantity} to cart`, url: cartUrl });

    if (cartLinks.mode === "checkout") {
      const checkoutUrl = buildPrefilledCartUrl(storeUrl, variant.variantId, cartLinks.quantity, checkoutDetails);
      actions.push({ label: "Fast checkout", url: checkoutUrl });
    }
  }

  const body = lines.join("\n");

  const baseTags = hat ? "rotating_light,billed_cap" : "rotating_light";

  const headers: Record<string, string> = {
    "Title": `${eventLabel}: ${variant.productTitle}`,
    "Priority": hat ? "urgent" : "high",
    "Tags": isNewProduct ? `${baseTags},new` : baseTags,
    "Click": variant.productUrl,
    "Content-Type": "text/plain",
  };

  if (actions.length > 0) {
    headers["Actions"] = buildActionsHeader(actions);
  }

  if (variant.imageUrl) {
    headers["Attach"] = variant.imageUrl;
  }

  await postWithRetry(`${NTFY_BASE}/${NTFY_TOPIC}`, {
    method: "POST",
    headers,
    body,
  });

  console.log(`[${eventLabel} SENT]${hat ? " [HAT]" : ""} ${variant.productTitle} — ${variant.variantTitle} (${stockLine})`);
}

// ── Abercrombie & Fitch ───────────────────────────────────────────────────────
//
// A&F alerts use ntfy's JSON publish API rather than headers: header values must be
// byte strings, so a product name containing "’" makes fetch throw and "é" arrives
// garbled. JSON carries everything as UTF-8.

interface NtfyJsonMessage {
  topic: string;
  title: string;
  message: string;
  priority: 1 | 2 | 3 | 4 | 5;
  tags: string[];
  click?: string;
  attach?: string;
  filename?: string;
  actions?: Array<{ action: "view"; label: string; url: string; clear?: boolean }>;
}

async function publishJson(msg: Omit<NtfyJsonMessage, "topic">): Promise<void> {
  await postWithRetry(NTFY_BASE, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ topic: anfTopic(), ...msg }),
  });
}

function slugify(s: string): string {
  return s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "product";
}

export function anfSizeLabel(sku: AnfSku): string {
  return sku.length ? `${sku.size} × ${sku.length}` : sku.size;
}

export function buildAnfPriceLine(sku: AnfSku | undefined): string {
  if (!sku) return "";
  const parts = [sku.originalPrice ? `${sku.price} (was ${sku.originalPrice})` : sku.price];
  if (sku.memberPrice) parts.push(`Member ${sku.memberPrice}${sku.memberLabel ? ` — ${sku.memberLabel}` : ""}`);
  return parts.filter(Boolean).join(" · ");
}

// Your own logged-in phone session: jump straight to the bag / checkout. A&F has no
// add-to-cart link (adding is a POST), so a link alone can't fill the bag — auto-cart
// (src/anf/account.ts) does the add on the server, into the same account's bag.
export const ANF_BAG_URL = "https://www.abercrombie.com/shop/OrderItemDisplayView?storeId=10051&catalogId=10901&langId=-1&orderStatus=P";
export const ANF_CHECKOUT_URL = "https://www.abercrombie.com/shop/OrderCheckoutDisplayView?storeId=10051&catalogId=10901&langId=-1&usePURXCheckout=E";

function titleCase(s: string): string {
  return s.replace(/\b([a-z])/g, (m) => m.toUpperCase());
}

export function anfSizeName(sku: AnfSku): string {
  return sku.length ? `${sku.size} ${sku.length}` : sku.size;
}

// "The Mall At Millenia" + Orlando -> "Mall at Millenia, Orlando"; "Brandon Exchange" stays.
export function anfStoreName(st: AnfStoreStock): string {
  const name = st.name.replace(/^The\s+/i, "").replace(/\bAt\b/g, "at");
  return st.city && !name.toLowerCase().includes(st.city.toLowerCase()) ? `${name}, ${st.city}` : name;
}

function priceShort(sku: AnfSku | undefined): string {
  if (!sku) return "";
  const extras = [sku.originalPrice ? `was ${sku.originalPrice}` : "", sku.memberPrice ? `member ${sku.memberPrice}` : ""].filter(Boolean);
  return extras.length ? `${sku.price} (${extras.join(", ")})` : sku.price;
}

function onlineText(s: AnfSku): string {
  if (!s.available) return "sold out";
  return s.orderNote ?? String(s.inventory);
}

// "XS, S, M, XXL Regular · M, L, XL, XXL Tall" — groups sizes by length, keeps site order.
function compactSizes(skus: AnfSku[]): string {
  const byLength = new Map<string, string[]>();
  for (const s of skus) {
    const key = s.length ?? "";
    byLength.set(key, [...(byLength.get(key) ?? []), s.size]);
  }
  return [...byLength].map(([len, sizes]) => `${sizes.join(", ")}${len ? ` ${len}` : ""}`).join(" · ");
}

export type AnfAlertKind = "RESTOCK" | "IN STOCK" | "IN STORE" | "NEW LISTING" | "STOCK CHANGE";

// "Clean list" layout (chosen 2026-11-28):
//   RESTOCK · Classic Essential Tee
//   L Regular · Black · $19 (member $14.25)
//
//   🛒 Online — 412
//   🏬 In stores — 106 across 5
//      Brandon Exchange — 2 · 24 mi
//      International Plaza, Tampa — 38 · 35 mi
//
//   #124-5787-00798-900
// Auto-cart lines for the alert, e.g.
//   🛍️ Added to your bag — L Regular
//   🛍️ Already in your bag — XL Regular
//   ⚠️ Couldn't add XXL Regular — A&F refused the add: … Add it yourself.
export function buildAnfCartLines(cart: AnfCartResult, skus: AnfSku[]): string[] {
  const name = (shortSku: string) => {
    const sku = skus.find((s) => s.shortSku === shortSku);
    return sku ? anfSizeName(sku) : `SKU ${shortSku}`;
  };
  if (cart.error) return [`⚠️ Auto-cart didn't run — ${cart.error}. Add it yourself.`];
  const lines: string[] = [];
  const added = cart.outcomes.filter((o) => o.status === "added").map((o) => name(o.shortSku));
  const already = cart.outcomes.filter((o) => o.status === "already").map((o) => name(o.shortSku));
  if (added.length) lines.push(`🛍️ Added to your bag — ${added.join(", ")}`);
  if (already.length) lines.push(`🛍️ Already in your bag — ${already.join(", ")}`);
  for (const o of cart.outcomes) {
    if (o.status === "failed") lines.push(`⚠️ Couldn't add ${name(o.shortSku)} — ${o.reason}. Add it yourself.`);
  }
  return lines;
}

export function anfCartSucceeded(cart: AnfCartResult | undefined): boolean {
  return !!cart && !cart.error && cart.outcomes.some((o) => o.status !== "failed");
}

// A&F's own app link (what the app's Share button produces, captured 2026-11-29):
//   https://abercrombie.app.link?$deeplink_path=product/collection/<id>/kic/<KIC>&$desktop_url=<web page>&…
// On an iPhone with the app it opens the app straight on that colorway; anywhere else Branch
// sends it to $desktop_url (the web product page). Falls back to the plain product URL
// (itself a universal link into the app) when the collection id or KIC is unknown.
export function anfAppLink(colorway: Pick<AnfColorway, "collectionId" | "kicId" | "pdpUrl" | "imageUrl" | "name">): string {
  if (!colorway.collectionId || !/^KIC_[\w-]+$/.test(colorway.kicId)) return colorway.pdpUrl;
  const params: Array<[string, string]> = [
    ["$deeplink_path", `product/collection/${colorway.collectionId}/kic/${colorway.kicId}`],
    ["$desktop_url", colorway.pdpUrl],
  ];
  if (colorway.imageUrl) params.push(["$og_image_url", colorway.imageUrl]);
  if (colorway.name) params.push(["$og_title", colorway.name]);
  return `https://abercrombie.app.link?${params.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&")}`;
}

// The same app link, short enough for Discord's [text](url) markdown. Discord printed the
// full link as raw text inside a field (≈600 chars, no "/" before the "?"), so this one keeps
// only what opens the app — the colorway path + the web fallback without its tracking query.
export function anfAppLinkShort(colorway: Pick<AnfColorway, "collectionId" | "kicId" | "pdpUrl">): string {
  if (!colorway.collectionId || !/^KIC_[\w-]+$/.test(colorway.kicId)) return colorway.pdpUrl;
  const web = colorway.pdpUrl.split("?")[0];
  return `https://abercrombie.app.link/?$deeplink_path=${encodeURIComponent(`product/collection/${colorway.collectionId}/kic/${colorway.kicId}`)}&$desktop_url=${encodeURIComponent(web)}`;
}

export function buildAnfRestockMessage(
  colorway: AnfColorway,
  skus: AnfSku[],
  kind: AnfAlertKind | boolean,
  titlePrefix = "",
  stores?: AnfStoreStock[],
  cart?: AnfCartResult
): Omit<NtfyJsonMessage, "topic"> {
  const event: AnfAlertKind = typeof kind === "boolean" ? (kind ? "IN STOCK" : "RESTOCK") : kind;
  const multi = skus.length > 1;
  const lines: string[] = [];
  const IND = "   ";
  const inBag = anfCartSucceeded(cart);

  // Header: the size goes up front only when there's exactly one; with several, each
  // size gets its own line below.
  lines.push([multi ? "" : anfSizeName(skus[0]), titleCase(colorway.color), priceShort(skus[0])].filter(Boolean).join(" · "));
  lines.push("");
  // Auto-cart result goes first — it's the thing to act on.
  if (cart) lines.push(...buildAnfCartLines(cart, skus), "");

  if (!multi) {
    lines.push(`🛒 Online — ${onlineText(skus[0])}`);
  } else {
    const inStock = skus.filter((s) => s.available);
    if (inStock.length === 0) {
      lines.push("🛒 Online — all sold out");
    } else {
      lines.push("🛒 Online");
      lines.push(...inStock.map((s) => `${IND}${anfSizeName(s)} — ${onlineText(s)}`));
      const soldOut = skus.filter((s) => !s.available);
      if (soldOut.length) lines.push(`${IND}Sold out: ${compactSizes(soldOut)}`);
    }
  }

  let callStore: AnfStoreStock | undefined; // nearest store that has it — for the "Call" button
  if (stores) {
    const rows = [...stores]
      .sort((a, b) => a.distanceMiles - b.distanceMiles)
      .map((st) => ({
        st,
        per: skus
          .map((sku) => ({ sku, qty: st.stock.find((x) => x.shortSku === sku.shortSku)?.quantity ?? 0 }))
          .filter((x) => x.qty > 0),
      }))
      .filter((r) => r.per.length > 0);
    const total = rows.reduce((a, r) => a + r.per.reduce((b, x) => b + x.qty, 0), 0);
    lines.push(rows.length ? `🏬 In stores — ${total} across ${rows.length}` : "🏬 In stores — none at your stores");
    callStore = rows.find((r) => telLink(r.st.phone))?.st;
    for (const { st, per } of rows) {
      const miles = `${Math.round(st.distanceMiles)} mi`;
      if (!multi) {
        lines.push(`${IND}${anfStoreName(st)} — ${per[0].qty} · ${miles}`);
      } else {
        lines.push(`${IND}${anfStoreName(st)} · ${miles}`);
        lines.push(...per.map((x) => `${IND}${IND}${anfSizeName(x.sku)} — ${x.qty}`));
      }
    }
  }

  // Same item # A&F prints on the product page — confirms it's truly the item.
  const itemNo = colorway.kicId.replace(/^KIC_/, "");
  if (itemNo) lines.push("", `#${itemNo}`);

  // Tapping opens the A&F app on the product, via the same Branch link the app's own Share
  // button makes (see anfAppLink). The bag is per account, so an auto-carted item is in
  // the app's bag too (bag icon, one tap from the product).
  const appLink = anfAppLink(colorway);
  const msg: Omit<NtfyJsonMessage, "topic"> = {
    title: `${titlePrefix}${inBag ? "🛍️ IN YOUR BAG · " : ""}${event} · ${colorway.name}`,
    message: lines.join("\n"),
    priority: 5,
    tags: ["rotating_light", "shirt"],
    click: appLink,
    // "A&F App" uses the app link. "View Product"
    // uses the http form: universal links never fire on http, so iOS opens the browser, and
    // A&F 301-redirects it to the https page inside the browser (verified 2026-11-29).
    actions: [
      { action: "view", label: "A&F App", url: appLink },
      { action: "view", label: "View Product", url: colorway.pdpUrl.replace(/^https:/, "http:") },
      // In-store: one tap to call the nearest store that has it and ask them to hold it.
      ...(event === "IN STORE" && callStore
        ? [{ action: "view" as const, label: `Call ${anfStoreName(callStore).split(",")[0]}`.slice(0, 40), url: telLink(callStore.phone)! }]
        : []),
    ],
  };
  if (colorway.imageUrl) {
    msg.attach = colorway.imageUrl;
    msg.filename = `${slugify(colorway.name)}.jpg`;
  }
  return msg;
}

// ── Discord ──────────────────────────────────────────────────────────────────

export interface AnfDiscordOptions {
  labels: string[]; // resolved to env DISCORD_WEBHOOK_<LABEL>
  username?: string;
  avatarUrl?: string;
  allSkus?: AnfSku[]; // every size of the colorway, for "Sizes in Stock"
  note?: string; // extra line under the embed's headline (e.g. what changed)
}

const DISCORD_FIELD_MAX = 1024;
const KIND_COLOR: Record<AnfAlertKind, number> = { RESTOCK: 0x2ecc71, "IN STOCK": 0x2ecc71, "IN STORE": 0x3498db, "NEW LISTING": 0x9b59b6, "STOCK CHANGE": 0xf39c12 };
const missingWebhookWarned = new Set<string>();

function discordSize(s: AnfSku): string {
  return s.length ? `${s.size}, ${s.length}` : s.size; // "L, Regular"
}

function clampField(lines: string[], empty: string): string {
  let out = "";
  for (const line of lines) {
    const next = out ? `${out}\n${line}` : line;
    if (next.length > DISCORD_FIELD_MAX - 2) return `${out}\n…`;
    out = next;
  }
  return out || empty;
}

// Every Discord embed shows the product as the LARGE image under the message (owner's
// choice, 2026-12-13: see the item without tapping). Never `thumbnail`. Use this for any
// new embed that has a product picture.
export function productImage(url: string | undefined | null): { image: { url: string } } | Record<string, never> {
  return url ? { image: { url } } : {};
}

// Embed layout from the owner's template (2026-11-28): author, product title linking to the
// product, large image, Online Stock / Instore Stock / Sizes in Stock, footer + timestamp.
export function buildAnfDiscordPayload(
  colorway: AnfColorway,
  skus: AnfSku[],
  kind: AnfAlertKind,
  stores: AnfStoreStock[] | undefined,
  opts: Omit<AnfDiscordOptions, "labels">,
  now = new Date(),
  titlePrefix = ""
): Record<string, unknown> {
  const url = colorway.pdpUrl;
  const isKids = url.includes("/kids/");
  const prefix = !isKids && colorway.gender === "M" ? "Men's " : !isKids && colorway.gender === "F" ? "Women's " : "";

  const onlineIn = skus.filter((s) => s.available).map((s) => `[${discordSize(s)}](${url}) - ${s.orderNote ?? `${s.inventory} units`}`);
  const onlineOut = skus.filter((s) => !s.available);
  const onlineLines = [...onlineIn, ...(onlineOut.length ? [`Sold out: ${compactSizes(onlineOut)}`] : [])];

  const fields: Array<{ name: string; value: string; inline: boolean }> = [
    { name: "Online Stock", value: clampField(onlineLines, "Sold out"), inline: false },
  ];

  if (stores) {
    const storeLines: string[] = [];
    for (const st of [...stores].sort((a, b) => a.distanceMiles - b.distanceMiles)) {
      for (const sku of skus) {
        const qty = st.stock.find((x) => x.shortSku === sku.shortSku)?.quantity ?? 0;
        if (qty > 0) storeLines.push(`**${anfStoreName(st)}** - ${discordSize(sku)} - ${qty} Available${st.phone ? ` · ${st.phone}` : ""}`);
      }
    }
    fields.push({ name: "Instore Stock", value: clampField(storeLines, "None at your stores"), inline: false });
  }

  const everySize = opts.allSkus?.length ? opts.allSkus : skus;
  const inStockAnywhere = everySize.filter((s) => s.available).map((s) => `[${discordSize(s)}](${url})`);
  fields.push({ name: "Sizes in Stock", value: clampField([inStockAnywhere.join(" | ")].filter(Boolean), "None online"), inline: false });

  const itemNo = colorway.kicId.replace(/^KIC_/, "");
  return {
    username: (opts.username || "Abercrombie & Fitch").slice(0, 80),
    ...(opts.avatarUrl ? { avatar_url: opts.avatarUrl } : {}),
    allowed_mentions: { parse: [] }, // nothing in an alert can ever ping @everyone / roles / users
    embeds: [
      {
        author: { name: "www.abercrombie.com" },
        title: `${prefix}${colorway.name}`.slice(0, 256),
        // The app link: opens the A&F app on phones, and Branch sends desktop to the web page.
        url: anfAppLink(colorway),
        description: `${titlePrefix}${[kind, titleCase(colorway.color), priceShort(skus[0])].filter(Boolean).join(" · ")}${opts.note ? `\n${opts.note}` : ""}`.slice(0, 4096),
        color: KIND_COLOR[kind],
        ...productImage(colorway.imageUrl),
        fields,
        footer: { text: `Abercrombie & Fitch Monitor${itemNo ? ` · #${itemNo}` : ""}` },
        timestamp: now.toISOString(),
      },
    ],
  };
}

// A webhook Discord says is gone or not ours (401/403/404) — retrying can never fix it.
export class DiscordWebhookGoneError extends Error {}

// Posts to a Discord webhook: waits out 429s (retry_after), retries network blips and 5xx,
// and gives up at once on a permanent 4xx (deleted webhook, bad payload).
export interface DiscordPosted {
  id: string;
  channelId: string;
}

export async function postDiscord(webhookUrl: string, payload: unknown): Promise<DiscordPosted | null> {
  const url = `${webhookUrl}${webhookUrl.includes("?") ? "&" : "?"}wait=true`;
  let lastErr: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload), signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
    } catch (err) {
      lastErr = err; // network / timeout — worth another try
      await sleep(1500 * (attempt + 1));
      continue;
    }
    if (res.ok) {
      try {
        const m = (await res.json()) as { id?: string; channel_id?: string };
        return m?.id ? { id: String(m.id), channelId: String(m.channel_id ?? "") } : null;
      } catch {
        return null;
      }
    }
    const text = (await res.text().catch(() => "")).slice(0, 300);
    if (res.status === 429) {
      let retryAfter = 1;
      try {
        retryAfter = Number((JSON.parse(text) as { retry_after?: number }).retry_after ?? 1) || 1;
      } catch {
        // not JSON — wait the default second
      }
      await sleep(Math.min(30_000, Math.ceil(retryAfter * 1000) + 250));
      lastErr = new Error("Discord rate limit (429)");
      continue;
    }
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      throw new DiscordWebhookGoneError(`Discord says this webhook is gone or invalid (${res.status}) — re-add it in cli.py`);
    }
    if (res.status < 500) throw new Error(`Discord rejected the message (${res.status}): ${text}`); // payload problem: retrying won't help
    lastErr = new Error(`Discord returned ${res.status}: ${text}`);
    await sleep(1500 * (attempt + 1));
  }
  throw lastErr ?? new Error("Discord send failed");
}

// Read-only check (a GET on a webhook returns its info and posts nothing). Run at startup
// so a deleted webhook is caught right away, not when a restock alert fails to go out.
export async function checkDiscordWebhook(webhookUrl: string): Promise<{ ok: true; name: string } | { ok: false; gone: boolean; reason: string }> {
  try {
    const res = await fetch(webhookUrl, { signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
    if (res.ok) return { ok: true, name: String(((await res.json().catch(() => ({}))) as { name?: string }).name ?? "") };
    return { ok: false, gone: res.status === 401 || res.status === 403 || res.status === 404, reason: `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, gone: false, reason: (err as Error).message };
  }
}

// The bot's own webhook in that channel when the bot is running (so alerts carry buttons),
// else your original webhook. Same channel, same name and avatar either way.
export function discordWebhookFor(label: string, env = process.env): string | undefined {
  const original = env[`DISCORD_WEBHOOK_${label}`];
  if (!original) return undefined;
  return (env === process.env ? appHookFor(label) : undefined) ?? original;
}

// Sends one payload (+ buttons) to one label, and remembers the post so it can update itself.
type Track = { productId: string; collectionId?: string; kind: string; name: string; buttons?: Row[] };
async function postAndTrack(hook: string, payload: Record<string, unknown>, track?: Track): Promise<void> {
  const body = track?.buttons?.length ? { ...payload, components: track.buttons } : payload;
  const posted = await postDiscord(hook, body);
  if (posted && track?.productId) {
    registerPost(track.productId, { hook, messageId: posted.id, channelId: posted.channelId, kind: track.kind, at: Date.now(), name: track.name, ...(track.collectionId ? { collectionId: track.collectionId } : {}) });
  }
}

const refOf = (c: { collectionId?: string; productId?: string }, ctx: ItemRef["ctx"]): ItemRef | undefined =>
  c.collectionId && c.productId ? { collectionId: c.collectionId, productId: c.productId, ctx } : undefined;

const goneWebhookWarned = new Set<string>();

async function sendAnfDiscord(
  colorway: AnfColorway, skus: AnfSku[], kind: AnfAlertKind, stores: AnfStoreStock[] | undefined, d: AnfDiscordOptions, titlePrefix = ""
): Promise<number> {
  const payload = buildAnfDiscordPayload(colorway, skus, kind, stores, d, new Date(), titlePrefix);
  const ref = refOf({ collectionId: colorway.collectionId, productId: colorway.productId }, "w");
  const buttons = ref ? alertButtons(kind === "IN STORE" ? "instore" : "restock", ref) : undefined;
  let delivered = 0;
  // Every channel at once — one slow webhook never delays another.
  await Promise.all(
    d.labels.map(async (label) => {
      const hook = discordWebhookFor(label);
      if (!hook) {
        if (!missingWebhookWarned.has(label)) {
          missingWebhookWarned.add(label);
          console.error(`[anf][ERROR] DISCORD_WEBHOOK_${label} is not set — Discord alerts for it are skipped`);
        }
        return;
      }
      try {
        await postAndTrack(hook, payload, { productId: colorway.productId, collectionId: colorway.collectionId, kind, name: colorway.name, buttons });
        delivered++;
        console.log(`[anf][DISCORD SENT] ${label} — ${colorway.name}`);
      } catch (err) {
        // Discord is a secondary channel: log, never block or undo the ntfy alert.
        console.error(`[anf][ERROR] Discord ${label} failed: ${(err as Error).message}`);
        if (err instanceof DiscordWebhookGoneError && !goneWebhookWarned.has(label)) {
          goneWebhookWarned.add(label);
          await sendAnfHealthAlert("Discord webhook not working", `DISCORD_WEBHOOK_${label}: ${err.message}. Your phone alerts are unaffected.`).catch(() => {});
        }
      }
    })
  );
  return delivered;
}

// Whether a watch's alerts go to the phone: on unless the watch is Discord-only, or you
// paused phone pings from Discord (/pause phone) — then they still post to Discord.
function phoneFor(discord: AnfDiscordOptions | undefined, phone: boolean): boolean {
  if (!phone) return false;
  return !(phonePaused() && discord?.labels.length);
}

export async function sendAnfRestockAlert(
  colorway: AnfColorway,
  skus: AnfSku[],
  isFirstSighting: AnfAlertKind | boolean,
  titlePrefix = "",
  stores?: AnfStoreStock[],
  discord?: AnfDiscordOptions,
  cart?: AnfCartResult, // ntfy only — your bag is personal; Discord channels may be shared
  phone = true // false = Discord only (the watch's "phone" setting)
): Promise<void> {
  const msg = buildAnfRestockMessage(colorway, skus, isFirstSighting, titlePrefix, stores, cart);
  const kind: AnfAlertKind = typeof isFirstSighting === "boolean" ? (isFirstSighting ? "IN STOCK" : "RESTOCK") : isFirstSighting;
  if (!phoneFor(discord, phone)) {
    // Discord is the only channel here, so it's sent in line and must land somewhere —
    // throws otherwise, so the monitor retries on the next check.
    if (!discord?.labels.length) throw new Error("no channel for this alert (phone off and no Discord)");
    const ok = await sendAnfDiscord(colorway, skus, kind, stores, discord, cart && anfCartSucceeded(cart) ? "🛍️ In your bag · " : titlePrefix);
    if (!ok) throw new Error("Discord didn't take the alert");
    stats.alert(kind);
    console.log(`[anf][SENT discord-only] ${msg.title} — ${skus.map(anfSizeName).join(", ")}`);
    return;
  }
  await publishJson(msg); // primary channel — throws so the monitor retries on the next check
  stats.alert(kind);
  console.log(`[anf][SENT] ${msg.title} — ${skus.map(anfSizeName).join(", ")}`);
  if (discord?.labels.length) {
    // In the background: the phone alert is already out, and the next stock check must not
    // wait on Discord (retries can take a while). Errors are logged inside.
    void sendAnfDiscord(colorway, skus, kind, stores, discord, titlePrefix).catch((err) =>
      console.error(`[anf][ERROR] Discord send crashed: ${(err as Error).message}`)
    );
  }
}

// ── Stock change: any size's unit count moved ────────────────────────────────
//
// Lower-key than a restock (priority 3, not 5): it's for watching an item sell down or
// fill in, e.g. "M Regular 12 → 11". A watched size coming back in stock still gets the
// loud RESTOCK alert (and auto-cart) on its own.
//   📉 STOCK CHANGE · Home Alone Crew Sweatshirt
//   Heather Gray · $85
//
//   M Regular 12 → 11 (−1)
//   XL Regular 12 → 0 — sold out
//
//   🛒 Online now — M Regular 11 · Sold out: XS, S, L, XL, XXL
export interface AnfStockChange {
  sku: AnfSku;
  before: number | null; // null = a size A&F didn't list before
  after: number;
}

export function describeStockChange(c: AnfStockChange): string {
  const name = anfSizeName(c.sku);
  if (c.before === null) return `${name} — new size, ${c.after > 0 ? `${c.after} in stock` : "sold out"}`;
  const diff = c.after - c.before;
  const tail = c.after === 0 ? " — sold out" : c.before === 0 ? " — back in stock" : "";
  return `${name} ${c.before} → ${c.after} (${diff > 0 ? "+" : "−"}${Math.abs(diff)})${tail}`;
}

export function buildAnfStockChangeMessage(colorway: AnfColorway, changes: AnfStockChange[], allSkus: AnfSku[]): Omit<NtfyJsonMessage, "topic"> {
  const up = changes.some((c) => c.after > (c.before ?? 0));
  const down = changes.some((c) => c.after < (c.before ?? 0));
  const icon = up && !down ? "📈" : down && !up ? "📉" : "🔄";
  const inStock = allSkus.filter((s) => s.available);
  const soldOut = allSkus.filter((s) => !s.available);
  const now = inStock.length
    ? `🛒 Online now — ${inStock.map((s) => `${anfSizeName(s)} ${s.orderNote ?? s.inventory}`).join(" · ")}${soldOut.length ? ` · Sold out: ${compactSizes(soldOut)}` : ""}`
    : "🛒 Online now — all sold out";
  const itemNo = colorway.kicId.replace(/^KIC_/, "");
  const appLink = anfAppLink(colorway);
  return {
    title: `${icon} STOCK CHANGE · ${colorway.name}`,
    message: [[titleCase(colorway.color), priceShort(allSkus[0])].filter(Boolean).join(" · "), "", ...changes.map(describeStockChange), "", now, ...(itemNo ? ["", `#${itemNo}`] : [])].join("\n"),
    priority: 3,
    tags: [up && !down ? "chart_with_upwards_trend" : "chart_with_downwards_trend"],
    click: appLink,
    actions: [
      { action: "view", label: "A&F App", url: appLink },
      { action: "view", label: "View Product", url: colorway.pdpUrl.replace(/^https:/, "http:") },
    ],
  };
}

export async function sendAnfStockChangeAlert(colorway: AnfColorway, changes: AnfStockChange[], allSkus: AnfSku[], discord?: AnfDiscordOptions, phone = true): Promise<void> {
  const msg = buildAnfStockChangeMessage(colorway, changes, allSkus);
  if (!phoneFor(discord, phone)) {
    if (!discord?.labels.length) return; // phone paused and no Discord: a stock-change ping can wait
    const note = changes.map(describeStockChange).join("\n");
    if (!(await sendAnfDiscord(colorway, allSkus, "STOCK CHANGE", undefined, { ...discord, allSkus, note }))) throw new Error("Discord didn't take the stock-change ping");
    stats.alert("STOCK CHANGE");
    return;
  }
  await publishJson(msg); // throws → the monitor keeps the old levels and retries next check
  stats.alert("STOCK CHANGE");
  console.log(`[anf][SENT] ${msg.title} — ${changes.map(describeStockChange).join(", ")}`);
  if (discord?.labels.length) {
    const note = changes.map(describeStockChange).join("\n");
    void sendAnfDiscord(colorway, allSkus, "STOCK CHANGE", undefined, { ...discord, allSkus, note }).catch((err) =>
      console.error(`[anf][ERROR] Discord send crashed: ${(err as Error).message}`)
    );
  }
}

// ── Deal hunter (Discord only — the phone is kept for restocks) ──────────────
//
// One Discord message per deal:
//   📉 Essential Short — $11.02
//   PRICE DROP · Navy
//   78% off $50 · clearance $12.97 + extra 15% off in bag · was $14.97 · lowest yet
//   In stock: L Regular ×23
export interface AnfDealItem {
  kind: "PRICE ERROR" | "PRICE DROP" | "NEW DEAL" | "DEAL" | "TARGET HIT" | "BACK IN SIZE";
  name: string;
  color: string;
  pdpUrl: string;
  collectionId: string;
  kicId: string;
  imageUrl: string;
  price: number;
  original: number | null;
  pct: number;
  how: string;
  was: number | null;
  lowest: boolean;
  sizes: string[]; // "L Regular ×23"
  coupon?: string | null; // "🎟️ $79 with your …" / "🎟️ Add $12 more to use …"
  everyone?: string | null; // why this one pings @everyone ("85% off", "price fell 45%")
  sentBefore?: boolean; // BACK IN SIZE: you were sent this deal before it sold out
}

const dealMoney = (n: number) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;
const DEAL_ICON: Record<AnfDealItem["kind"], string> = { "PRICE ERROR": "🚨", "PRICE DROP": "📉", "NEW DEAL": "🆕", DEAL: "💸", "TARGET HIT": "🎯", "BACK IN SIZE": "🔁" };
const DEAL_COLOR: Record<AnfDealItem["kind"], number> = { "PRICE ERROR": 0xe74c3c, "PRICE DROP": 0x2ecc71, "NEW DEAL": 0x1abc9c, DEAL: 0xf1c40f, "TARGET HIT": 0xe91e63, "BACK IN SIZE": 0x00b894 };
const DEAL_LABEL: Partial<Record<AnfDealItem["kind"], string>> = { "PRICE ERROR": "POSSIBLE PRICE ERROR", "BACK IN SIZE": "BACK IN YOUR SIZE" };

export function describeDeal(d: AnfDealItem): string[] {
  const off = d.original && d.pct ? `${d.pct}% off ${dealMoney(d.original)}` : "";
  return [
    [off, d.how, d.was !== null ? `was ${dealMoney(d.was)}` : "", d.lowest ? "lowest yet" : ""].filter(Boolean).join(" · "),
    `In stock: ${d.sizes.join(", ")}`,
    ...(d.coupon ? [d.coupon] : []),
  ];
}

// Sizes in a natural order (XS → XXXL, then waist numbers), one per line.
const SIZE_ORDER = ["XXS", "XS", "S", "M", "L", "XL", "XXL", "XXXL"];
export function sortSizeLines(lines: string[]): string[] {
  const rank = (l: string) => {
    const size = l.split(/\s|×/)[0].toUpperCase();
    const i = SIZE_ORDER.indexOf(size);
    return i >= 0 ? i : 100 + (Number(size) || 0);
  };
  return [...lines].sort((x, y) => rank(x) - rank(y) || x.localeCompare(y));
}
const sizeLine = (l: string) => {
  const m = /^(.*?)\s*×(\d+)$/.exec(l);
  return m ? `**${m[1]}** — ${m[2]} left` : l;
};

// Deal layout (owner's ask 2026-12-13: scannable, in fields):
//   A&F Deal Hunt · Men's Deals              (author)
//   YPB neoKNIT MAX Full-Zip Hoodie          (title → opens the A&F app)
//   🆕 NEW DEAL · Evening Gray               (description)
//   Price $38.24 | Was $100 | Off 62%        (inline fields)
//   How you get it · In stock · Coupon · Links
// "⚡ Only 2 left in your size" when every size of yours is nearly gone: those sell out in
// minutes (seen 2026-12-14: ×1–×5 markdowns were gone before the ping was opened).
const LOW_STOCK_UNITS = 3;
export function lowStockLine(sizes: string[]): string | null {
  const units = sizes.map((s) => Number(/×(\d+)\s*$/.exec(s)?.[1] ?? NaN)).filter(Number.isFinite);
  if (!units.length || units.length !== sizes.length) return null;
  const most = Math.max(...units);
  return most <= LOW_STOCK_UNITS ? `⚡ **Only ${most} left** in your size — these go in minutes` : null;
}

export function buildAnfDealDiscordPayload(
  huntName: string,
  d: AnfDealItem,
  opts: { username?: string; avatarUrl?: string },
  firstScan = false,
  now = new Date()
): Record<string, unknown> {
  const label = DEAL_LABEL[d.kind] ?? d.kind;
  const appLink = anfAppLink({ collectionId: d.collectionId, kicId: d.kicId, pdpUrl: d.pdpUrl, imageUrl: d.imageUrl, name: d.name });
  const fields: Array<{ name: string; value: string; inline: boolean }> = [
    { name: "Price", value: `**${dealMoney(d.price)}**`, inline: true },
    { name: d.was !== null ? "Was" : "Original", value: d.was !== null ? `~~${dealMoney(d.was)}~~` : d.original ? `~~${dealMoney(d.original)}~~` : "—", inline: true },
    { name: "Off", value: d.pct ? `**${d.pct}%**` : "—", inline: true },
    { name: "How you get it", value: d.how.replace(/^./, (c) => c.toUpperCase()), inline: false },
    { name: "In stock", value: clampField(sortSizeLines(d.sizes).map(sizeLine), "—"), inline: false },
  ];
  if (d.coupon) fields.push({ name: "Coupon", value: d.coupon.replace(/^🎟️\s*/, ""), inline: false });
  fields.push({ name: "Links", value: `[Open in the A&F app](${anfAppLinkShort(d)}) · [Web](${d.pdpUrl.split("?")[0]})`, inline: false });
  const tags = [
    `${DEAL_ICON[d.kind]} **${label}**`,
    d.color ? titleCase(d.color) : "",
    d.lowest ? "📉 lowest price yet" : "",
    firstScan ? "already on sale when the hunt started" : "",
  ].filter(Boolean);
  return {
    username: (opts.username || "Abercrombie & Fitch").slice(0, 80),
    ...(opts.avatarUrl ? { avatar_url: opts.avatarUrl } : {}),
    // @everyone only for the big ones (see everyoneReason in deals.ts); nothing else ever pings.
    ...(d.everyone
      ? { content: `@everyone ${DEAL_ICON[d.kind]} **${d.everyone}** — ${d.name} for **${dealMoney(d.price)}**`.slice(0, 2000), allowed_mentions: { parse: ["everyone"] } }
      : { allowed_mentions: { parse: [] } }),
    embeds: [
      {
        author: { name: `A&F Deal Hunt · ${huntName}`.slice(0, 256) },
        title: d.name.slice(0, 256),
        url: appLink,
        description: [
          tags.join(" · "),
          ...(d.kind === "PRICE ERROR" ? ["⚠️ Price errors get fixed or cancelled fast — check out now if you want it."] : []),
          ...(d.kind === "BACK IN SIZE"
            ? [d.sentBefore ? "It sold out in your size after you were sent it — it's back, still at the deal price." : "Your size just came in at the deal price."]
            : []),
          ...(lowStockLine(d.sizes) ? [lowStockLine(d.sizes)!] : []),
        ].join("\n").slice(0, 4096),
        color: DEAL_COLOR[d.kind],
        fields,
        ...productImage(d.imageUrl),
        footer: { text: `Abercrombie & Fitch Deal Hunter${d.kicId ? ` · #${d.kicId.replace(/^KIC_/, "")}` : ""}` },
        timestamp: now.toISOString(),
      },
    ],
  };
}

type DealDiscord = { labels: string[]; username?: string; avatarUrl?: string };

// Posts to every label; succeeds if at least one channel got it (throws otherwise, so the
// deal stays unsent and the next scan retries it).
async function postDealToDiscord(what: string, payload: Record<string, unknown>, discord: DealDiscord, track?: Track): Promise<void> {
  if (!discord.labels.length) throw new Error("this deal hunt has no Discord webhook — add one in cli.py → Deal hunter");
  let ok = 0;
  let lastErr: unknown;
  for (const label of discord.labels) {
    const hook = discordWebhookFor(label);
    if (!hook) {
      lastErr = new Error(`DISCORD_WEBHOOK_${label} is not set`);
      continue;
    }
    try {
      await postAndTrack(hook, payload, track);
      ok++;
      console.log(`[anf][DISCORD SENT] ${label} — ${what}`);
    } catch (err) {
      lastErr = err;
      console.error(`[anf][ERROR] Discord ${label} failed: ${(err as Error).message}`);
    }
  }
  if (ok === 0) throw lastErr ?? new Error("Discord send failed");
}

export async function sendAnfDealAlert(huntName: string, deal: AnfDealItem, firstScan: boolean, discord: DealDiscord, productId?: string): Promise<void> {
  // Hunts get the deal buttons; your own watch's price posts ("your watch") get the watch ones.
  const fromWatch = huntName === "your watch";
  const ref = refOf({ collectionId: deal.collectionId, productId }, fromWatch ? "w" : `h${huntKey(huntName)}`);
  const kind: AlertButtons = fromWatch ? "pricewatch" : deal.kind === "PRICE ERROR" ? "priceerror" : "deal";
  await postDealToDiscord(`${deal.kind} ${deal.name} ${dealMoney(deal.price)}`, buildAnfDealDiscordPayload(huntName, deal, discord, firstScan), discord,
    productId ? { productId, collectionId: deal.collectionId, kind: deal.kind, name: deal.name, buttons: ref ? alertButtons(kind, ref) : undefined } : undefined);
  stats.alert("DEAL");
}

// A deal you were sent sold out online in your size, but one of your stores has it:
//   A&F Deal Hunt · Men's Deals
//   Essential Short                          (title → opens the A&F app)
//   🏬 SOLD OUT ONLINE — IN STORE · Navy
//   Online it was $11.02 | Off 78%
//   Your stores: **Brandon Exchange** — L Regular ×2 · 12 mi · 813-…
export interface AnfDealStoreItem {
  name: string;
  color: string;
  pdpUrl: string;
  collectionId: string;
  kicId: string;
  imageUrl: string;
  price: number;
  original: number | null;
  pct: number;
}
export interface AnfDealStoreRow {
  store: AnfStoreStock;
  size: string;
  qty: number;
}

export function buildAnfDealStorePayload(huntName: string, d: AnfDealStoreItem, rows: AnfDealStoreRow[], opts: { username?: string; avatarUrl?: string }, now = new Date()): Record<string, unknown> {
  const lines = rows.map((r) => `**${anfStoreName(r.store)}** — ${r.size} ×${r.qty} · ${Math.round(r.store.distanceMiles)} mi${r.store.phone ? ` · ${r.store.phone}` : ""}`);
  return {
    username: (opts.username || "Abercrombie & Fitch").slice(0, 80),
    ...(opts.avatarUrl ? { avatar_url: opts.avatarUrl } : {}),
    allowed_mentions: { parse: [] },
    embeds: [
      {
        author: { name: `A&F Deal Hunt · ${huntName}`.slice(0, 256) },
        title: d.name.slice(0, 256),
        url: anfAppLink({ collectionId: d.collectionId, kicId: d.kicId, pdpUrl: d.pdpUrl, imageUrl: d.imageUrl, name: d.name }),
        description: [
          [`🏬 **SOLD OUT ONLINE — IN STORE**`, d.color ? titleCase(d.color) : ""].filter(Boolean).join(" · "),
          "Store prices can differ from online — call to check the price and ask them to hold it.",
        ].join("\n"),
        color: 0x3498db,
        fields: [
          { name: "Online it was", value: `**${dealMoney(d.price)}**`, inline: true },
          { name: "Off", value: d.pct ? `**${d.pct}%**` : "—", inline: true },
          { name: "Your stores", value: clampField(lines, "—"), inline: false },
          { name: "Links", value: `[Open in the A&F app](${anfAppLinkShort(d)}) · [Web](${d.pdpUrl.split("?")[0]})`, inline: false },
        ],
        ...productImage(d.imageUrl),
        footer: { text: `Abercrombie & Fitch Deal Hunter${d.kicId ? ` · #${d.kicId.replace(/^KIC_/, "")}` : ""}` },
        timestamp: now.toISOString(),
      },
    ],
  };
}

export async function sendAnfDealStoreAlert(huntName: string, d: AnfDealStoreItem, rows: AnfDealStoreRow[], discord: DealDiscord, productId?: string): Promise<void> {
  const ref = refOf({ collectionId: d.collectionId, productId }, `h${huntKey(huntName)}`);
  await postDealToDiscord(`IN STORE ${d.name}`, buildAnfDealStorePayload(huntName, d, rows, discord), discord,
    productId ? { productId, collectionId: d.collectionId, kind: "DEAL IN STORE", name: d.name, buttons: ref ? alertButtons("dealstore", ref) : undefined } : undefined);
  stats.alert("DEAL");
}

export async function sendAnfPromoAlert(text: string, count: number, huntName: string, discord: DealDiscord): Promise<void> {
  await postDealToDiscord(`promo "${text}"`, {
    username: (discord.username || "Abercrombie & Fitch").slice(0, 80),
    ...(discord.avatarUrl ? { avatar_url: discord.avatarUrl } : {}),
    allowed_mentions: { parse: [] },
    embeds: [{
      author: { name: `A&F Deal Hunt · ${huntName}`.slice(0, 256) },
      title: text.slice(0, 256),
      description: "🏷️ **NEW PROMO**",
      color: 0x9b59b6,
      fields: [
        { name: "On", value: `${count} item${count === 1 ? "" : "s"}`, inline: true },
        { name: "Applied", value: "automatically in your bag", inline: true },
        { name: "Note", value: "Deal alerts already count it in the price you'd pay.", inline: false },
      ],
      footer: { text: "Abercrombie & Fitch Deal Hunter" },
      timestamp: new Date().toISOString(),
    }],
  }, discord, { productId: "", kind: "PROMO", name: text, buttons: alertButtons("promo", { collectionId: "", productId: "", ctx: `h${huntKey(huntName)}` }) });
}

// ── Account watcher (Discord only): coupons + your bag ───────────────────────

const ACCOUNT_ICON: Record<AccountEvent["type"], string> = {
  "NEW COUPON": "🎟️", "YOUR COUPON": "🎟️", "COUPON EXPIRING": "⏳", "BAG PRICE DROP": "📉", "BAG SOLD OUT": "⚠️", "BAG BACK IN STOCK": "✅", "COUPON UNLOCKED": "🔓",
};
const ACCOUNT_COLOR: Record<AccountEvent["type"], number> = {
  "NEW COUPON": 0x9b59b6, "YOUR COUPON": 0x9b59b6, "COUPON EXPIRING": 0xe67e22, "BAG PRICE DROP": 0x2ecc71, "BAG SOLD OUT": 0xe74c3c, "BAG BACK IN STOCK": 0x2ecc71, "COUPON UNLOCKED": 0x1abc9c,
};
const BAG_URL = "https://www.abercrombie.com/shop/us/bag";

function couponExpiryText(c: { expiresAt: number | null; expiresText: string }, now = Date.now()): string {
  if (c.expiresAt === null) return c.expiresText.replace(/^Exp:\s*/i, "") || "—";
  const when = new Date(c.expiresAt).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const ms = c.expiresAt - now;
  if (ms <= 0) return `${when} ET (expired)`;
  const left = ms < 86_400_000 ? `${Math.max(1, Math.round(ms / 3_600_000))}h left` : `${Math.floor(ms / 86_400_000)} day${ms < 2 * 86_400_000 ? "" : "s"} left`;
  return `${when} ET (${left})`;
}

export function buildAnfAccountDiscordPayload(ev: AccountEvent, opts: { username?: string; avatarUrl?: string }, now = new Date()): Record<string, unknown> {
  const fields: Array<{ name: string; value: string; inline: boolean }> = [];
  let title: string;
  let tag: string;
  let sub = "";
  let url = BAG_URL;
  let thumb: string | undefined;
  if ("coupon" in ev) {
    const c = ev.coupon;
    title = c.description || c.title;
    tag =
      ev.type === "NEW COUPON" ? "NEW COUPON" :
      ev.type === "YOUR COUPON" ? "YOUR COUPON" :
      ev.type === "COUPON EXPIRING" ? `EXPIRES ${ev.when.toUpperCase()}` : "COUPON UNLOCKED";
    fields.push(
      { name: "Discount", value: c.offer.percentOff !== undefined ? `**${c.offer.percentOff}% off**` : c.offer.amountOff !== undefined ? `**$${c.offer.amountOff} off**` : c.badge || "—", inline: true },
      { name: "Minimum", value: c.offer.minSpend !== undefined ? `$${c.offer.minSpend}` : "none", inline: true },
      { name: "Expires", value: couponExpiryText(c, now.getTime()), inline: true },
    );
    if (ev.type === "COUPON UNLOCKED") fields.push({ name: "Your bag", value: `**$${ev.subtotal.toFixed(2)}** — apply it at checkout`, inline: false });
    fields.push({ name: "Links", value: [`[Your bag](${BAG_URL})`, c.exclusionUrl ? `[Exclusions](${c.exclusionUrl})` : ""].filter(Boolean).join(" · "), inline: false });
    if (c.title && c.title !== title) sub = ` · ${c.title}`;
  } else {
    const l = ev.line;
    url = l.collectionId && l.kicId ? anfAppLink({ collectionId: l.collectionId, kicId: l.kicId, pdpUrl: BAG_URL, imageUrl: "", name: l.name }) : BAG_URL;
    thumb = l.kicId ? `https://img.abercrombie.com/is/image/anf/${l.kicId}_prod1.jpg?policy=product-large` : undefined;
    title = l.name;
    tag = ev.type === "BAG PRICE DROP" ? "PRICE DROP IN YOUR BAG" : ev.type === "BAG SOLD OUT" ? "SOLD OUT IN YOUR BAG" : "BACK IN STOCK IN YOUR BAG";
    if (l.price !== null) fields.push({ name: "Price", value: `**$${l.price.toFixed(2)}**`, inline: true });
    if (ev.type === "BAG PRICE DROP") fields.push({ name: "Was", value: `~~$${ev.was.toFixed(2)}~~`, inline: true });
    if (l.originalPrice && l.price !== null && l.price < l.originalPrice) fields.push({ name: "Off", value: `**${Math.round((1 - l.price / l.originalPrice) * 100)}%** of $${l.originalPrice}`, inline: true });
    fields.push({ name: "Size", value: [l.size, l.color].filter(Boolean).join(" · ") || "—", inline: true });
    if (l.finalSale) fields.push({ name: "Note", value: "Final sale (no returns)", inline: true });
    if (ev.type === "BAG PRICE DROP" && l.price !== null) {
      const tip = couponAdvice(l.price);
      if (tip) fields.push({ name: "Coupon", value: tip.replace(/^🎟️\s*/, ""), inline: false });
    }
    if (ev.type === "BAG SOLD OUT") fields.push({ name: "What now", value: "It can't be checked out until it's back. Add it as a watch to get a restock alert.", inline: false });
    if (ev.type === "BAG BACK IN STOCK") fields.push({ name: "What now", value: "Check out soon — being in your bag doesn't hold it.", inline: false });
    fields.push({ name: "Links", value: `[Your bag](${BAG_URL})`, inline: false });
  }
  return {
    username: (opts.username || "Abercrombie & Fitch").slice(0, 80),
    ...(opts.avatarUrl ? { avatar_url: opts.avatarUrl } : {}),
    allowed_mentions: { parse: [] },
    embeds: [{
      author: { name: "A&F · Your Account" },
      title: title.slice(0, 256),
      url,
      description: `${ACCOUNT_ICON[ev.type]} **${tag}**${sub}`,
      color: ACCOUNT_COLOR[ev.type],
      fields,
      ...productImage(thumb),
      footer: { text: "Abercrombie & Fitch Account Watch" },
      timestamp: now.toISOString(),
    }],
  };
}

export async function sendAnfAccountAlert(ev: AccountEvent, discord: DealDiscord): Promise<void> {
  await postDealToDiscord(ev.type, buildAnfAccountDiscordPayload(ev, discord), discord, { productId: "", kind: ev.type, name: ev.type, buttons: alertButtons("account") });
  stats.alert("ACCOUNT");
}

// Monitor-health notices (blocked / recovered / watched item missing), so a monitor
// that silently stopped seeing the site never looks like "still sold out".
export async function sendAnfHealthAlert(title: string, body: string): Promise<void> {
  await publishJson({ title, message: body, priority: 3, tags: ["warning"] });
  console.log(`[anf][HEALTH SENT] ${title}`);
}
