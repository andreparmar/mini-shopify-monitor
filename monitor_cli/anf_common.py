"""A&F pieces several screens share: the node helpers, formatting, Discord channel pickers."""
import json
import re
import subprocess

from . import ui
from .store import REPO_ROOT, read_env_file, sync_env_to_server, write_env_file

ANF_DEFAULT_INTERVAL = 45
ANF_DEFAULT_STORE_INTERVAL = 120
ANF_ALL = "__ALL__"

def anf_config(config):
    return config.setdefault("anf", {"intervalSeconds": ANF_DEFAULT_INTERVAL, "watches": []})

def run_anf_node(script, args, what):
    """Runs a src/anf/*.ts helper (Node — it needs the Chrome-impersonating HTTP client)."""
    with ui.console.status(f"  {what}…"):
        result = subprocess.run(
            ["npx", "--no-install", "ts-node", "--transpile-only", f"src/anf/{script}", *args],
            capture_output=True, text=True, cwd=REPO_ROOT,
        )
    if result.stderr.strip():
        ui.hint(result.stderr.rstrip()[-800:])
    try:
        return json.loads(result.stdout.strip().splitlines()[-1])
    except Exception:
        return {"kind": "error", "error": f"{script} produced no result (exit {result.returncode})"}

def run_anf_lookup(query):
    return run_anf_node("lookup.ts", [query], "Looking up on abercrombie.com (a few seconds per product page)")


# ── Formatting ─────────────────────────────────────────────────────────────────

def sku_label(s):
    return f"{s['size']} {s['length']}" if s.get("length") else s["size"]

def watch_sizes(w):
    if w.get("sizeLabels"):
        return ", ".join(w["sizeLabels"])
    sizes = "/".join(w["sizes"]) if w["sizes"] else "all sizes"
    if w["lengths"]:
        sizes += " × " + "/".join(w["lengths"])
    return sizes

def watch_stores(w):
    st = w.get("stores")
    if not st:
        return ""
    names = [st.get("storeNames", {}).get(n, f"#{n}") for n in st["storeNumbers"]]
    return ", ".join(names) if names else f"all within {st['radiusMiles']} mi"

def format_anf_watch(w):
    """One line, for pick lists."""
    bits = [watch_sizes(w)]
    if w.get("stores"):
        bits.append(f"in-store: {watch_stores(w)}")
    if w.get("autoCart"):
        bits.append("auto-cart")
    if w.get("targetPrice") is not None:
        bits.append(f"🎯 ${w['targetPrice']:g}")
    if w.get("keywords"):
        bits.append(f"search \"{w['keywords']['search']}\"")
    return f"{w['name']}  ·  " + " · ".join(bits)


# ── Discord channels (webhook URLs live in .env + Fly secrets, never config.json) ─

DISCORD_WEBHOOK_RE = re.compile(r"^https://(?:(?:ptb|canary)\.)?discord(?:app)?\.com/api/webhooks/\d+/[\w-]+$")

def saved_discord_labels():
    return sorted(k[len("DISCORD_WEBHOOK_"):] for k, v in read_env_file().items() if k.startswith("DISCORD_WEBHOOK_") and v)

def test_discord_webhook(label):
    with ui.console.status(f"  Sending a test message to {label}…"):
        r = subprocess.run(["npx", "--no-install", "ts-node", "--transpile-only", "src/anf/discordtest.ts", label],
                           capture_output=True, text=True, cwd=REPO_ROOT)
    out = (r.stdout.strip() or r.stderr.strip()).splitlines()
    (ui.ok if r.returncode == 0 else ui.err)(out[-1] if out else f"exit {r.returncode}")

def add_discord_webhook():
    """Asks for a name + webhook URL, stores it in .env (+ Fly secrets). Returns the name or None."""
    label = ui.ask("Name this channel (e.g. RESTOCKS, PRICE_DEALS):")
    if not label:
        return None
    label = re.sub(r"[^A-Z0-9_]", "_", label.strip().upper()).strip("_")
    if not label:
        ui.err("Use letters, numbers or _")
        return None
    url = ui.ask("Discord webhook URL (channel → Edit → Integrations → Webhooks → Copy URL):")
    if not url:
        return None
    url = url.strip()
    if not DISCORD_WEBHOOK_RE.match(url):
        ui.err("That doesn't look like a Discord webhook URL (https://discord.com/api/webhooks/<id>/<token>)")
        return None
    key = f"DISCORD_WEBHOOK_{label}"
    write_env_file({key: url})
    if ui.confirm("Send a test message to it now?", default=True):
        test_discord_webhook(label)
    sync_env_to_server({key: url}, f"channel {label}")
    return label

def pick_anf_discord(current, purpose="this watch", allow_none=True):
    """A list of channel names ([] = none), or None if cancelled."""
    current = list(current or [])
    while True:
        labels = saved_discord_labels()
        options = []
        if current:
            options.append((f"Keep: {', '.join(current)}", "keep"))
        if labels:
            options.append((f"Choose from saved channels ({', '.join(labels)})", "pick"))
        options.append(("➕ Add a new Discord channel (webhook)", "add"))
        if allow_none:
            options.append(("No Discord", "none"))
        action = ui.menu(f"Discord for {purpose}:", options)
        if action is None:
            return None
        if action == "keep":
            return current
        if action == "none":
            return []
        if action == "add":
            new = add_discord_webhook()
            if new:
                return sorted(set(current + [new]))
            continue
        if action == "pick":
            picked = ui.checkbox("Send to:", [(l, l, l in current) for l in labels])
            if picked is None:
                return None
            if picked:
                return picked
            ui.err("Nothing checked — pick at least one.")


# ── Account helpers ─────────────────────────────────────────────────────────────

def anf_account_saved():
    env = read_env_file()
    return bool(env.get("ANF_EMAIL") and env.get("ANF_PASSWORD"))

def mask_email(email):
    user, _, domain = email.partition("@")
    return f"{user[:2]}{'•' * max(1, len(user) - 2)}@{domain}" if domain else "•••"

def session_saved_at():
    """When the Mac's sign-in was last sent to the server (from ANF_SESSION), or None."""
    raw = read_env_file().get("ANF_SESSION", "")
    if not raw:
        return None
    try:
        import base64
        data = json.loads(base64.urlsafe_b64decode(raw.strip() + "=" * (-len(raw.strip()) % 4)).decode())
        from datetime import datetime
        return datetime.fromtimestamp(data["savedAt"] / 1000).strftime("%b %d, %I:%M %p")
    except Exception:
        return "saved"

def ask_anf_auto_cart(default):
    if not anf_account_saved():
        ui.hint("Auto-cart needs your A&F sign-in (main menu → Account). You can turn it on later.")
    return bool(ui.confirm("Auto-add to your A&F bag when it restocks online? (1 of each restocked size)", default=default))
