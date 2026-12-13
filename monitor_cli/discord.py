"""Discord channels: what exists, where (this Mac / the server), what uses each one."""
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
        choices += [("🤖 Bot name + avatar", "style"), ("🗓  Health snapshot times", "snapshot")]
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
