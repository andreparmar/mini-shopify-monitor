"""The app: header, main menu, dashboard, settings — and direct commands for scripting:

    python3 cli.py                 interactive app
    python3 cli.py status          dashboard, then exit
    python3 cli.py deploy          deploy committed code (and send any unsent settings)
    python3 cli.py logs [alerts|restock|deals|all]
    python3 cli.py report [hours]
"""
import argparse
import sys

from . import ui
from .account import account_screen
from .anf_common import ANF_DEFAULT_INTERVAL, ANF_DEFAULT_STORE_INTERVAL, anf_config, mask_email, session_saved_at, watch_sizes
from .deals import deals_screen, hunt_rule, hunt_sizes, section_names
from .discord import discord_screen, channel_uses
from .server import deploy, live_logs, report, server_screen
from .store import fly_machine, load_config, read_env_file, save_config, undeployed_config
from .watches import watches_screen

RANGE_KEYS = {"intervalSeconds": "intervalRangeSeconds", "storeIntervalSeconds": "storeIntervalRangeSeconds"}

def pace_text(anf, key, default):
    rng = anf.get(RANGE_KEYS[key])
    return f"{rng[0]}–{rng[1]}s" if rng else f"~{anf.get(key, default)}s"


# ── Header ─────────────────────────────────────────────────────────────────────

_machine_cache = {"at": 0, "m": None}

def server_state(fresh=False):
    import time
    if fresh or time.time() - _machine_cache["at"] > 60:
        _machine_cache["m"] = fly_machine()
        _machine_cache["at"] = time.time()
    return _machine_cache["m"]

def header():
    config = load_config()
    anf = anf_config(config)
    m = server_state()
    if m:
        dot = ui.Text.assemble(("● ", "green" if m["state"] == "started" else "red"), (f"Server {m['state']}", "bold"), (f"  ·  {m['region']}  ·  last change {m['updated']} UTC", "dim"))
    else:
        dot = ui.Text.assemble(("● ", "yellow"), ("Server status unknown", "bold"), ("  ·  run `fly auth login`", "dim"))
    n_w, n_h, n_s = len(anf["watches"]), len(anf.get("deals", [])), len(config.get("stores", []))
    counts = ui.Text(f"{n_w} restock watch{'es' if n_w != 1 else ''} · {n_h} deal hunt{'s' if n_h != 1 else ''} · "
                     f"coupons + bag {'on' if anf.get('accountAlerts') else 'off'} · {n_s} Shopify store{'s' if n_s != 1 else ''}", style="dim")
    lines = [dot, counts]
    if undeployed_config():
        lines.append(ui.Text("▲ Settings saved on this Mac that the server doesn't have yet → Deploy sends them", style="bold yellow"))
    else:
        from .store import server_settings_error
        if server_settings_error():
            lines.append(ui.Text(f"▲ Showing this Mac's copy — couldn't read the server's settings ({server_settings_error()})", style="yellow"))
    ui.banner(lines)


# ── Dashboard ──────────────────────────────────────────────────────────────────

def dashboard():
    config = load_config()
    anf = anf_config(config)
    env = read_env_file()
    ui.title("Dashboard")
    ui.table(["Restock watch", "Sizes", "In-store", "Discord", "Auto-cart", "Target"],
             [[w["name"], watch_sizes(w), "✓" if w.get("stores") else "—", ", ".join(w.get("discord", [])) or "phone only",
               ui.on_off(w.get("autoCart")), f"${w['targetPrice']:g}" if w.get("targetPrice") is not None else "—"] for w in anf["watches"]],
             empty="no restock watches")
    ui.blank()
    ui.table(["Deal hunt", "Sections", "Alert when", "Sizes", "Discord"],
             [[h["name"], " + ".join(section_names(h)), hunt_rule(h), hunt_sizes(h), ", ".join(h.get("discord", []))] for h in anf.get("deals", [])],
             empty="no deal hunts")
    ui.blank()
    alerts = anf.get("accountAlerts")
    fl = anf.get("dealFastLaneMinutes", [2, 4])
    dr = anf.get("dealIntervalRangeMinutes", [10, 15])
    ui.kv([
        ["Account", mask_email(env["ANF_EMAIL"]) if env.get("ANF_EMAIL") else ui.on_off(False, off="not set")],
        ["Sign-in on server", session_saved_at() or ui.on_off(False, off="never sent")],
        ["Coupons + bag", f"on → {', '.join(alerts['discord'])}" if alerts else ui.on_off(False)],
        ["Online checks", f"every {pace_text(anf, 'intervalSeconds', ANF_DEFAULT_INTERVAL)}"],
        ["In-store checks", f"every {pace_text(anf, 'storeIntervalSeconds', ANF_DEFAULT_STORE_INTERVAL)}"],
        ["Deal scans", f"full every {dr[0]}–{dr[1]} min · fast lane {'off' if fl is False else f'{fl[0]}–{fl[1]} min'}"],
        ["Discord channels", ", ".join(sorted(channel_uses(config))) or "—"],
        ["Health snapshot", " & ".join((anf.get("report") or {}).get("times", [])) or "off"],
    ])


