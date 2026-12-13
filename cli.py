#!/usr/bin/env python3
"""Monitor CLI — entry point.

Shared plumbing (paths, config.json, .env, Fly secret sync) lives in cli_parts/common.py and the
Shopify menus in cli_parts/shopify.py. The A&F menus and Deploy (push → GitHub Actions → Fly) are below.
"""
import json
import os
import re
import subprocess
import sys

from cli_parts.common import (
    CONFIG_PATH,
    REPO_ROOT,
    questionary,
    load_config,
    read_env_file,
    save_config,
    sync_env_to_server,
    unset_server_secrets,
    fly_app,
    fly_secret_names,
    write_env_file,
)
from cli_parts.shopify import (
    add_store,
    delete_store,
    discover_categories_flow,
    edit_global_cart_links,
    edit_menu,
    edit_shipping_info,
)


# ── Abercrombie & Fitch watches ──────────────────────────────────────────────

ANF_DEFAULT_INTERVAL = 45
ANF_DEFAULT_STORE_INTERVAL = 120
ANF_ALL = "__ALL__"

def anf_config(config):
    return config.setdefault("anf", {"intervalSeconds": ANF_DEFAULT_INTERVAL, "watches": []})

def run_anf_node(script, args, what):
    """Runs a src/anf/*.ts helper (Node — it needs the Chrome-impersonating HTTP client)."""
    print(f"  {what}...")
    result = subprocess.run(
        ["npx", "--no-install", "ts-node", "--transpile-only", f"src/anf/{script}", *args],
        capture_output=True, text=True, cwd=REPO_ROOT,
    )
    if result.stderr.strip():
        print(result.stderr.rstrip())
    try:
        return json.loads(result.stdout.strip().splitlines()[-1])
    except Exception:
        return {"kind": "error", "error": f"{script} produced no result (exit {result.returncode})"}

def run_anf_lookup(query):
    return run_anf_node("lookup.ts", [query], "Looking up on abercrombie.com (a few seconds per product page)")

def sku_label(s):
    return f"{s['size']} {s['length']}" if s.get("length") else s["size"]

def format_anf_watch(w):
    if w.get("sizeLabels"):
        sizes = ", ".join(w["sizeLabels"])
    else:
        sizes = "/".join(w["sizes"]) if w["sizes"] else "all sizes"
        if w["lengths"]:
            sizes += " × " + "/".join(w["lengths"])
    stores = ""
    if w.get("stores"):
        st = w["stores"]
        picked = st["storeNumbers"]
        names = [st.get("storeNames", {}).get(n, f"#{n}") for n in picked]
        stores = "  + in-store: " + (", ".join(names) if names else f"all stores within {st['radiusMiles']} mi")
    discord = f"  + Discord: {', '.join(w['discord'])}" if w.get("discord") else ""
    cart = "  + auto-cart" if w.get("autoCart") else ""
    cart += "  (restocks only, no stock-change pings)" if w.get("stockChanges") is False else ""
    cart += f"  🎯 ${w['targetPrice']:g}" if w.get("targetPrice") is not None else ""
    kw = f"  + keyword search \"{w['keywords']['search']}\"" if w.get("keywords") else ""
    return f"{w['name']}  [{sizes}]{stores}{discord}{cart}{kw}"

def format_anf_candidate(c):
    in_stock = sum(1 for s in c["skus"] if s["available"])
    tag = "  [HIDDEN on site]" if c["hidden"] else ""
    stock = "sold out" if in_stock == 0 else f"{in_stock}/{len(c['skus'])} sizes in stock"
    color = f" — {c['color']}" if c["color"] else ""
    return f"{c['name']}{color}  {c['price']}  ({stock}){tag}"

def ordered_skus(c):
    size_rank = {v: i for i, v in enumerate(c.get("sizes", []))}
    len_rank = {v: i for i, v in enumerate(c.get("lengths", []))}
    return sorted(c["skus"], key=lambda s: (len_rank.get(s.get("length"), 0), size_rank.get(s["size"], 99)))

def pick_anf_candidate(result):
    if result.get("kind") == "error":
        print(f"  ✗ {result.get('error')}")
        return None

    if result["kind"] == "products":
        products = result["products"]
        if not products:
            print("  ✗ No products found on that page.")
            return None
        choice = questionary.select(
            "Pick a product:",
            choices=[questionary.Choice(f"{p['name']}  {p['price']}", value=p) for p in products] + ["← Back"],
        ).ask()
        if not choice or choice == "← Back":
            return None
        return pick_anf_candidate(run_anf_lookup(choice["pdpUrl"]))

    candidates = result["candidates"]
    if not candidates:
        print("  ✗ No colorways found.")
        return None
    choice = questionary.select(
        "Pick the exact item/colorway:",
        choices=[questionary.Choice(format_anf_candidate(c), value=c) for c in candidates] + ["← Back"],
    ).ask()
    if not choice or choice == "← Back":
        return None
    return choice

def pick_anf_sizes(c):
    """Returns ("all", []) | ("skus", [sku dicts]) | None if cancelled. Never silently 'any'."""
    skus = ordered_skus(c)
    choices = [questionary.Choice("★ All sizes — alert on ANY size (also covers sizes A&F adds later)", value=ANF_ALL)]
    for s in skus:
        stock = f"{s['inventory']} online" if s["available"] else "sold out online"
        choices.append(questionary.Choice(f"{sku_label(s):<14} {stock}", value=s["shortSku"]))
    print("  SPACE to check, ENTER to confirm.")
    while True:
        picked = questionary.checkbox("Sizes to watch:", choices=choices).ask()
        if picked is None:
            return None
        if not picked:
            print("  ✗ Nothing checked — check at least one size, or ★ All sizes. (Ctrl-C to cancel)")
            continue
        if ANF_ALL in picked:
            return ("all", [])
        return ("skus", [s for s in skus if s["shortSku"] in picked])

