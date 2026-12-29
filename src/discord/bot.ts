// Starts the Discord side of the monitor:
//   1. the web server (always — health check + cli.py settings sync)
//   2. with DISCORD_BOT_TOKEN set: learns the bot's key + owner from Discord, sets up the
//      bot's own webhook in each alert channel (so alerts carry buttons), registers the slash
//      commands, and points Discord's Interactions URL at this server.
// Each step that fails leaves alerts working exactly as before (plain webhooks) and says why.

import crypto from "crypto";
import { safeHealthAlert } from "../anf/monitor";
import { onBeforeRestart } from "../settings";
import type { MonitorConfig } from "../types";
import { COMMANDS } from "./commands";
import { appHookFor, guildIds, loadBotState, saveBotState, setAppId, setupHooks } from "./hooks";
import { onConfigChange } from "../liveconfig";
import { flushPosts } from "./posts";
import { appIdFromToken, botToken, discord } from "./rest";
import { runtime, startServer } from "./server";
import { publicKeyFromHex } from "./verify";

export function labelsInUse(config: MonitorConfig): string[] {
  const a = config.anf;
  if (!a) return [];
  return [...new Set([...a.watches.flatMap((w) => w.discord ?? []), ...(a.deals ?? []).flatMap((h) => h.discord ?? []), ...(a.report?.discord ?? []), ...(a.accountAlerts?.discord ?? [])])];
}

export function interactionsUrl(env = process.env): string | null {
  if (env.DISCORD_INTERACTIONS_URL) return env.DISCORD_INTERACTIONS_URL;
  return env.FLY_APP_NAME ? `https://${env.FLY_APP_NAME}.fly.dev/interactions` : null;
}

export const commandsHash = () => crypto.createHash("sha256").update(JSON.stringify(COMMANDS)).digest("hex").slice(0, 16);

export const botStatus = { on: false, why: "starting", buttons: 0, labels: 0 };

export async function startDiscordBot(config: MonitorConfig): Promise<void> {
  startServer();
  onBeforeRestart(flushPosts);
  process.once("SIGINT", () => {
    flushPosts();
    process.exit(0);
  });

  const token = botToken();
  if (!token) {
    botStatus.why = "DISCORD_BOT_TOKEN not set";
    console.log("[discord] bot off (no DISCORD_BOT_TOKEN) — alerts post through your webhooks, without buttons. Set it up in cli.py → Discord channels → Discord bot.");
    return;
  }
  let app: { id: string; verify_key: string; owner?: { id: string }; team?: { owner_user_id?: string; members?: Array<{ user: { id: string } }> } | null; interactions_endpoint_url?: string | null; name?: string };
  try {
    app = await discord("/applications/@me");
  } catch (err) {
    botStatus.why = (err as Error).message;
    console.error(`[discord] bot off — couldn't sign in to Discord: ${(err as Error).message}`);
    await safeHealthAlert("Discord bot is off", `It couldn't sign in to Discord (${(err as Error).message.slice(0, 200)}). Alerts still go out, without buttons. Check DISCORD_BOT_TOKEN in cli.py → Discord channels → Discord bot.`);
    return;
  }
  if (appIdFromToken(token) && appIdFromToken(token) !== app.id) console.warn("[discord] token/app id mismatch — continuing with Discord's answer");

  runtime.key = publicKeyFromHex(app.verify_key);
  setAppId(app.id);
  runtime.allowed = new Set(
    [app.owner?.id, app.team?.owner_user_id, ...(app.team?.members ?? []).map((m) => m.user.id), ...String(process.env.DISCORD_ALLOWED_USER_IDS ?? "").split(/[,\s]+/)].filter((x): x is string => !!x && /^\d+$/.test(x))
  );

  // 1. The bot's own webhook per alert channel → buttons.
  const savedManaged = Object.values(loadBotState().hooks ?? {}).filter((h) => h.managed).map((h) => h.label);
  const labels = [...new Set([...labelsInUse(config), ...savedManaged])];
  const hooks = await setupHooks(app.id, labels);
  botStatus.labels = labels.length;
  botStatus.buttons = hooks.ok.length;
  for (const [label, why] of hooks.failed) console.error(`[discord] ${label}: no buttons — ${why}`);
  if (hooks.failed.length) {
    await safeHealthAlert("Discord buttons off for some channels", `${hooks.failed.map(([l, w]) => `${l}: ${w}`).join("\n").slice(0, 900)}\nAlerts there still post, without buttons.`);
  }
  console.log(`[discord] bot "${app.name ?? app.id}" — buttons on in ${hooks.ok.length}/${labels.length} channel(s)${hooks.ok.length ? ` (${hooks.ok.join(", ")})` : ""}`);

  // A channel that starts being used later (a new watch/hunt channel) gets its buttons then.
  onConfigChange((next) => {
    const missing = labelsInUse(next).filter((l) => !appHookFor(l));
    if (!missing.length) return;
    void setupHooks(app.id, missing).then((r) => {
      if (r.ok.length) console.log(`[discord] buttons on for new channel(s): ${r.ok.join(", ")}`);
      for (const [l, why] of r.failed) console.error(`[discord] ${l}: no buttons — ${why}`);
    });
  });

  // 2. Slash commands in each server the alerts go to (instant), only when they changed.
  const st = loadBotState();
  st.commands ??= {};
  const hash = commandsHash();
  for (const g of guildIds()) {
    if (st.commands[g] === hash) continue;
    try {
      await discord(`/applications/${app.id}/guilds/${g}/commands`, { method: "PUT", body: COMMANDS });
      st.commands[g] = hash;
      console.log(`[discord] slash commands registered in server ${g}`);
    } catch (err) {
      console.error(`[discord] couldn't register slash commands in server ${g}: ${(err as Error).message} — re-invite the bot with the applications.commands scope (cli.py shows the link)`);
    }
  }
  saveBotState(st);

  // 3. Discord sends clicks to this server. Setting the URL makes Discord ping it right away
  // (signed), so the server must already be answering — it is (step 0).
  const want = interactionsUrl();
  if (!want) {
    console.log("[discord] not on Fly — leaving the Interactions URL alone (buttons answer on the server only)");
  } else if (app.interactions_endpoint_url !== want) {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 4; attempt++) {
      await new Promise((r) => setTimeout(r, 4000 * (attempt + 1)));
      try {
        await discord("/applications/@me", { method: "PATCH", body: { interactions_endpoint_url: want } });
        console.log(`[discord] Interactions URL set → ${want}`);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        console.warn(`[discord] setting the Interactions URL failed (try ${attempt + 1}): ${(err as Error).message.slice(0, 200)}`);
      }
    }
    if (lastErr) await safeHealthAlert("Discord buttons can't reach the server", `Discord wouldn't accept ${want} as the bot's Interactions URL (${(lastErr as Error).message.slice(0, 200)}). Alerts still post; clicking buttons will fail until this is fixed.`);
  }
  botStatus.on = true;
  botStatus.why = "";
}
