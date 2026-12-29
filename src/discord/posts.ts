// Posts that keep themselves current. Every alert sent to Discord is remembered by product
// (which webhook, which message). When the monitor later sees that product sell out in your
// size, come back, or go back up in price, it edits those posts in place:
//   ⛔ SOLD OUT in your size · 2:14 PM · lasted 23 min
// so a channel never shows a dead deal as if it were live. Works for posts made through any
// webhook (a webhook can always edit its own messages), with or without the bot.

import { loadState, saveState } from "../state";
import { discord } from "./rest";

const NAME = "discord-posts";
const KEEP_MS = 14 * 24 * 60 * 60_000;
const EDIT_GAP_MS = 1100;

export interface PostRef {
  hook: string; // webhook URL that sent it (the volume is private; never logged)
  messageId: string;
  channelId: string;
  kind: string; // "RESTOCK", "PRICE DROP", …
  at: number;
  name: string;
  collectionId?: string;
  status?: "soldout" | "back" | "priceup";
}

type Registry = Record<string, PostRef[]>; // productId →
let reg: Registry | null = null;
let saveTimer: NodeJS.Timeout | null = null;

function load(): Registry {
  if (!reg) reg = loadState<Registry>(NAME);
  return reg;
}
function saveSoon(): void {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    flushPosts();
  }, 5_000);
  saveTimer.unref();
}
export function flushPosts(): void {
  if (reg) saveState(NAME, reg);
}

export function registerPost(productId: string, ref: PostRef): void {
  if (!productId || !ref.messageId) return;
  const r = load();
  const now = Date.now();
  r[productId] = [...(r[productId] ?? []).filter((p) => now - p.at < KEEP_MS), ref].slice(-6);
  // Prune other products now and then.
  if (Math.random() < 0.05) for (const [k, list] of Object.entries(r)) if (!list.some((p) => now - p.at < KEEP_MS)) delete r[k];
  saveSoon();
}

export function postsFor(productId: string): PostRef[] {
  return load()[productId] ?? [];
}

export function findPost(messageId: string): { productId: string; ref: PostRef } | null {
  for (const [productId, list] of Object.entries(load())) {
    const ref = list.find((p) => p.messageId === messageId);
    if (ref) return { productId, ref };
  }
  return null;
}

export function forgetPost(messageId: string): void {
  const r = load();
  for (const [k, list] of Object.entries(r)) r[k] = list.filter((p) => p.messageId !== messageId);
  saveSoon();
}

export function recentPosts(limit = 50): Array<{ productId: string; ref: PostRef }> {
  return Object.entries(load())
    .flatMap(([productId, list]) => list.map((ref) => ({ productId, ref })))
    .sort((a, b) => b.ref.at - a.ref.at)
    .slice(0, limit);
}

// ── Status lines on a post ───────────────────────────────────────────────────

const STATUS_LINE = /^(⛔|🔁|⚠️) \*\*(SOLD OUT|BACK|PRICE UP)/;

export function lastedText(ms: number): string {
  const m = Math.round(ms / 60_000);
  if (m < 1) return "under a minute";
  if (m < 90) return `${m} min`;
  const h = ms / 3_600_000;
  return h < 48 ? `${h.toFixed(h < 10 ? 1 : 0)} h` : `${Math.round(h / 24)} days`;
}

export function withStatus(embed: any, line: string | null, color?: number): any {
  const desc = String(embed?.description ?? "").split("\n").filter((l) => !STATUS_LINE.test(l));
  return { ...embed, description: [...(line ? [line] : []), ...desc].join("\n").slice(0, 4096), ...(color !== undefined ? { color } : {}) };
}

export const SOLD_OUT_COLOR = 0x95a5a6;

// Disables (or re-enables) the "Add to bag" button on a sold-out post.
export function withBagButton(components: any[] | undefined, enabled: boolean): any[] | undefined {
  if (!Array.isArray(components)) return components;
  return components.map((r) => ({
    ...r,
    components: (r.components ?? []).map((b: any) => (String(b.custom_id ?? "").startsWith("ab|") ? { ...b, disabled: !enabled } : b)),
  }));
}

// Keeps the embed's original color so "back" can restore it.
const originalColor = new Map<string, number>();

type Change = { type: "soldout" } | { type: "back" } | { type: "priceup"; price: string };

let queue: Promise<void> = Promise.resolve();

export function markPosts(productId: string, change: Change, now = Date.now()): void {
  const targets = postsFor(productId).filter((p) => now - p.at < KEEP_MS && p.status !== change.type && !(change.type === "back" && !p.status));
  for (const p of targets) {
    queue = queue.then(() => editPost(p, change, now)).then(() => new Promise((r) => setTimeout(r, EDIT_GAP_MS)));
  }
}

async function editPost(p: PostRef, change: Change, now: number): Promise<void> {
  try {
    const msg = await discord<any>(`${p.hook}/messages/${p.messageId}`, { auth: false });
    const embed = msg?.embeds?.[0];
    if (!embed) return;
    if (!originalColor.has(p.messageId) && embed.color !== SOLD_OUT_COLOR) originalColor.set(p.messageId, embed.color);
    const t = `<t:${Math.floor(now / 1000)}:t>`;
    let next: any;
    let components = msg.components;
    if (change.type === "soldout") {
      next = withStatus(embed, `⛔ **SOLD OUT in your size** · ${t} · lasted ${lastedText(now - p.at)}`, SOLD_OUT_COLOR);
      components = withBagButton(components, false);
    } else if (change.type === "back") {
      next = withStatus(embed, `🔁 **BACK in your size** · ${t}`, originalColor.get(p.messageId) ?? 0x00b894);
      components = withBagButton(components, true);
    } else {
      next = withStatus(embed, `⚠️ **PRICE UP** — now ${change.price} · ${t}`, SOLD_OUT_COLOR);
    }
    await discord(`${p.hook}/messages/${p.messageId}`, { method: "PATCH", auth: false, body: { embeds: [next, ...(msg.embeds.slice(1) ?? [])], ...(components ? { components } : {}) } });
    p.status = change.type;
    saveSoon();
    console.log(`[discord][posts] marked "${p.name}" ${change.type}`);
  } catch (err) {
    const status = (err as { status?: number }).status;
    if (status === 404) {
      forgetPost(p.messageId); // deleted in Discord
      return;
    }
    console.warn(`[discord][posts] couldn't update "${p.name}": ${(err as Error).message.slice(0, 200)}`);
  }
}
