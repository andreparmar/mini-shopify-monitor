// Buttons on alerts need the message to come from a webhook OWNED by the bot's application
// (Discord ignores buttons on ordinary webhooks). So for every channel you already post to
// (DISCORD_WEBHOOK_<LABEL>), the bot finds — or creates once — its own webhook in that same
// channel, and alerts go out through it with the same name and avatar as before.
//
// If anything here fails, that label keeps using your original webhook: alerts never stop,
// they just arrive without buttons (and the reason is logged + sent to your phone once).

import { loadState, saveState } from "../state";
import { discord, DiscordApiError } from "./rest";

const STATE = "discord-bot";
const HOOK_NAME = "A&F Monitor";

export interface HookRec {
  label: string;
  channelId: string;
  guildId: string;
  id: string;
  token: string;
  managed?: boolean; // a channel added from Discord (/channel add): no DISCORD_WEBHOOK_ secret needed
  channelName?: string;
}

interface BotState {
  hooks?: Record<string, HookRec>;
  commands?: Record<string, string>; // guildId → hash of the registered command set
}

const active = new Map<string, HookRec>(); // label → the bot's webhook in that channel

export function loadBotState(): BotState {
  return loadState<BotState>(STATE);
}
export function saveBotState(s: BotState): void {
  saveState(STATE, s);
}

export const hookUrl = (h: Pick<HookRec, "id" | "token">) => `https://discord.com/api/webhooks/${h.id}/${h.token}`;

// The bot's webhook URL for a label, when the bot is up (else undefined → original webhook).
export function appHookFor(label: string): string | undefined {
  const h = active.get(label);
  return h ? hookUrl(h) : undefined;
}

export function activeHooks(): HookRec[] {
  return [...active.values()];
}

export function labelsForChannel(channelId: string): string[] {
  return [...active.values()].filter((h) => h.channelId === channelId).map((h) => h.label);
}

export function guildIds(): string[] {
  return [...new Set([...active.values()].map((h) => h.guildId))];
}

// Hook ids we own (a message from one of these came from the monitor).
export function isOurHook(webhookId: string | undefined): boolean {
  return !!webhookId && [...active.values()].some((h) => h.id === webhookId);
}

export async function setupHooks(appId: string, labels: string[], env = process.env): Promise<{ ok: string[]; failed: Array<[string, string]> }> {
  const st = loadBotState();
  st.hooks ??= {};
  const ok: string[] = [];
  const failed: Array<[string, string]> = [];
  const byChannel = new Map<string, HookRec>(); // reuse one bot webhook per channel
  for (const label of labels) {
    const original = env[`DISCORD_WEBHOOK_${label}`];
    const saved = st.hooks[label];
    if (!original && saved?.managed) {
      // A channel added from Discord: its webhook is the bot's own, kept on the volume.
      try {
        await discord(hookUrl(saved), { auth: false });
        active.set(label, saved);
        byChannel.set(saved.channelId, saved);
        ok.push(label);
      } catch (err) {
        failed.push([label, `the bot's webhook for #${saved.channelName ?? saved.channelId} is gone (${(err as Error).message.slice(0, 120)}) — add the channel again with /channel add`]);
      }
      continue;
    }
    if (!original) {
      failed.push([label, `DISCORD_WEBHOOK_${label} isn't set`]);
      continue;
    }
    try {
      const info = await discord<{ channel_id: string; guild_id: string }>(original, { auth: false });
      if (!info?.channel_id || !info.guild_id) throw new Error("Discord didn't say which channel this webhook posts to");
      let rec: HookRec | undefined = byChannel.get(info.channel_id);
      const cached = st.hooks[label];
      if (!rec && cached && cached.channelId === info.channel_id) {
        try {
          await discord(hookUrl(cached), { auth: false }); // still exists?
          rec = { ...cached, label };
        } catch (err) {
          if (!(err instanceof DiscordApiError) || ![401, 403, 404].includes(err.status)) throw err;
        }
      }
      if (!rec) {
        const existing = await discord<Array<{ id: string; token?: string; application_id?: string | null }>>(`/channels/${info.channel_id}/webhooks`);
        const mine = existing.find((w) => w.application_id === appId && w.token);
        const made = mine ?? (await discord<{ id: string; token: string }>(`/channels/${info.channel_id}/webhooks`, { method: "POST", body: { name: HOOK_NAME } }));
        rec = { label, channelId: info.channel_id, guildId: info.guild_id, id: made.id, token: made.token! };
      }
      rec = { ...rec, label };
      byChannel.set(rec.channelId, rec);
      st.hooks[label] = rec;
      active.set(label, rec);
      ok.push(label);
    } catch (err) {
      const msg = (err as Error).message;
      const hint = err instanceof DiscordApiError && err.status === 403 ? " — the bot needs the Manage Webhooks permission in that channel (re-invite it with the link from cli.py)" : "";
      failed.push([label, `${msg}${hint}`]);
    }
  }
  saveBotState(st);
  return { ok, failed };
}

// ── Channels added from Discord ──────────────────────────────────────────────

let appId: string | null = null;
export function setAppId(id: string): void {
  appId = id;
}

export function labelFromName(name: string): string {
  const l = name.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40);
  return l || "CHANNEL";
}

// The label for a channel: the one already posting there, or a new one (the bot makes its
// own webhook in that channel). Needs the Manage Webhooks permission there.
export async function labelForChannel(channelId: string, channelName: string, guildId: string, wanted?: string): Promise<{ label: string; created: boolean }> {
  const existing = [...active.values()].find((h) => h.channelId === channelId);
  if (existing && !wanted) return { label: existing.label, created: false };
  if (!appId) throw new Error("the Discord bot isn't set up yet");
  let label = labelFromName(wanted || channelName);
  if (active.has(label) && active.get(label)!.channelId !== channelId) label = `${label}_${channelId.slice(-4)}`;
  const hooks = await discord<Array<{ id: string; token?: string; application_id?: string | null }>>(`/channels/${channelId}/webhooks`);
  const mine = hooks.find((w) => w.application_id === appId && w.token);
  const made = mine ?? (await discord<{ id: string; token: string }>(`/channels/${channelId}/webhooks`, { method: "POST", body: { name: HOOK_NAME } }));
  const rec: HookRec = { label, channelId, guildId, id: made.id, token: made.token!, managed: true, channelName };
  const st = loadBotState();
  st.hooks = { ...(st.hooks ?? {}), [label]: rec };
  saveBotState(st);
  active.set(label, rec);
  return { label, created: true };
}

// Forgets a channel added from Discord (and deletes the bot's webhook there if nothing else uses it).
export async function forgetChannel(label: string): Promise<void> {
  const rec = active.get(label);
  const st = loadBotState();
  active.delete(label);
  if (st.hooks) delete st.hooks[label];
  saveBotState(st);
  if (rec?.managed && ![...active.values()].some((h) => h.id === rec.id)) {
    await discord(`/webhooks/${rec.id}/${rec.token}`, { method: "DELETE", auth: false }).catch(() => undefined);
  }
}

// For tests.
export function setActiveHooksForTest(list: HookRec[]): void {
  active.clear();
  for (const h of list) active.set(h.label, h);
}
