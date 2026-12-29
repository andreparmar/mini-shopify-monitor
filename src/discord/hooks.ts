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

// For tests.
export function setActiveHooksForTest(list: HookRec[]): void {
  active.clear();
  for (const h of list) active.set(h.label, h);
}