def pick_anf_stores(config, pdp_url, short_skus):
    """Zip → radius → 'All stores' or pick. Returns a stores dict, False to skip, None if cancelled."""
    anf = anf_config(config)
    zip_code = questionary.text("Zip code to search stores near:", default=read_env_file().get("ANF_STORE_ZIP", "")).ask()
    if zip_code is None:
        return None
    zip_code = zip_code.strip()
    if not zip_code:
        return False
    radius_raw = questionary.text("Search radius in miles:", default=str(anf.get("lastRadius", 75))).ask()
    if radius_raw is None:
        return None
    try:
        radius = max(5, int(radius_raw))
    except Exception:
        radius = 75

    res = run_anf_node("storelist.ts", [zip_code, str(radius), pdp_url, ",".join(short_skus)], f"Finding A&F stores within {radius} mi of {zip_code}")
    if res.get("kind") != "stores":
        print(f"  ✗ Store lookup failed: {res.get('error')}")
        return False
    stores = res["stores"]
    if not stores:
        print(f"  ✗ No A&F stores within {radius} mi of {zip_code}. Try a bigger radius.")
        return False

    choices = [questionary.Choice(f"★ All {len(stores)} stores within {radius} mi (plus any that open later)", value=ANF_ALL)]
    for st in stores:
        now = f"  · {st['units']} of your sizes now" if st["units"] else ""
        choices.append(questionary.Choice(f"{st['name']}, {st['state']} — {round(st['distanceMiles'])} mi{now}", value=st["storeNumber"]))
    print("  SPACE to check, ENTER to confirm.")
    while True:
        picked = questionary.checkbox("Stores to watch:", choices=choices).ask()
        if picked is None:
            return None
        if not picked:
            print("  ✗ Nothing checked — check at least one store, or ★ All stores. (Ctrl-C to cancel)")
            continue
        break

    anf["lastRadius"] = radius
    loc = res["location"]
    # Home location is personal and config.json is in a PUBLIC repo — keep it in .env + Fly secrets.
    env_pairs = {
        "ANF_STORE_ZIP": zip_code,
        "ANF_STORE_LOCATION": f"{loc['latitude']},{loc['longitude']}",
        "ANF_STORE_LOCATION_LABEL": loc["label"],
    }
    write_env_file(env_pairs)
    sync_env_to_server({k: env_pairs[k] for k in ("ANF_STORE_LOCATION", "ANF_STORE_LOCATION_LABEL")}, "store location")
    numbers = [] if ANF_ALL in picked else picked
    return {
        "radiusMiles": radius,
        "storeNumbers": numbers,
        "storeNames": {st["storeNumber"]: st["name"] for st in stores if st["storeNumber"] in numbers},
    }

DISCORD_WEBHOOK_RE = re.compile(r"^https://(?:(?:ptb|canary)\.)?discord(?:app)?\.com/api/webhooks/\d+/[\w-]+$")

def saved_discord_labels():
    return sorted(k[len("DISCORD_WEBHOOK_"):] for k in read_env_file() if k.startswith("DISCORD_WEBHOOK_"))

def add_discord_webhook():
    """Asks for a label + webhook URL, stores it in .env (+ Fly secrets). Returns the label or None."""
    label = questionary.text("Name this webhook (e.g. HOME_ALONE, MAIN, RESTOCKS):").ask()
    if not label:
        return None
    label = re.sub(r"[^A-Z0-9_]", "_", label.strip().upper()).strip("_")
    if not label:
        print("  ✗ Use letters, numbers or _")
        return None
    url = questionary.text("Discord webhook URL (Server Settings → Integrations → Webhooks → Copy URL):").ask()
    if not url:
        return None
    url = url.strip()
    if not DISCORD_WEBHOOK_RE.match(url):
        print("  ✗ That doesn't look like a Discord webhook URL (https://discord.com/api/webhooks/<id>/<token>)")
        return None
    key = f"DISCORD_WEBHOOK_{label}"
    write_env_file({key: url})
    print(f"  ✓ Saved as {key} in .env (never committed)")
    if questionary.confirm("Send a test embed to it now?", default=True).ask():
        r = subprocess.run(["npx", "--no-install", "ts-node", "--transpile-only", "src/anf/discordtest.ts", label],
                           capture_output=True, text=True, cwd=REPO_ROOT)
        print("  " + (r.stdout.strip() or r.stderr.strip()))
    sync_env_to_server({key: url}, f"webhook {label}")
    return label

def pick_anf_discord(current):
    """Returns a list of webhook labels for a watch ([] = none), or None if cancelled.
    Actions are a select menu (arrow + Enter) — a checkbox item for 'add' was too easy to miss."""
    current = list(current or [])
    while True:
        labels = saved_discord_labels()
        options = []
        if current:
            options.append(questionary.Choice(f"Keep current: {', '.join(current)}", value="keep"))
        options.append(questionary.Choice("➕ Add a new Discord webhook", value="add"))
        if labels:
            options.append(questionary.Choice(f"Choose saved webhook(s): {', '.join(labels)}", value="pick"))
        options.append(questionary.Choice("No Discord — phone (ntfy) alerts only", value="none"))

        action = questionary.select("Discord alerts for this watch:", choices=options).ask()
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
            continue  # invalid/cancelled — show the menu again
        if action == "pick":
            picked = questionary.checkbox(
                "Webhooks to send to (SPACE to check, ENTER to confirm):",
                choices=[questionary.Choice(l, value=l, checked=l in current) for l in labels],
            ).ask()
            if picked is None:
                return None
            if picked:
                return picked
            print("  ✗ Nothing checked — pick at least one, or choose 'No Discord'.")

def add_anf_watch(config):
    print("\n  Search by product name (e.g. home alone crew sweatshirt), or paste the product URL.")
    print("  (A&F's search doesn't index SKU numbers — use the name or the link.)")
    query = questionary.text("Find:").ask()
    if not query or not query.strip():
        return

    c = pick_anf_candidate(run_anf_lookup(query.strip()))
    if not c:
        return

    picked = pick_anf_sizes(c)
    if picked is None:
        return
    mode, skus = picked
    watch = {"name": c["name"], "pdpUrl": c["pdpUrl"], "productId": c["productId"], "sizes": [], "lengths": []}
    # Saved so alerts keep their photo, color and item # even if the product page gets bot-challenged.
    for key in ("color", "kicId", "imageUrl"):
        if c.get(key):
            watch[key] = c[key]
    if c.get("collectionId"):
        watch["collectionId"] = c["collectionId"]  # lets the server read stock even if the page is challenged
    if mode == "skus":
        watch["shortSkus"] = [s["shortSku"] for s in skus]
        watch["sizeLabels"] = [sku_label(s) for s in skus]
        size_rank = {v: i for i, v in enumerate(c.get("sizes", []))}
        watch["sizes"] = sorted({s["size"] for s in skus}, key=lambda v: size_rank.get(v, 99))
        watch["lengths"] = sorted({s["length"] for s in skus if s.get("length")})

    if questionary.confirm("Also watch in-store stock near you?", default=True).ask():
        store_skus = watch.get("shortSkus") or [s["shortSku"] for s in c["skus"]]
        stores = pick_anf_stores(config, c["pdpUrl"], store_skus)
        if stores is None:
            return
        if stores:
            watch["stores"] = stores

    discord = pick_anf_discord([])
    if discord is None:
        return
    if discord:
        watch["discord"] = discord

    if ask_anf_auto_cart(default=anf_account_saved()):
        watch["autoCart"] = True

    name = questionary.text("Watch name:", default=c["name"]).ask()
    if not name:
        return
    watch["name"] = name.strip()

    anf_config(config)["watches"].append(watch)
    save_config(config)
    print(f"  ✓ Watching {format_anf_watch(watch)}")

