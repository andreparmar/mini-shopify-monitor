"""Discord channels: what exists, where (this Mac / the server), what uses each one — and the
Discord bot (buttons on every alert + slash commands)."""
import base64
import json
import re
import urllib.error
import urllib.request

from . import ui
from .anf_common import add_discord_webhook, anf_config, saved_discord_labels, test_discord_webhook
from .store import fly_secret_names, load_config, read_env_file, save_config, sync_env_to_server, unset_server_secrets, write_env_file

def channel_uses(config):
    """channel name → list of what sends to it."""
    anf = anf_config(config)
    uses = {}
    def add(label, what):
        uses.setdefault(label, []).append(what)
    for w in anf["watches"]:
        for l in w.get("discord", []):
            add(l, f"watch: {w['name']}")
    for h in anf.get("deals", []):
        for l in h.get("discord", []):
            add(l, f"deals: {h['name']}")
    for l in (anf.get("accountAlerts") or {}).get("discord", []):
        add(l, "coupons + bag")
    for l in (anf.get("report") or {}).get("discord", []):
        add(l, "health snapshot")
    return uses

def bot_style(config):
    anf = anf_config(config)
    name = ui.ask("Bot name shown in Discord:", default=anf.get("discordUsername", "Abercrombie & Fitch"))
    if name is None:
        return
    ui.hint("Use a PERMANENT image link (Discord attachment links expire after ~1 day).")
    avatar = ui.ask("Bot avatar image URL (blank = Discord default):", default=anf.get("discordAvatarUrl", ""))
    if avatar is None:
        return
    anf["discordUsername"] = name.strip() or "Abercrombie & Fitch"
    if avatar.strip():
        if "cdn.discordapp.com/attachments/" in avatar and "ex=" in avatar:
            ui.warn("That's an expiring Discord attachment link — the avatar will break once it expires.")
        anf["discordAvatarUrl"] = avatar.strip()
    else:
        anf.pop("discordAvatarUrl", None)
    save_config(config)

def snapshot_settings(config):
    anf = anf_config(config)
    cur = anf.get("report") or {}
    ui.hint("A health + stock snapshot posted to Discord at set times (e.g. 09:00 and 21:00).")
    if cur and not ui.confirm("Keep the snapshot on?", default=True):
        anf.pop("report", None)
        save_config(config)
        return
    times = ui.ask("Times (24h, comma-separated):", default=", ".join(cur.get("times", ["09:00", "21:00"])))
    if times is None:
        return
    labels = saved_discord_labels()
    if not labels:
        ui.err("Add a Discord channel first.")
        return
    picked = ui.checkbox("Post it to:", [(l, l, l in cur.get("discord", [])) for l in labels])
    if not picked:
        return
    anf["report"] = {"times": [t.strip() for t in times.split(",") if t.strip()], "timezone": cur.get("timezone", "America/New_York"), "discord": picked}
    save_config(config)

# View Channel, Send Messages, Embed Links, Attach Files, Read History, Mention Everyone, Manage Webhooks
BOT_PERMISSIONS = 1024 | 2048 | 16384 | 32768 | 65536 | 131072 | 536870912

def bot_app_id(token):
    try:
        part = token.split(".")[0]
        app_id = base64.b64decode(part + "=" * (-len(part) % 4)).decode()
        return app_id if re.fullmatch(r"\d{15,25}", app_id) else None
    except Exception:
        return None

def invite_link(app_id):
    return f"https://discord.com/oauth2/authorize?client_id={app_id}&scope=bot%20applications.commands&permissions={BOT_PERMISSIONS}"

def check_bot_token(token):
    """(ok, name or reason) — asks Discord who the token belongs to (read-only)."""
    req = urllib.request.Request("https://discord.com/api/v10/applications/@me",
                                 headers={"Authorization": f"Bot {token}", "User-Agent": "DiscordBot (monitor-cli, 1.0)"})
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return True, json.loads(r.read()).get("name", "?")
    except urllib.error.HTTPError as e:
        return False, "Discord says that token is invalid" if e.code == 401 else f"Discord answered {e.code}"
    except Exception as e:
        return False, str(e)[:150]

