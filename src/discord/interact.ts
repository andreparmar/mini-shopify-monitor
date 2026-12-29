// Shared plumbing for every button and command: who may use it, how a reply goes back to
// Discord within its 3-second limit, and turning any failure into a clear message.

import { discord } from "./rest";

export const EPHEMERAL = 64;
export const T = { PONG: 1, MESSAGE: 4, DEFER_MESSAGE: 5, DEFER_UPDATE: 6, UPDATE: 7, AUTOCOMPLETE: 8, MODAL: 9 } as const;

export interface Interaction {
  id: string;
  application_id: string;
  type: number; // 1 ping, 2 command, 3 component, 4 autocomplete, 5 modal submit
  token: string;
  data?: any;
  guild_id?: string;
  channel_id?: string;
  channel?: { id: string; name?: string };
  member?: { user: { id: string; username?: string } };
  user?: { id: string; username?: string };
  message?: any;
}

// What a handler wants to happen:
//  now    — answer right away (cheap things, modals, autocomplete)
//  defer  — say "thinking…" within 3 s, do the work (A&F calls), then show the result.
//           "update" edits the message the button is on; "ephemeral" replies only to you.
export type Out =
  | { now: { type: number; data?: any } }
  | { defer: "update" | "ephemeral" | "public"; run: () => Promise<Done> };

export interface Done {
  message?: any; // new content for the deferred message (the post, or the private reply)
  followup?: any; // an extra private reply (e.g. after updating a post)
  file?: { name: string; content: string }; // attached to `message`
}

export const reply = (data: any, ephemeral = true): Out => ({ now: { type: T.MESSAGE, data: { ...data, ...(ephemeral ? { flags: EPHEMERAL } : {}), allowed_mentions: { parse: [] } } } });
export const say = (content: string): Out => reply({ content });
export const privately = (run: () => Promise<Done>): Out => ({ defer: "ephemeral", run });
export const onPost = (run: () => Promise<Done>): Out => ({ defer: "update", run });

export const userOf = (i: Interaction) => i.member?.user ?? i.user;

// PATCH @original, riding out the moment before Discord has registered our deferred answer.
async function editOriginal(i: Interaction, req: { body?: any; form?: FormData }): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await discord(`/webhooks/${i.application_id}/${i.token}/messages/@original`, { method: "PATCH", auth: false, ...req });
      return;
    } catch (err) {
      if ((err as { status?: number }).status !== 404 || attempt >= 3) throw err;
      await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
    }
  }
}

// The original "thinking…" message → the result.
export async function finish(i: Interaction, done: Done, mode: "update" | "ephemeral" | "public"): Promise<void> {
  if (done.message && done.file) {
    const form = new FormData();
    form.append("payload_json", JSON.stringify({ allowed_mentions: { parse: [] }, ...done.message, attachments: [{ id: 0, filename: done.file.name }] }));
    form.append("files[0]", new Blob([done.file.content], { type: "application/json" }), done.file.name);
    await editOriginal(i, { form });
  } else if (done.message) {
    await editOriginal(i, { body: { allowed_mentions: { parse: [] }, ...done.message } });
  } else if (mode !== "update") {
    await editOriginal(i, { body: { content: "Done." } });
  }
  if (done.followup) await followup(i, done.followup);
}

export async function followup(i: Interaction, data: any, ephemeral = true): Promise<void> {
  await discord(`/webhooks/${i.application_id}/${i.token}`, { method: "POST", auth: false, body: { allowed_mentions: { parse: [] }, ...data, ...(ephemeral ? { flags: EPHEMERAL } : {}) } });
}

// A plain-English error for you (never a stack trace; never a secret).
export function problem(err: unknown): string {
  const msg = (err as Error)?.message ?? String(err);
  return `⚠️ ${msg.replace(/https:\/\/discord\.com\/api\/webhooks\/\S+/g, "(webhook)").slice(0, 1800)}`;
}

// Option values from a slash command (incl. subcommands): { name: value }.
export function optionsOf(i: Interaction): { sub: string[]; opts: Record<string, any>; focused?: string } {
  const sub: string[] = [];
  const opts: Record<string, any> = {};
  let focused: string | undefined;
  let list = i.data?.options ?? [];
  for (;;) {
    const group = list.find((o: any) => o.type === 1 || o.type === 2);
    if (!group) break;
    sub.push(group.name);
    list = group.options ?? [];
  }
  for (const o of list) {
    opts[o.name] = o.value;
    if (o.focused) focused = o.name;
  }
  return { sub, opts, focused };
}

// "2h", "30m", "1d", "until tomorrow", "forever" → ms (null = forever).
export function parseDuration(s: string | undefined, fallbackMs: number | null): number | null {
  if (s === undefined || s === null || String(s).trim() === "") return fallbackMs;
  const t = String(s).trim().toLowerCase();
  if (/^(forever|always|off|never|indefinitely|until i (un)?mute)$/.test(t)) return null;
  const m = /^(\d+(?:\.\d+)?)\s*(m|min|mins|minutes?|h|hr|hrs|hours?|d|days?|w|weeks?)$/.exec(t);
  if (!m) throw new Error(`"${s}" isn't a duration — try 30m, 2h, 1d or forever`);
  const n = Number(m[1]);
  const unit = m[2][0];
  return Math.round(n * (unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : unit === "d" ? 86_400_000 : 7 * 86_400_000));
}

export function durationText(ms: number | null): string {
  if (ms === null) return "until you unmute it";
  const h = ms / 3_600_000;
  return h < 1 ? `${Math.round(ms / 60_000)} min` : h < 48 ? `${+h.toFixed(1)} h` : `${Math.round(h / 24)} days`;
}