def edit_anf_stores(config):
    watches = anf_config(config)["watches"]
    if not watches:
        print("  No A&F watches.")
        return
    i = questionary.select(
        "Set in-store watching for which watch?",
        choices=[questionary.Choice(format_anf_watch(w), value=n) for n, w in enumerate(watches)] + ["← Back"],
    ).ask()
    if i is None or i == "← Back":
        return
    w = watches[i]
    action = questionary.select("In-store:", choices=["Choose stores", "Turn off in-store for this watch", "← Back"]).ask()
    if not action or action == "← Back":
        return
    if action.startswith("Turn off"):
        w.pop("stores", None)
        save_config(config)
        print("  ✓ In-store watching off for this watch")
        return
    store_skus = w.get("shortSkus")
    if not store_skus:
        res = run_anf_lookup(w["pdpUrl"])
        cand = next((c for c in res.get("candidates", []) if c["productId"] == w["productId"]), None)
        if not cand:
            print("  ✗ Could not read that product's sizes right now.")
            return
        store_skus = [s["shortSku"] for s in cand["skus"]]
    stores = pick_anf_stores(config, w["pdpUrl"], store_skus)
    if stores:
        w["stores"] = stores
        save_config(config)
        print(f"  ✓ {format_anf_watch(w)}")

def edit_anf_discord(config):
    watches = anf_config(config)["watches"]
    if not watches:
        print("  No A&F watches.")
        return
    i = questionary.select(
        "Discord webhooks for which watch?",
        choices=[questionary.Choice(format_anf_watch(w), value=n) for n, w in enumerate(watches)] + ["← Back"],
    ).ask()
    if i is None or i == "← Back":
        return
    picked = pick_anf_discord(watches[i].get("discord", []))
    if picked is None:
        return
    if picked:
        watches[i]["discord"] = picked
    else:
        watches[i].pop("discord", None)
    save_config(config)
    print(f"  ✓ {format_anf_watch(watches[i])}")

def edit_anf_discord_style(config):
    anf = anf_config(config)
    name = questionary.text("Bot name shown in Discord:", default=anf.get("discordUsername", "Abercrombie & Fitch")).ask()
    if name is None:
        return
    print("  Use a PERMANENT image link (Discord attachment links expire after ~1 day).")
    avatar = questionary.text("Bot avatar image URL (blank = Discord default):", default=anf.get("discordAvatarUrl", "")).ask()
    if avatar is None:
        return
    anf["discordUsername"] = name.strip() or "Abercrombie & Fitch"
    if avatar.strip():
        if "cdn.discordapp.com/attachments/" in avatar and "ex=" in avatar:
            print("  ⚠ That's an expiring Discord attachment link — the avatar will break once it expires.")
        anf["discordAvatarUrl"] = avatar.strip()
    else:
        anf.pop("discordAvatarUrl", None)
    save_config(config)
    print("  ✓ Discord name/avatar saved")

# ── A&F account (auto-cart) ──────────────────────────────────────────────────
# The server signs in to YOUR A&F account and, on an online restock, adds the size to your
# bag. A&F's bag lives on the account, so it's there when you open the alert on your phone.
# Fly's IP is blocked from A&F's sign-in call (HTTP 403), so the Mac signs in and hands the
# server its session (ANF_SESSION). Email, password and session live in .env + Fly secrets
# only — the repo is public.

def anf_account_saved():
    env = read_env_file()
    return bool(env.get("ANF_EMAIL") and env.get("ANF_PASSWORD"))

def mask_email(email):
    user, _, domain = email.partition("@")
    return f"{user[:2]}{'•' * max(1, len(user) - 2)}@{domain}" if domain else "•••"

def ask_anf_auto_cart(default):
    """Asks whether a watch should auto-add to bag. Returns True/False."""
    if not anf_account_saved():
        print("  (Auto-cart needs your A&F sign-in: A&F watches → A&F account. You can turn it on later.)")
    return bool(questionary.confirm("Auto-add to your A&F bag when it restocks online? (1 of each restocked size)", default=default).ask())

def send_anf_session():
    """Signs in from this Mac and saves the session on Fly (with email + password). True if it worked."""
    res = run_anf_node("accountcheck.ts", ["export"], "Signing in to A&F from this Mac")
    if res.get("kind") != "ok" or not res.get("session"):
        print(f"  ✗ {res.get('error', 'sign-in failed')}")
        return False
    write_env_file({"ANF_SESSION": res["session"]})
    env = read_env_file()
    sync_env_to_server(
        {"ANF_EMAIL": env.get("ANF_EMAIL", ""), "ANF_PASSWORD": env.get("ANF_PASSWORD", ""), "ANF_SESSION": res["session"]},
        "your A&F session",
    )
    print("  The server now uses this Mac's sign-in (Fly's IP can't sign in itself). If it's ever signed out,")
    print("  you'll get an alert — just run this again.")
    return True

def check_anf_account(roundtrip=False):
    res = run_anf_node("accountcheck.ts", ["roundtrip"] if roundtrip else [],
                       "Adding + removing a test item in your bag" if roundtrip else "Signing in to A&F")
    if res.get("kind") != "ok":
        print(f"  ✗ {res.get('error', 'sign-in check failed')}")
        return False
    return True