def bot_screen():
    from .store import ensure_admin_token
    while True:
        env = read_env_file()
        on_server = fly_secret_names()
        token = env.get("DISCORD_BOT_TOKEN", "")
        app_id = bot_app_id(token) if token else None
        ui.title("Discord bot", "Buttons on every alert (recheck, add to bag, stores, best price, watch…) + slash commands.")
        ui.kv([
            ["Bot token", ui.on_off(bool(token), on="saved on this Mac", off="not set")],
            ["On the server", ui.Text("?", style="dim") if on_server is None else ui.on_off("DISCORD_BOT_TOKEN" in on_server, on="✓", off="missing")],
            ["Settings sync", ui.on_off(bool(env.get("MONITOR_ADMIN_TOKEN")), on="on", off="off")],
        ])
        if not token:
            ui.blank()
            ui.step("One-time setup (~2 min):")
            ui.hint("  1. Open https://discord.com/developers/applications → New Application → name it (e.g. A&F Monitor)")
            ui.hint("  2. Bot (left menu) → Reset Token → copy it")
            ui.hint("  3. Come back here → Set the bot token → paste it")
            ui.hint("  4. Open the invite link this shows → pick your server → Authorize")
            ui.hint("  The server sets up everything else itself (its webhooks, commands, and the Interactions URL).")
        elif app_id:
            ui.blank()
            ui.info("Invite link (open it once, pick your server, Authorize):")
            ui.console.print(f"  {invite_link(app_id)}", soft_wrap=True)
        choices = [("🔑 Set the bot token", "token")]
        if token and on_server is not None and "DISCORD_BOT_TOKEN" not in on_server:
            choices.append(("⬆️  Copy the token to the server", "sync"))
        if token:
            choices.append(("🧪 Check the token with Discord", "check"))
            choices.append(("🗑  Turn the bot off (remove the token)", "remove"))
        action = ui.menu("Do:", choices)
        if action is None:
            return
        if action == "token":
            t = (ui.secret("Bot token (hidden):") or "").strip()
            if not t:
                continue
            ok, who = check_bot_token(t)
            if not ok:
                ui.err(f"Not saved — {who}.")
                continue
            ui.ok(f"Token works — bot \"{who}\"")
            write_env_file({"DISCORD_BOT_TOKEN": t})
            ensure_admin_token()
            sync_env_to_server({"DISCORD_BOT_TOKEN": t}, "the bot token")
            ui.info("Now open the invite link above (next screen) and add the bot to your server.")
            ui.hint("After that, restart once (Server → Restart) so it finds its channels — or wait for the next restart.")
        elif action == "sync":
            sync_env_to_server({"DISCORD_BOT_TOKEN": token}, "the bot token")
        elif action == "check":
            ok, who = check_bot_token(token)
            (ui.ok if ok else ui.err)(f"Bot \"{who}\"" if ok else who)
        elif action == "remove":
            if ui.confirm("Turn the bot off? (alerts keep working, without buttons)", default=False):
                write_env_file({"DISCORD_BOT_TOKEN": ""})
                unset_server_secrets(["DISCORD_BOT_TOKEN"])
                ui.ok("Bot off")

def discord_screen():
    while True:
        config = load_config()
        env = read_env_file()
        labels = saved_discord_labels()
        uses = channel_uses(config)
        on_server = fly_secret_names()
        all_labels = sorted(set(labels) | set(uses))
        ui.title("Discord channels", "Webhook URLs stay in .env + server secrets — never in the public repo.")
        ui.table(
            ["Channel", "This Mac", "Server", "Used by"],
            [[l, ui.on_off(bool(env.get(f"DISCORD_WEBHOOK_{l}")), on="✓", off="missing"),
              ui.Text("?", style="dim") if on_server is None else ui.on_off(f"DISCORD_WEBHOOK_{l}" in on_server, on="✓", off="missing"),
              "\n".join(uses.get(l, [])) or "—"] for l in all_labels],
            empty="no Discord channels yet",
        )
        missing = [l for l in labels if on_server is not None and f"DISCORD_WEBHOOK_{l}" not in on_server]
        choices = [("➕ Add a channel", "add")]
        if labels:
            choices.append(("🧪 Send a test message", "test"))
        if missing:
            choices.append((f"⬆️  Copy {len(missing)} missing channel(s) to the server", "sync"))
        choices += [("🤖 Discord bot — buttons + commands", "bot"), ("🎨 Bot name + avatar", "style"), ("🗓  Health snapshot times", "snapshot")]
        if labels:
            choices.append(("🗑  Remove a channel", "remove"))
        action = ui.menu("Do:", choices)
        if action is None:
            return
        if action == "add":
            add_discord_webhook()
        elif action == "test":
            l = ui.menu("Test which channel?", labels)
            if l:
                test_discord_webhook(l)
        elif action == "sync":
            sync_env_to_server({f"DISCORD_WEBHOOK_{l}": env[f"DISCORD_WEBHOOK_{l}"] for l in missing}, "the missing channels")
        elif action == "bot":
            bot_screen()
        elif action == "style":
            bot_style(config)
        elif action == "snapshot":
            snapshot_settings(config)
        elif action == "remove":
            l = ui.menu("Remove which channel?", labels)
            if not l:
                continue
            if uses.get(l):
                ui.err(f"{l} is still used by: {'; '.join(uses[l])}. Switch those to another channel first.")
                continue
            if ui.confirm(f"Remove {l} from this Mac and the server?", default=False):
                write_env_file({f"DISCORD_WEBHOOK_{l}": ""})
                unset_server_secrets([f"DISCORD_WEBHOOK_{l}"])
                ui.ok(f"Removed {l}")
