import { buildPlainCartUrl, buildPrefilledCartUrl } from "./cartLinks";
import type { CartLinksConfig, CheckoutDetails, VariantState } from "./types";
import type { AnfCartResult, AnfColorway, AnfSku } from "./anf/types";
import { telLink, type AnfStoreStock } from "./anf/stores";
import { stats } from "./anf/stats";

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

// Embed layout from the owner's template (2026-11-28): author, product title linking to the
// product, thumbnail, Online Stock / Instore Stock / Sizes in Stock, footer + timestamp.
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
        ...(colorway.imageUrl ? { thumbnail: { url: colorway.imageUrl } } : {}),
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
export async function postDiscord(webhookUrl: string, payload: unknown): Promise<void> {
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
    if (res.ok) return;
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

export function discordWebhookFor(label: string, env = process.env): string | undefined {
  return env[`DISCORD_WEBHOOK_${label}`];
}

const goneWebhookWarned = new Set<string>();

async function sendAnfDiscord(
  colorway: AnfColorway, skus: AnfSku[], kind: AnfAlertKind, stores: AnfStoreStock[] | undefined, d: AnfDiscordOptions, titlePrefix = ""
): Promise<void> {
  const payload = buildAnfDiscordPayload(colorway, skus, kind, stores, d, new Date(), titlePrefix);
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
        await postDiscord(hook, payload);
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
}

export async function sendAnfRestockAlert(
  colorway: AnfColorway,
  skus: AnfSku[],
  isFirstSighting: AnfAlertKind | boolean,
  titlePrefix = "",
  stores?: AnfStoreStock[],
  discord?: AnfDiscordOptions,
  cart?: AnfCartResult // ntfy only — your bag is personal; Discord channels may be shared
): Promise<void> {
  const msg = buildAnfRestockMessage(colorway, skus, isFirstSighting, titlePrefix, stores, cart);
  await publishJson(msg); // primary channel — throws so the monitor retries on the next check
  stats.alert(typeof isFirstSighting === "boolean" ? (isFirstSighting ? "IN STOCK" : "RESTOCK") : isFirstSighting);
  console.log(`[anf][SENT] ${msg.title} — ${skus.map(anfSizeName).join(", ")}`);
  if (discord?.labels.length) {
    const kind: AnfAlertKind = typeof isFirstSighting === "boolean" ? (isFirstSighting ? "IN STOCK" : "RESTOCK") : isFirstSighting;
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

export async function sendAnfStockChangeAlert(colorway: AnfColorway, changes: AnfStockChange[], allSkus: AnfSku[], discord?: AnfDiscordOptions): Promise<void> {
  const msg = buildAnfStockChangeMessage(colorway, changes, allSkus);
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

// ── Deal hunter ──────────────────────────────────────────────────────────────
//
//   💸 PRICE DROP · Essential Short — $11.02
//   78% off $50 · clearance $12.97 + extra 15% off in bag · was $14.97 · lowest yet
//   Your size: L Regular ×23
// Several deals from one scan go in one push (best first); a possible price error is loud.
export interface AnfDealItem {
  kind: "PRICE ERROR" | "PRICE DROP" | "NEW DEAL" | "DEAL";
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
}

const DEALS_PER_PUSH = 8; // ntfy messages stay readable (and under its 4 KB limit)
const dealMoney = (n: number) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;
const DEAL_ICON: Record<AnfDealItem["kind"], string> = { "PRICE ERROR": "🚨", "PRICE DROP": "📉", "NEW DEAL": "🆕", DEAL: "💸" };
const DEAL_COLOR: Record<AnfDealItem["kind"], number> = { "PRICE ERROR": 0xe74c3c, "PRICE DROP": 0x2ecc71, "NEW DEAL": 0x1abc9c, DEAL: 0xf1c40f };

export function describeDeal(d: AnfDealItem): string[] {
  const off = d.original && d.pct ? `${d.pct}% off ${dealMoney(d.original)}` : "";
  return [
    [off, d.how, d.was !== null ? `was ${dealMoney(d.was)}` : "", d.lowest ? "lowest yet" : ""].filter(Boolean).join(" · "),
    `In stock: ${d.sizes.join(", ")}`,
  ];
}

const dealAppLink = (d: AnfDealItem) => anfAppLink({ collectionId: d.collectionId, kicId: d.kicId, pdpUrl: d.pdpUrl, imageUrl: d.imageUrl, name: d.name });

export function buildAnfDealMessage(huntName: string, deals: AnfDealItem[], firstScan = false): Omit<NtfyJsonMessage, "topic"> {
  const top = deals[0];
  const error = deals.some((d) => d.kind === "PRICE ERROR");
  const title = firstScan
    ? `💸 Deal hunt on · ${huntName}: best ${deals.length} right now`
    : deals.length === 1
      ? `${DEAL_ICON[top.kind]} ${top.kind === "PRICE ERROR" ? "POSSIBLE PRICE ERROR" : top.kind} · ${top.name} — ${dealMoney(top.price)}`
      : `${error ? "🚨" : "💸"} ${deals.length} deals · ${huntName}${error ? " (incl. a possible price error)" : ""}`;
  const lines =
    deals.length === 1
      ? [titleCase(top.color), ...describeDeal(top)].filter(Boolean)
      : [
          ...deals.slice(0, DEALS_PER_PUSH).flatMap((d) => [`${DEAL_ICON[d.kind]} ${d.name}${d.color ? ` (${titleCase(d.color)})` : ""} — ${dealMoney(d.price)}`, ...describeDeal(d).map((l) => `   ${l}`)]),
          ...(deals.length > DEALS_PER_PUSH ? [`…and ${deals.length - DEALS_PER_PUSH} more`] : []),
        ];
  const link = dealAppLink(top);
  const msg: Omit<NtfyJsonMessage, "topic"> = {
    title,
    message: [...lines, ...(top.kind === "PRICE ERROR" ? ["", "Price errors get fixed (or orders cancelled) fast — check out right away if you want it."] : [])].join("\n"),
    priority: error ? 5 : firstScan ? 3 : 4,
    tags: [error ? "rotating_light" : "moneybag"],
    click: link,
    actions: [
      { action: "view", label: deals.length === 1 ? "A&F App" : "Top deal in app", url: link },
      { action: "view", label: "View Product", url: top.pdpUrl.replace(/^https:/, "http:") },
    ],
  };
  if (top.imageUrl) {
    msg.attach = top.imageUrl;
    msg.filename = `${slugify(top.name)}.jpg`;
  }
  return msg;
}

export function buildAnfDealDiscordPayload(huntName: string, deals: AnfDealItem[], opts: { username?: string; avatarUrl?: string }, now = new Date()): Record<string, unknown> {
  return {
    username: (opts.username || "Abercrombie & Fitch").slice(0, 80),
    ...(opts.avatarUrl ? { avatar_url: opts.avatarUrl } : {}),
    allowed_mentions: { parse: [] },
    embeds: deals.slice(0, 10).map((d) => ({
      author: { name: `A&F deal hunt · ${huntName}`.slice(0, 256) },
      title: `${DEAL_ICON[d.kind]} ${d.name} — ${dealMoney(d.price)}`.slice(0, 256),
      url: dealAppLink(d),
      description: [`**${d.kind === "PRICE ERROR" ? "POSSIBLE PRICE ERROR" : d.kind}**${d.color ? ` · ${titleCase(d.color)}` : ""}`, ...describeDeal(d)].join("\n").slice(0, 4096),
      color: DEAL_COLOR[d.kind],
      ...(d.imageUrl ? { thumbnail: { url: d.imageUrl } } : {}),
      footer: { text: `Abercrombie & Fitch Deal Hunter${d.kicId ? ` · #${d.kicId.replace(/^KIC_/, "")}` : ""}` },
      timestamp: now.toISOString(),
    })),
  };
}

export async function sendAnfDealAlert(
  huntName: string,
  deals: AnfDealItem[],
  firstScan: boolean,
  discord?: { labels: string[]; username?: string; avatarUrl?: string }
): Promise<void> {
  const msg = buildAnfDealMessage(huntName, deals, firstScan);
  await publishJson(msg); // throws → the deal isn't marked as sent and the next scan retries
  stats.alert("DEAL");
  console.log(`[anf][SENT] ${msg.title} — ${deals.map((d) => `${d.name} ${dealMoney(d.price)}`).join(", ")}`);
  if (!discord?.labels.length) return;
  const payload = buildAnfDealDiscordPayload(huntName, deals, discord);
  void Promise.all(
    discord.labels.map(async (label) => {
      const hook = discordWebhookFor(label);
      if (!hook) return console.error(`[anf][ERROR] DISCORD_WEBHOOK_${label} is not set — deal alerts for it are skipped`);
      try {
        await postDiscord(hook, payload);
        console.log(`[anf][DISCORD SENT] ${label} — ${deals.length} deal(s)`);
      } catch (err) {
        console.error(`[anf][ERROR] Discord ${label} failed: ${(err as Error).message}`);
      }
    })
  );
}

// Monitor-health notices (blocked / recovered / watched item missing), so a monitor
// that silently stopped seeing the site never looks like "still sold out".
export async function sendAnfHealthAlert(title: string, body: string): Promise<void> {
  await publishJson({ title, message: body, priority: 3, tags: ["warning"] });
  console.log(`[anf][HEALTH SENT] ${title}`);
}