def edit_anf_account(config):
    env = read_env_file()
    if env.get("ANF_EMAIL"):
        print(f"\n  Signed-in account: {mask_email(env['ANF_EMAIL'])}  (password {'saved' if env.get('ANF_PASSWORD') else 'MISSING'})")
    else:
        print("\n  No A&F account saved — auto-cart is off until you add one.")
    print("  The server signs in as you and adds restocks to YOUR bag; you open the alert and check out.")
    action = questionary.select(
        "Account:",
        choices=["Sign in on this Mac → send to Fly", "Set email + password", "Turn auto-cart on/off for a watch",
                 "Test sign-in (changes nothing)", "Test add-to-bag (adds + removes a cheap tee)", "Remove account", "← Back"],
    ).ask()
    if not action or action == "← Back":
        return
    if action == "Set email + password":
        email = questionary.text("A&F account email:", default=env.get("ANF_EMAIL", "")).ask()
        if not email or "@" not in email:
            print("  ✗ Not saved — that's not an email.")
            return
        password = questionary.password("A&F password (hidden):").ask()
        if not password:
            print("  ✗ Not saved — no password entered.")
            return
        if password != password.strip() or "\n" in password:
            print("  ✗ Not saved — passwords with leading/trailing spaces can't be stored in .env safely.")
            return
        write_env_file({"ANF_EMAIL": email.strip(), "ANF_PASSWORD": password})
        if send_anf_session():
            if not any(w.get("autoCart") for w in anf_config(config)["watches"]):
                edit_anf_auto_cart(config)
        else:
            print("  Saved locally, NOT synced — fix the sign-in first (wrong details would make the server stop auto-cart).")
    elif action == "Sign in on this Mac → send to Fly":
        if not anf_account_saved():
            print("  ✗ No email + password saved yet — choose “Set email + password” first.")
            return
        send_anf_session()
    elif action == "Turn auto-cart on/off for a watch":
        edit_anf_auto_cart(config)
    elif action == "Test sign-in (changes nothing)":
        if check_anf_account():
            print("  ✓ Sign-in works")
    elif action.startswith("Test add-to-bag"):
        if check_anf_account(roundtrip=True):
            print("  ✓ Auto-cart works end to end on your account")
    elif action == "Remove account":
        if not questionary.confirm("Remove your A&F sign-in from .env and from Fly?", default=False).ask():
            return
        write_env_file({"ANF_EMAIL": "", "ANF_PASSWORD": "", "ANF_SESSION": ""})
        print("  ✓ Removed from .env")
        removed = unset_server_secrets(["ANF_EMAIL", "ANF_PASSWORD", "ANF_SESSION"])
        if removed:
            print(f"  ✓ Removed from Fly ({removed} secret(s)) — the monitor restarts with auto-cart off")
        elif fly_secret_names() is None:
            print(f"  ⚠ Couldn't reach Fly (run `fly auth login`), then: fly secrets unset ANF_EMAIL ANF_PASSWORD ANF_SESSION -a {fly_app() or '<app>'}")
        else:
            print("  (Fly didn't have it — nothing to remove there.)")

def edit_anf_auto_cart(config):
    watches = anf_config(config)["watches"]
    if not watches:
        print("  No A&F watches.")
        return
    i = questionary.select(
        "Auto-cart for which watch?",
        choices=[questionary.Choice(format_anf_watch(w), value=n) for n, w in enumerate(watches)] + ["← Back"],
    ).ask()
    if i is None or i == "← Back":
        return
    if ask_anf_auto_cart(default=not watches[i].get("autoCart", False)):
        watches[i]["autoCart"] = True
    else:
        watches[i].pop("autoCart", None)
    save_config(config)
    print(f"  ✓ {format_anf_watch(watches[i])}")

def edit_anf_stock_changes(config):
    """On by default: a quieter ping whenever any size's unit count changes (e.g. M 12 → 11)."""
    watches = anf_config(config)["watches"]
    if not watches:
        print("  No A&F watches.")
        return
    i = questionary.select(
        "Stock-change pings for which watch?",
        choices=[questionary.Choice(format_anf_watch(w), value=n) for n, w in enumerate(watches)] + ["← Back"],
    ).ask()
    if i is None or i == "← Back":
        return
    on = questionary.confirm(
        "Ping whenever any size's stock changes (e.g. \"M Regular 12 → 11\")? No = only restock alerts.",
        default=watches[i].get("stockChanges", True),
    ).ask()
    if on is None:
        return
    if on:
        watches[i].pop("stockChanges", None)
    else:
        watches[i]["stockChanges"] = False
    save_config(config)
    print(f"  ✓ {format_anf_watch(watches[i])}")
    print("  Deploy (push → Fly) to apply it.")

# ── Deal hunter (whole categories / searches → best prices in your size) ──────

ANF_DEAL_CATEGORIES = [
    ("Men's — everything full price + sale", "12202"), ("Men's clearance", "12204"), ("Men's new arrivals", "12835"),
    ("Women's — everything full price + sale", "12203"), ("Women's clearance", "12205"), ("Women's new arrivals", "12266"),
]

def _words(text):
    return [w.strip() for w in (text or "").split(",") if w.strip()]

def format_anf_hunt(h):
    names = dict((cid, label.split(" —")[0]) for label, cid in ANF_DEAL_CATEGORIES)
    names.update(h.get("categoryNames", {}))
    where = [names.get(c, f"category {c}") for c in h.get("categories", [])] + ([f'search "{h["search"]}"'] if h.get("search") else [])
    rule = f"{h.get('minPercentOff', 60)}%+ off" + (f" or ≤ ${h['maxPrice']:g}" if h.get("maxPrice") is not None else "")
    sizes = f"{'/'.join(h['sizes'])}{(' ' + '/'.join(h['lengths'])) if h.get('lengths') else ''}" if h.get("sizes") else "any size"
    extra = (f"  only: {', '.join(h['include'])}" if h.get("include") else "") + (f"  never: {', '.join(h['exclude'])}" if h.get("exclude") else "")
    discord = f"  + Discord: {', '.join(h['discord'])}" if h.get("discord") else ""
    return f"{h['name']}  [{' + '.join(where)} · {rule} · {sizes}]{extra}{discord}"