# ── Settings ───────────────────────────────────────────────────────────────────

def change_interval(key, label, minimum, default):
    config = load_config()
    anf = anf_config(config)
    rng = anf.get(RANGE_KEYS[key]) or [round(anf.get(key, default) * 0.75), round(anf.get(key, default) * 1.25)]
    ui.hint("Each check waits a random time between fastest and slowest — leaning short, never a fixed rhythm.")
    lo = ui.ask(f"{label} — fastest wait in seconds (min {minimum}):", default=str(rng[0]))
    hi = ui.ask(f"{label} — slowest wait in seconds:", default=str(rng[1]))
    try:
        lo, hi = max(minimum, int(lo)), int(hi)
        if hi <= lo or hi > 1800:
            raise ValueError
    except Exception:
        ui.err("Need two whole numbers with slowest > fastest (max 1800) — unchanged")
        return
    anf[RANGE_KEYS[key]] = [lo, hi]
    anf[key] = round((lo + hi) / 2)
    save_config(config)

def settings_screen():
    while True:
        anf = anf_config(load_config())
        ui.title("Check speeds", "Faster = sooner alerts, but more requests to A&F from one IP.")
        action = ui.menu("Change:", [
            (f"Online restock checks  ·  now every {pace_text(anf, 'intervalSeconds', ANF_DEFAULT_INTERVAL)}", "online"),
            (f"In-store checks  ·  now every {pace_text(anf, 'storeIntervalSeconds', ANF_DEFAULT_STORE_INTERVAL)}", "store"),
        ])
        if action is None:
            return
        if action == "online":
            change_interval("intervalSeconds", "Online check", 20, ANF_DEFAULT_INTERVAL)
        else:
            change_interval("storeIntervalSeconds", "In-store check", 60, ANF_DEFAULT_STORE_INTERVAL)

def shopify_screen():
    from .shopify import add_store, delete_store, discover_categories_flow, edit_global_cart_links, edit_menu, edit_shipping_info
    while True:
        config = load_config()
        ui.title("Shopify stores")
        ui.table(["Store", "Watching"], [[s["name"], str(len(s.get("targets", [])))] for s in config.get("stores", [])], empty="no Shopify stores")
        action = ui.menu("Do:", [("➕ Add store", "add"), ("✏️  Edit store", "edit"), ("🗑  Delete store", "delete"), ("🔎 Discover categories", "discover"),
                                 ("🔗 Cart link settings", "cart"), ("📦 Shipping info", "ship")])
        if action is None:
            return
        {"add": lambda: add_store(config), "edit": lambda: edit_menu(config), "delete": lambda: delete_store(config),
         "discover": lambda: discover_categories_flow(config), "cart": lambda: edit_global_cart_links(config), "ship": edit_shipping_info}[action]()


# ── Main ───────────────────────────────────────────────────────────────────────

MAIN = [
    ("📊  Dashboard", "dash"),
    ("👀  Restock watches", "watches"),
    ("💸  Deal hunter", "deals"),
    ("👤  Account — auto-cart, coupons + bag", "account"),
    ("💬  Discord channels", "discord"),
    ("🛍️   Shopify stores", "shopify"),
    ("⏱   Check speeds", "settings"),
    ("🖥️   Server — logs, report, restart", "server"),
    ("🚀  Deploy", "deploy"),
]

def interactive():
    screens = {"dash": dashboard, "watches": watches_screen, "deals": deals_screen, "account": account_screen, "discord": discord_screen,
               "shopify": shopify_screen, "settings": settings_screen, "server": server_screen, "deploy": deploy}
    while True:
        header()
        choice = ui.menu("Where to?", MAIN, back="Quit")
        if choice is None:
            ui.hint("Bye.")
            return
        try:
            screens[choice]()
            if choice == "deploy":
                server_state(fresh=True)
        except KeyboardInterrupt:
            ui.blank()

def main(argv=None):
    p = argparse.ArgumentParser(prog="cli.py", description="A&F + Shopify monitor — settings, deploys and logs.")
    sub = p.add_subparsers(dest="cmd")
    sub.add_parser("status", help="show the dashboard and exit")
    sub.add_parser("deploy", help="deploy committed code (and send any unsent settings)")
    lg = sub.add_parser("logs", help="live server logs (Ctrl-C to stop)")
    lg.add_argument("which", nargs="?", default="alerts", choices=["alerts", "restock", "deals", "all"])
    rp = sub.add_parser("report", help="what the monitor did (checks, gaps, alerts)")
    rp.add_argument("hours", nargs="?", type=int, default=24)
    args = p.parse_args(argv)
    try:
        if args.cmd == "status":
            header()
            dashboard()
        elif args.cmd == "deploy":
            deploy()
        elif args.cmd == "logs":
            live_logs(args.which)
        elif args.cmd == "report":
            report(args.hours)
        else:
            interactive()
    except KeyboardInterrupt:
        ui.blank()
        sys.exit(130)
