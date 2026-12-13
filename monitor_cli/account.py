"""Your A&F account on the server: sign-in (Mac → Fly), auto-cart, coupon + bag alerts.

Fly's IP can't sign in to A&F itself (403), so this Mac signs in and hands the server its
session (ANF_SESSION). Email, password and session live in .env + Fly secrets only."""
from . import ui
from .anf_common import anf_account_saved, anf_config, mask_email, pick_anf_discord, run_anf_node, session_saved_at, ask_anf_auto_cart, format_anf_watch
from .store import fly_app, fly_secret_names, load_config, read_env_file, save_config, sync_env_to_server, unset_server_secrets, write_env_file

def send_session():
    """Signs in from this Mac and saves the session on Fly (with email + password)."""
    res = run_anf_node("accountcheck.ts", ["export"], "Signing in to A&F from this Mac")
    if res.get("kind") != "ok" or not res.get("session"):
        ui.err(res.get("error", "sign-in failed"))
        return False
    write_env_file({"ANF_SESSION": res["session"]})
    env = read_env_file()
    sync_env_to_server({"ANF_EMAIL": env.get("ANF_EMAIL", ""), "ANF_PASSWORD": env.get("ANF_PASSWORD", ""), "ANF_SESSION": res["session"]}, "your A&F session")
    ui.hint("The server now uses this Mac's sign-in. If it's ever signed out you'll get an alert — just run this again.")
    return True

def check_account(roundtrip=False):
    res = run_anf_node("accountcheck.ts", ["roundtrip"] if roundtrip else [], "Adding + removing a test item in your bag" if roundtrip else "Signing in to A&F")
    if res.get("kind") != "ok":
        ui.err(res.get("error", "sign-in check failed"))
        return False
    return True

def set_credentials(config):
    env = read_env_file()
    email = ui.ask("A&F account email:", default=env.get("ANF_EMAIL", ""))
    if not email or "@" not in email:
        ui.err("Not saved — that's not an email.")
        return
    password = ui.secret("A&F password (hidden):")
    if not password:
        ui.err("Not saved — no password entered.")
        return
    if password != password.strip() or "\n" in password:
        ui.err("Not saved — passwords with leading/trailing spaces can't be stored in .env safely.")
        return
    write_env_file({"ANF_EMAIL": email.strip(), "ANF_PASSWORD": password})
    if send_session():
        if not any(w.get("autoCart") for w in anf_config(config)["watches"]):
            auto_cart_for_watch(config)
    else:
        ui.warn("Saved locally, NOT synced — fix the sign-in first (wrong details would make the server stop auto-cart).")

def auto_cart_for_watch(config):
    watches = anf_config(config)["watches"]
    if not watches:
        ui.hint("No watches yet.")
        return
    i = ui.menu("Auto-cart for which watch?", [(format_anf_watch(w), n) for n, w in enumerate(watches)])
    if i is None:
        return
    if ask_anf_auto_cart(default=not watches[i].get("autoCart", False)):
        watches[i]["autoCart"] = True
    else:
        watches[i].pop("autoCart", None)
    save_config(config)

def coupon_bag_alerts(config):
    anf = anf_config(config)
    cur = anf.get("accountAlerts", {})
    ui.hint("Posts to Discord: every coupon / reward on your account (once), new ones, 3-day + 1-day expiry")
    ui.hint("reminders, price drops / sold out / back in stock for items in your bag, and when your bag unlocks a coupon.")
    on = ui.confirm("Coupon + bag alerts on?", default=True)
    if on is None:
        return
    if not on:
        anf.pop("accountAlerts", None)
    else:
        picked = pick_anf_discord(cur.get("discord", []), purpose="coupon + bag alerts", allow_none=False)
        if not picked:
            ui.err("Needs a Discord channel — not saved.")
            return
        anf["accountAlerts"] = {"discord": picked, **({"intervalRangeMinutes": cur["intervalRangeMinutes"]} if cur.get("intervalRangeMinutes") else {})}
    save_config(config)

def remove_account():
    if not ui.confirm("Remove your A&F sign-in from .env and from Fly?", default=False):
        return
    write_env_file({"ANF_EMAIL": "", "ANF_PASSWORD": "", "ANF_SESSION": ""})
    removed = unset_server_secrets(["ANF_EMAIL", "ANF_PASSWORD", "ANF_SESSION"])
    if removed:
        ui.ok(f"Removed from Fly ({removed} secret(s)) — the monitor restarts with auto-cart off")
    elif fly_secret_names() is None:
        ui.warn(f"Couldn't reach Fly (run `fly auth login`), then: fly secrets unset ANF_EMAIL ANF_PASSWORD ANF_SESSION -a {fly_app() or '<app>'}")
    else:
        ui.hint("Fly didn't have it — nothing to remove there.")

def account_screen():
    while True:
        config = load_config()
        anf = anf_config(config)
        env = read_env_file()
        carted = [w["name"] for w in anf["watches"] if w.get("autoCart")]
        alerts = anf.get("accountAlerts")
        ui.title("Account", "The server signs in as you: auto-cart on restocks, coupon + bag alerts.")
        ui.kv(
            [
                ["Account", mask_email(env["ANF_EMAIL"]) if env.get("ANF_EMAIL") else ui.on_off(False, off="none saved")],
                ["Password", ui.on_off(bool(env.get("ANF_PASSWORD")), on="saved", off="missing")],
                ["Sign-in sent to server", session_saved_at() or ui.on_off(False, off="never — auto-cart can't work")],
                ["Auto-cart", ", ".join(carted) if carted else ui.on_off(False)],
                ["Coupon + bag alerts", f"on → Discord {', '.join(alerts['discord'])}" if alerts else ui.on_off(False)],
            ],
        )
        action = ui.menu("Do:", [
            ("🔑 Sign in on this Mac → send to the server", "send"),
            ("✏️  Set email + password", "creds"),
            ("🛒 Auto-cart on / off for a watch", "cart"),
            ("🎟️  Coupon + bag alerts", "alerts"),
            ("🧪 Test sign-in (changes nothing)", "test"),
            ("🧪 Test add-to-bag (adds + removes a cheap tee)", "roundtrip"),
            ("🗑  Remove account", "remove"),
        ])
        if action is None:
            return
        if action == "send":
            if not anf_account_saved():
                ui.err("No email + password saved yet — choose “Set email + password” first.")
            else:
                send_session()
        elif action == "creds":
            set_credentials(config)
        elif action == "cart":
            auto_cart_for_watch(config)
        elif action == "alerts":
            coupon_bag_alerts(config)
        elif action == "test":
            if check_account():
                ui.ok("Sign-in works")
        elif action == "roundtrip":
            if check_account(roundtrip=True):
                ui.ok("Auto-cart works end to end on your account")
        elif action == "remove":
            remove_account()