def ask_anf_hunt(current=None):
    cur = current or {}
    name = questionary.text("Name for this hunt:", default=cur.get("name", "Men's deals")).ask()
    if not name:
        return None
    preset_ids = [cid for _, cid in ANF_DEAL_CATEGORIES]
    cats = questionary.checkbox(
        "Scan which A&F sections?",
        choices=[questionary.Choice(label, value=cid, checked=cid in cur.get("categories", ["12202", "12204"])) for label, cid in ANF_DEAL_CATEGORIES],
    ).ask()
    if cats is None:
        return None
    # Sections added earlier by link stay unless you remove them here.
    names = dict(cur.get("categoryNames", {}))
    extra = [c for c in cur.get("categories", []) if c not in preset_ids]
    if extra:
        keep = questionary.checkbox("Keep these sections you added by link?",
                                    choices=[questionary.Choice(names.get(c, f"category {c}"), value=c, checked=True) for c in extra]).ask()
        if keep is None:
            return None
        cats += keep
    while questionary.confirm("Add another section by pasting an A&F category link? (e.g. kids, jeans, a sale page)", default=False).ask():
        link = questionary.text("Paste the A&F category page link:").ask()
        if not link:
            break
        r = run_anf_node("category.ts", [link.strip()], "Reading that page")
        if r.get("error"):
            print(f"  ✗ {r['error']}")
            continue
        if r["id"] not in cats:
            cats.append(r["id"])
        names[r["id"]] = r["name"]
        print(f"  ✓ Added {r['name']} ({r.get('products') or '?'} products)")
    names = {k: v for k, v in names.items() if k in cats}
    search = questionary.text("Also a search term? (e.g. hoodie — blank = none):", default=cur.get("search", "")).ask()
    if search is None:
        return None
    if not cats and not search.strip():
        print("  Pick at least one section or a search term.")
        return None
    hunt = {"name": name.strip(), **({"categories": cats} if cats else {}), **({"categoryNames": names} if names else {}),
            **({"search": search.strip()} if search.strip() else {})}
    if search.strip():
        dept = questionary.select("Search results from which department?", choices=["men's", "women's", "any (kids skipped)"],
                                  default=(cur.get("departments") or ["men's"])[0] if cur.get("departments") else "men's").ask()
        if dept is None:
            return None
        if dept != "any (kids skipped)":
            hunt["departments"] = [dept]
    print("  Sizes: tops use S/M/L/XL…, bottoms use waist sizes (e.g. 32) — list both if you want both.")
    sizes = questionary.text("Your sizes (comma-separated; blank = any size in stock):", default=", ".join(cur.get("sizes", ["L"]))).ask()
    if sizes is None:
        return None
    if _words(sizes):
        hunt["sizes"] = _words(sizes)
        lengths = questionary.text("Lengths (e.g. Regular, or 32 for jeans; blank = any):", default=", ".join(cur.get("lengths", ["Regular"]))).ask()
        if lengths is None:
            return None
        if _words(lengths):
            hunt["lengths"] = _words(lengths)
    pct = questionary.text("Alert at what % off or more? (vs the original price, after app price / extra % in bag):",
                           default=str(cur.get("minPercentOff", 60)), validate=lambda v: v.isdigit() and 0 <= int(v) <= 100 or "0-100").ask()
    if pct is None:
        return None
    hunt["minPercentOff"] = int(pct)
    maxp = questionary.text("…or anything at/under this price ($, blank = no):", default=str(cur.get("maxPrice", "")),
                            validate=lambda v: v.strip() == "" or v.replace(".", "", 1).isdigit() or "a number like 15").ask()
    if maxp is None:
        return None
    if maxp.strip():
        hunt["maxPrice"] = float(maxp)
    inc = questionary.text("Only items named… (comma-separated, e.g. hoodie, sweater; blank = everything):", default=", ".join(cur.get("include", []))).ask()
    exc = questionary.text("Never items named… (e.g. tank, sock; blank = none):", default=", ".join(cur.get("exclude", []))).ask()
    if inc is None or exc is None:
        return None
    if _words(inc):
        hunt["include"] = _words(inc)
    if _words(exc):
        hunt["exclude"] = _words(exc)
    print("  Deal alerts go to Discord only (your phone stays for restocks).")
    picked = pick_anf_discord(cur.get("discord", []))
    if not picked:
        print("  A deal hunt needs a Discord webhook — not saved.")
        return None
    hunt["discord"] = picked
    return hunt

def edit_anf_deals(config):
    """Deal hunter: scans whole sections for new deals, markdowns and possible price errors in your size."""
    anf = anf_config(config)
    while True:
        hunts = anf.get("deals", [])
        print("\n  Deal hunts" + (f" (a scan every {anf.get('dealIntervalRangeMinutes', [20, 30])[0]}–{anf.get('dealIntervalRangeMinutes', [20, 30])[1]} min):" if hunts else ": none yet"))
        for h in hunts:
            print(f"    • {format_anf_hunt(h)}")
        fl = anf.get("dealFastLaneMinutes", [3, 6])
        print(f"  Fast lane (cheapest 90 of each section): {'off' if fl is False else f'every {fl[0]}–{fl[1]} min'}")
        action = questionary.select("Deal hunter:", choices=["Add hunt", "Edit hunt", "Remove hunt", "Scan speed", "Fast lane (catch price errors in minutes)", "← Back"]).ask()
        if not action or action == "← Back":
            return
        if action == "Add hunt":
            h = ask_anf_hunt()
            if not h:
                continue
            if any(x["name"] == h["name"] for x in hunts):
                print("  A hunt with that name already exists.")
                continue
            anf["deals"] = hunts + [h]
        elif action in ("Edit hunt", "Remove hunt"):
            if not hunts:
                print("  No hunts yet.")
                continue
            i = questionary.select("Which hunt?", choices=[questionary.Choice(format_anf_hunt(h), value=n) for n, h in enumerate(hunts)] + ["← Back"]).ask()
            if i is None or i == "← Back":
                continue
            if action == "Remove hunt":
                if not questionary.confirm(f"Remove {hunts[i]['name']}?", default=False).ask():
                    continue
                hunts.pop(i)
                if hunts:
                    anf["deals"] = hunts
                else:
                    anf.pop("deals", None)
            else:
                h = ask_anf_hunt(hunts[i])
                if not h:
                    continue
                hunts[i] = h
                anf["deals"] = hunts
        elif action.startswith("Fast lane"):
            on = questionary.confirm("Check each section's 90 cheapest items between full scans? (catches price errors + deep markdowns in minutes)",
                                     default=anf.get("dealFastLaneMinutes", [3, 6]) is not False).ask()
            if on is None:
                continue
            if not on:
                anf["dealFastLaneMinutes"] = False
            else:
                r = anf.get("dealFastLaneMinutes") or [3, 6]
                lo = questionary.text("Shortest wait (minutes, ≥ 2):", default=str(r[0]), validate=lambda v: v.isdigit() and int(v) >= 2 or "at least 2").ask()
                hi = questionary.text("Longest wait (minutes):", default=str(r[1]), validate=lambda v: v.isdigit() and int(v) <= 60 or "at most 60").ask()
                if lo is None or hi is None or int(hi) <= int(lo):
                    print("  Longest must be more than shortest.")
                    continue
                if [int(lo), int(hi)] == [3, 6]:
                    anf.pop("dealFastLaneMinutes", None)
                else:
                    anf["dealFastLaneMinutes"] = [int(lo), int(hi)]
        elif action == "Scan speed":
            r = anf.get("dealIntervalRangeMinutes", [20, 30])
            lo = questionary.text("Shortest wait between scans (minutes, ≥ 10):", default=str(r[0]), validate=lambda v: v.isdigit() and int(v) >= 10 or "at least 10").ask()
            hi = questionary.text("Longest wait (minutes):", default=str(r[1]), validate=lambda v: v.isdigit() and int(v) <= 240 or "at most 240").ask()
            if lo is None or hi is None:
                continue
            if int(hi) <= int(lo):
                print("  Longest must be more than shortest.")
                continue
            anf["dealIntervalRangeMinutes"] = [int(lo), int(hi)]
        save_config(config)
        print("  ✓ Saved. Deploy (push → Fly) to apply it.")

def edit_anf_price_target(config):
    """Discord message when a watched item's price drops (any markdown) or hits your target."""
    watches = anf_config(config)["watches"]
    if not watches:
        print("  No A&F watches.")
        return
    i = questionary.select(
        "Price target for which watch?",
        choices=[questionary.Choice(format_anf_watch(w), value=n) for n, w in enumerate(watches)] + ["← Back"],
    ).ask()
    if i is None or i == "← Back":
        return
    w = watches[i]
    if not w.get("discord"):
        print("  This watch has no Discord webhook — price alerts go to Discord only. Add one first (Discord webhooks for a watch).")
        return
    print("  Every markdown on this item is posted to its Discord channel; a target adds a 🎯 alert when the price reaches it.")
    t = questionary.text("Target price ($, blank = no target):", default=str(w.get("targetPrice", "")),
                         validate=lambda v: v.strip() == "" or v.replace(".", "", 1).isdigit() or "a number like 60").ask()
    if t is None:
        return
    if t.strip():
        w["targetPrice"] = float(t)
    else:
        w.pop("targetPrice", None)
    save_config(config)
    print(f"  ✓ {format_anf_watch(w)}")
    print("  Deploy (push → Fly) to apply it.")

def edit_anf_account_alerts(config):
    """Coupons (new / expiring) + your bag (price drops, sold out, coupon unlocked) → Discord."""
    anf = anf_config(config)
    cur = anf.get("accountAlerts", {})
    print("  Uses the A&F sign-in already on the server (A&F account → Sign in on this Mac → send to Fly).")
    print("  Posts: every coupon/reward on your account (once), new ones, 3-day + 1-day expiry reminders,")
    print("         price drops / sold out / back in stock for items in your bag, and when your bag unlocks a coupon.")
    on = questionary.confirm("Turn coupon + bag alerts on?", default=bool(cur)).ask()
    if on is None:
        return
    if not on:
        anf.pop("accountAlerts", None)
    else:
        picked = pick_anf_discord(cur.get("discord", []))
        if not picked:
            print("  Needs a Discord webhook — not saved.")
            return
        anf["accountAlerts"] = {"discord": picked, **({"intervalRangeMinutes": cur["intervalRangeMinutes"]} if cur.get("intervalRangeMinutes") else {})}
    save_config(config)
    print("  ✓ Saved. Deploy (push → Fly) to apply it.")

def edit_anf_keywords(config):
    """Keyword search: catch the item if A&F re-lists it as a new product (new id / SKUs)."""
    watches = anf_config(config)["watches"]
    if not watches:
        print("  No A&F watches.")
        return
    i = questionary.select(
        "Keyword search for which watch?",
        choices=[questionary.Choice(format_anf_watch(w), value=n) for n, w in enumerate(watches)] + ["← Back"],
    ).ask()
    if i is None or i == "← Back":
        return
    w = watches[i]
    print("  Every few minutes the server searches A&F for these words. A NEW product whose name")
    print("  contains them gets an alert right away and is then watched for this watch's sizes.")
    if w.get("keywords") and questionary.confirm(f"Turn OFF keyword search \"{w['keywords']['search']}\"?", default=False).ask():
        w.pop("keywords", None)
        save_config(config)
        print(f"  ✓ {format_anf_watch(w)}")
        return
    current = w.get("keywords") or {}
    default_term = current.get("search") or " ".join(w["name"].lower().split()[:2])
    term = (questionary.text("Search for (what you'd type in A&F's search):", default=default_term).ask() or "").strip()
    if len(term) < 3:
        print("  ✗ Need at least 3 characters — unchanged")
        return
    words = (questionary.text(
        "Product name must contain (comma-separated; usually the same):",
        default=", ".join(current.get("nameIncludes") or [term]),
    ).ask() or term)
    phrases = [p.strip() for p in words.split(",") if p.strip()] or [term]
    kids = bool(questionary.confirm("Include kids' items?", default=current.get("includeKids", False)).ask())
    cart = bool(questionary.confirm(
        "Auto-add found items to your bag when in stock? Applies to items already found too. (No = alert only; avoids lookalikes in your bag)",
        default=current.get("autoCart", False),
    ).ask())
    kw = {"search": term}
    if phrases != [term]:
        kw["nameIncludes"] = phrases
    if kids:
        kw["includeKids"] = True
    if cart:
        kw["autoCart"] = True
    w["keywords"] = kw
    save_config(config)
    print(f"  ✓ {format_anf_watch(w)}")
    print("  Deploy (push → Fly) to start it.")

def remove_anf_watch(config):
    watches = anf_config(config)["watches"]
    if not watches:
        print("  No A&F watches.")
        return
    choice = questionary.select(
        "Remove which watch?",
        choices=[questionary.Choice(format_anf_watch(w), value=i) for i, w in enumerate(watches)] + ["← Back"],
    ).ask()
    if choice is None or choice == "← Back":
        return
    removed = watches.pop(choice)
    save_config(config)
    print(f"  ✓ Removed {format_anf_watch(removed)}")

def anf_pace_text(anf, key, default):
    """'47–103s' style label for a check speed (range if set, else ±25% around the base)."""
    rng = anf.get(ANF_RANGE_KEYS[key])
    if rng:
        return f"{rng[0]}–{rng[1]}s"
    base = anf.get(key, default)
    return f"~{base}s"

ANF_RANGE_KEYS = {"intervalSeconds": "intervalRangeSeconds", "storeIntervalSeconds": "storeIntervalRangeSeconds"}

def change_anf_interval(config, key, label, minimum, default):
    """Asks for the fastest and slowest wait; each check picks a fresh random wait in between."""
    anf = anf_config(config)
    rng = anf.get(ANF_RANGE_KEYS[key]) or [round(anf.get(key, default) * 0.75), round(anf.get(key, default) * 1.25)]
    print(f"  Each check waits a random time between your fastest and slowest, leaning short and never repeating a rhythm.")
    lo = questionary.text(f"{label} — fastest wait in seconds (min {minimum}):", default=str(rng[0])).ask()
    hi = questionary.text(f"{label} — slowest wait in seconds:", default=str(rng[1])).ask()
    try:
        lo, hi = max(minimum, int(lo)), int(hi)
        if hi <= lo or hi > 1800:
            raise ValueError
    except Exception:
        print(f"  ✗ Need two whole numbers with slowest > fastest (max 1800) — unchanged")
        return
    anf[ANF_RANGE_KEYS[key]] = [lo, hi]
    anf[key] = round((lo + hi) / 2)
    save_config(config)
    print(f"  ✓ {label}: random {lo}–{hi}s between checks")

def show_anf_report():
    """Reads the monitor's check journal on Fly: every check, gap, failure, alert and restart."""
    window = questionary.select("Report for:", choices=["Last 12 hours", "Last 24 hours", "Last 3 days", "Last 7 days"]).ask()
    if not window:
        return
    hours = {"Last 12 hours": 12, "Last 24 hours": 24, "Last 3 days": 72, "Last 7 days": 168}[window]
    app = fly_app()
    if not app:
        print("  ✗ No fly.toml found — can't tell which Fly app to read.")
        return
    print("  Reading the check journal on Fly…")
    r = subprocess.run(
        ["fly", "ssh", "console", "-a", app, "-C", f"sh -c 'cd /app && node dist/anf/journal.js {hours}'"],
        capture_output=True, text=True, cwd=REPO_ROOT,
    )
    out = "\n".join(l for l in r.stdout.splitlines() if not l.startswith("Connecting to"))
    if r.returncode != 0 or not out.strip():
        print(f"  ✗ Couldn't read it ({(r.stderr or r.stdout).strip()[-300:] or 'no output'}). Logged in? Try: fly auth login")
        return
    print()
    for line in out.splitlines():
        print(f"  {line}")

def anf_menu(config):
    while True:
        # Re-read from disk every time: never save a stale in-memory copy over edits made
        # elsewhere (another CLI window, a manual edit, a deploy prep).
        config.clear()
        config.update(load_config())
        anf = anf_config(config)
        print(f"\n  Abercrombie & Fitch — online every {anf_pace_text(anf, 'intervalSeconds', ANF_DEFAULT_INTERVAL)} · in-store every {anf_pace_text(anf, 'storeIntervalSeconds', ANF_DEFAULT_STORE_INTERVAL)}")
        if anf["watches"]:
            for i, w in enumerate(anf["watches"]):
                print(f"    {i + 1}. {format_anf_watch(w)}")
        else:
            print("    (no watches yet)")

        action = questionary.select(
            "Action:",
            choices=["What happened? (monitor report)", "Add watch", "In-store stores for a watch", "Discord webhooks for a watch",
                     "Auto-cart for a watch", "Stock-change pings for a watch", "Keyword search for a watch", "Deal hunter (best prices in your size)", "Price target for a watch", "Coupons + bag alerts", "Remove watch", "Online check speed", "In-store check speed", "Discord name & avatar",
                     "A&F account (auto-cart sign-in)", "← Back"],
        ).ask()
        if not action or action == "← Back":
            break
        elif action.startswith("What happened"):
            show_anf_report()
        elif action == "Add watch":
            add_anf_watch(config)
        elif action == "In-store stores for a watch":
            edit_anf_stores(config)
        elif action == "Discord webhooks for a watch":
            edit_anf_discord(config)
        elif action == "Discord name & avatar":
            edit_anf_discord_style(config)
        elif action == "Auto-cart for a watch":
            edit_anf_auto_cart(config)
        elif action == "Stock-change pings for a watch":
            edit_anf_stock_changes(config)
        elif action == "Keyword search for a watch":
            edit_anf_keywords(config)
        elif action.startswith("Deal hunter"):
            edit_anf_deals(config)
        elif action == "Price target for a watch":
            edit_anf_price_target(config)
        elif action == "Coupons + bag alerts":
            edit_anf_account_alerts(config)
        elif action.startswith("A&F account"):
            edit_anf_account(config)
        elif action == "Remove watch":
            remove_anf_watch(config)
        elif action == "Online check speed":
            change_anf_interval(config, "intervalSeconds", "Online check", 20, ANF_DEFAULT_INTERVAL)
        elif action == "In-store check speed":
            change_anf_interval(config, "storeIntervalSeconds", "In-store check", 60, ANF_DEFAULT_STORE_INTERVAL)


# ── Deploy (push to GitHub master → GitHub Actions tests → Fly deploy) ───────

def git(*args):
    return subprocess.run(["git", *args], capture_output=True, text=True, cwd=REPO_ROOT)

# Files that may be dirty without affecting the deploy.
PUSH_IGNORED = {"config.json", ".DS_Store", ".env"}

def push_preflight():
    """Checks everything before a deploy. Returns (ok, notes). Blocks on anything that could
    break the server, leak private data, or silently deploy the wrong code."""
    notes = []

    branch = git("rev-parse", "--abbrev-ref", "HEAD").stdout.strip()
    if branch != "master":
        print(f"  ✗ You're on branch '{branch}'. Deploys go out from master — switch to master first.")
        return False, notes

    if git("fetch", "-q", "origin", "master").returncode != 0:
        print("  ✗ Couldn't reach GitHub (git fetch failed). Check your connection and try again.")
        return False, notes
    behind = int(git("rev-list", "--count", "HEAD..origin/master").stdout.strip() or 0)
    if behind:
        print(f"  ⚠ GitHub has {behind} newer commit(s) than your copy (e.g. code pushed from elsewhere).")
        if not questionary.confirm("Pull them in first (safe rebase, keeps your config changes)?", default=True).ask():
            print("  ✗ Not pushing — your copy is behind GitHub.")
            return False, notes
        pull = git("pull", "--rebase", "--autostash", "origin", "master")
        if pull.returncode != 0:
            git("rebase", "--abort")
            print(f"  ✗ Pull hit a conflict — nothing was changed. Ask Claude to sort it out.\n{pull.stderr.strip()[:400]}")
            return False, notes
        print("  ✓ Pulled latest from GitHub")

    check = subprocess.run(
        ["npx", "--no-install", "ts-node", "--transpile-only", "-e", "require('./src/config').loadConfig()"],
        capture_output=True, text=True, cwd=REPO_ROOT,
    )
    if check.returncode != 0:
        err = check.stderr.strip().splitlines() or ["unknown error"]
        msg = next((l.strip() for l in err if re.match(r"\s*Error: ", l)), err[-1].strip())
        print(f"  ✗ config.json would crash the server on startup:\n    {msg}")
        return False, notes
    notes.append("config.json passes the server's startup check")

    text = open(CONFIG_PATH).read()
    env = read_env_file()
    private = []
    if re.search(r"discord(?:app)?\.com/api/webhooks/\d+/", text):
        private.append("a Discord webhook URL")
    if re.search(r'"(latitude|longitude)"\s*:', text):
        private.append("map coordinates")
    for key in ("ANF_STORE_LOCATION", "ANF_STORE_ZIP", "ANF_EMAIL", "ANF_PASSWORD", "ANF_SESSION"):
        val = env.get(key, "").strip()
        if val and val in text:
            private.append(f"your {key}")
    if private:
        print(f"  ✗ config.json contains {', '.join(private)} — the GitHub repo is PUBLIC. Not pushing.")
        print("    Secrets/location belong in .env + Fly secrets (the CLI store/Discord setup does this).")
        return False, notes
    notes.append("no webhooks, coordinates or zip in config.json")

    dirty = []
    for line in git("status", "--porcelain").stdout.splitlines():
        path = line[3:].strip().strip('"')
        if path in PUSH_IGNORED or path.startswith(("data/", "node_modules", "dist/")):
            continue
        dirty.append(line.strip())
    if dirty:
        print("  ⚠ These changes are NOT committed and will NOT deploy (this push only sends config.json):")
        for d in dirty[:15]:
            print(f"      {d}")
        print("    If you meant to ship code changes, ask Claude to commit them first.")
        if not questionary.confirm("Push config.json only anyway?", default=False).ask():
            print("  ✗ Not pushing.")
            return False, notes

    config = json.loads(text)
    needed = {"NTFY_TOPIC"}
    anf = config.get("anf", {})
    for w in anf.get("watches", []):
        needed.update(f"DISCORD_WEBHOOK_{l}" for l in w.get("discord", []))
        if w.get("stores"):
            needed.add("ANF_STORE_LOCATION")
        if w.get("autoCart"):
            needed.update({"ANF_EMAIL", "ANF_PASSWORD"})
            if env.get("ANF_SESSION"):
                needed.add("ANF_SESSION")
    names = fly_secret_names()
    if names is None:
        print("  ⚠ Couldn't read Fly secrets (run `fly auth login`) — skipping that check.")
    else:
        missing = sorted(needed - names)
        if "NTFY_TOPIC" in missing:
            print("  ✗ NTFY_TOPIC isn't set on Fly — the server would refuse to start. Set it first.")
            return False, notes
        fixable = {k: env[k] for k in missing if env.get(k)}
        if "ANF_STORE_LOCATION" in fixable and env.get("ANF_STORE_LOCATION_LABEL"):
            fixable["ANF_STORE_LOCATION_LABEL"] = env["ANF_STORE_LOCATION_LABEL"]
        if fixable:
            print(f"  ⚠ Fly is missing {', '.join(k for k in missing if k in fixable)} (found in your .env).")
            sync_env_to_server(fixable, "the missing settings")
            names = fly_secret_names() or names
        still = sorted(needed - names)
        if still:
            print(f"  ⚠ Still missing on Fly: {', '.join(still)} — those features will be OFF on the server.")
            if not questionary.confirm("Push anyway?", default=False).ask():
                print("  ✗ Not pushing.")
                return False, notes
        else:
            notes.append("all needed settings exist on Fly")
    return True, notes

def deploy_to_fly():
    print("\n  Checking everything before deploying...")
    ok, notes = push_preflight()
    if not ok:
        return
    for n in notes:
        print(f"  ✓ {n}")

    config_changed = bool(git("status", "--porcelain", "config.json").stdout.strip())
    ahead = int(git("rev-list", "--count", "origin/master..HEAD").stdout.strip() or 0)
    if not config_changed and ahead == 0:
        print("  Nothing new to deploy — GitHub/Fly already have this exact version.")
        return

    print("\n  About to deploy:")
    if config_changed:
        print("    • config.json changes:")
        for line in git("diff", "--stat", "config.json").stdout.strip().splitlines():
            print(f"        {line}")
    if ahead:
        print(f"    • {ahead} already-committed change(s):")
        for line in git("log", "--oneline", "origin/master..HEAD").stdout.strip().splitlines():
            print(f"        {line}")
    if not questionary.confirm("Push to GitHub master now? (GitHub Actions runs the tests, then deploys to Fly)", default=True).ask():
        print("  Cancelled — nothing pushed.")
        return

    if config_changed:
        msg = questionary.text("Commit message:", default="Update monitor config").ask()
        if not msg:
            print("  Cancelled — nothing pushed.")
            return
        git("add", "config.json")
        commit = git("commit", "-m", msg)
        if commit.returncode != 0:
            print(f"  ✗ Commit failed:\n{commit.stderr.strip()}")
            return
        print(f"  ✓ Committed: {msg}")

    push = git("push", "origin", "master")  # never --force
    if push.returncode == 0:
        print("  ✓ Pushed — GitHub Actions is testing, then deploying to Fly (~1 min)")
        app = fly_app() or "mini-shopify-monitor-ap"
        if questionary.confirm("Watch the deploy here until it finishes?", default=True).ask():
            subprocess.run(["sleep", "6"])
            run = subprocess.run(["gh", "run", "list", "-w", "Fly Deploy", "-L", "1", "--json", "databaseId", "-q", ".[0].databaseId"],
                                 capture_output=True, text=True, cwd=REPO_ROOT).stdout.strip()
            if run:
                subprocess.run(["gh", "run", "watch", run, "--exit-status", "--interval", "10"], cwd=REPO_ROOT)
            else:
                print("  (Couldn't find the run — check the Actions tab on GitHub.)")
        print(f"  Logs: fly logs -a {app}")
    else:
        print(f"  ✗ Push failed — nothing deployed:\n{push.stderr.strip()[:500]}")


# ── Main loop ─────────────────────────────────────────────────────────────────

def main():
    while True:
        config = load_config()
        n = len(config["stores"])
        store_label = ", ".join(s["name"] for s in config["stores"]) if n else "none"

        print(f"\n── Shopify Monitor  [{n} store{'s' if n != 1 else ''}: {store_label}] ──")

        action = questionary.select(
            "What would you like to do?",
            choices=["Add store", "Edit store", "Delete store", "Discover categories", "A&F watches", "Cart link settings", "Shipping info", "Deploy (push → Fly)", "Exit"],
        ).ask()

        if not action or action == "Exit":
            print("Bye.")
            break
        elif action == "Add store":
            add_store(config)
        elif action == "Edit store":
            edit_menu(config)
        elif action == "Delete store":
            delete_store(config)
        elif action == "Discover categories":
            discover_categories_flow(config)
        elif action == "A&F watches":
            anf_menu(config)
        elif action == "Cart link settings":
            edit_global_cart_links(config)
        elif action == "Shipping info":
            edit_shipping_info()
        elif action == "Deploy (push → Fly)":
            deploy_to_fly()


if __name__ == "__main__":
    main()
