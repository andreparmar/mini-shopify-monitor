"""Restock watches: list → pick one → change any of its settings. Add / remove."""
from . import ui
from .anf_common import (
    ANF_ALL, anf_account_saved, anf_config, ask_anf_auto_cart, format_anf_watch, pick_anf_discord, run_anf_lookup,
    run_anf_node, sku_label, watch_sizes, watch_stores,
)
from .store import load_config, read_env_file, save_config, sync_env_to_server, write_env_file


# ── Finding a product + its sizes / stores ─────────────────────────────────────

def _candidate_line(c):
    in_stock = sum(1 for s in c["skus"] if s["available"])
    stock = "sold out" if in_stock == 0 else f"{in_stock}/{len(c['skus'])} sizes in stock"
    tag = "  [hidden on site]" if c["hidden"] else ""
    color = f" — {c['color']}" if c["color"] else ""
    return f"{c['name']}{color}  {c['price']}  ({stock}){tag}"

def _ordered_skus(c):
    size_rank = {v: i for i, v in enumerate(c.get("sizes", []))}
    len_rank = {v: i for i, v in enumerate(c.get("lengths", []))}
    return sorted(c["skus"], key=lambda s: (len_rank.get(s.get("length"), 0), size_rank.get(s["size"], 99)))

def pick_candidate(result):
    if result.get("kind") == "error":
        ui.err(result.get("error"))
        return None
    if result["kind"] == "products":
        products = result["products"]
        if not products:
            ui.err("No products found on that page.")
            return None
        p = ui.menu("Pick a product:", [(f"{p['name']}  {p['price']}", p) for p in products])
        return pick_candidate(run_anf_lookup(p["pdpUrl"])) if p else None
    if not result["candidates"]:
        ui.err("No colorways found.")
        return None
    return ui.menu("Pick the exact item / colorway:", [(_candidate_line(c), c) for c in result["candidates"]])

def pick_sizes(c):
    """("all", []) | ("skus", [sku dicts]) | None if cancelled."""
    skus = _ordered_skus(c)
    choices = [("★ All sizes — alert on ANY size (also covers sizes A&F adds later)", ANF_ALL)]
    for s in skus:
        stock = f"{s['inventory']} online" if s["available"] else "sold out online"
        choices.append((f"{sku_label(s):<14} {stock}", s["shortSku"]))
    while True:
        picked = ui.checkbox("Sizes to watch:", choices)
        if picked is None:
            return None
        if not picked:
            ui.err("Check at least one size, or ★ All sizes (Ctrl-C to cancel).")
            continue
        if ANF_ALL in picked:
            return ("all", [])
        return ("skus", [s for s in skus if s["shortSku"] in picked])

def pick_stores(config, pdp_url, short_skus):
    """Zip → radius → 'all stores' or a pick. Returns a stores dict, False to skip, None if cancelled."""
    anf = anf_config(config)
    zip_code = ui.ask("Zip code to search stores near:", default=read_env_file().get("ANF_STORE_ZIP", ""))
    if zip_code is None:
        return None
    zip_code = zip_code.strip()
    if not zip_code:
        return False
    radius_raw = ui.ask("Search radius in miles:", default=str(anf.get("lastRadius", 75)))
    if radius_raw is None:
        return None
    try:
        radius = max(5, int(radius_raw))
    except Exception:
        radius = 75
    res = run_anf_node("storelist.ts", [zip_code, str(radius), pdp_url, ",".join(short_skus)], f"Finding A&F stores within {radius} mi of {zip_code}")
    if res.get("kind") != "stores":
        ui.err(f"Store lookup failed: {res.get('error')}")
        return False
    stores = res["stores"]
    if not stores:
        ui.err(f"No A&F stores within {radius} mi of {zip_code}. Try a bigger radius.")
        return False
    choices = [(f"★ All {len(stores)} stores within {radius} mi (plus any that open later)", ANF_ALL)]
    for st in stores:
        now = f"  · {st['units']} of your sizes now" if st["units"] else ""
        choices.append((f"{st['name']}, {st['state']} — {round(st['distanceMiles'])} mi{now}", st["storeNumber"]))
    while True:
        picked = ui.checkbox("Stores to watch:", choices)
        if picked is None:
            return None
        if picked:
            break
        ui.err("Check at least one store, or ★ All stores (Ctrl-C to cancel).")
    anf["lastRadius"] = radius
    loc = res["location"]
    # Home location is personal and config.json is in a PUBLIC repo — .env + Fly secrets only.
    env_pairs = {"ANF_STORE_ZIP": zip_code, "ANF_STORE_LOCATION": f"{loc['latitude']},{loc['longitude']}", "ANF_STORE_LOCATION_LABEL": loc["label"]}
    write_env_file(env_pairs)
    sync_env_to_server({k: env_pairs[k] for k in ("ANF_STORE_LOCATION", "ANF_STORE_LOCATION_LABEL")}, "store location")
    numbers = [] if ANF_ALL in picked else picked
    return {"radiusMiles": radius, "storeNumbers": numbers, "storeNames": {st["storeNumber"]: st["name"] for st in stores if st["storeNumber"] in numbers}}


# ── Add ─────────────────────────────────────────────────────────────────────────

def add_watch(config):
    ui.title("Add a restock watch", "Search by product name (e.g. home alone crew sweatshirt) or paste the product link.")
    query = ui.ask("Find:")
    if not query or not query.strip():
        return
    c = pick_candidate(run_anf_lookup(query.strip()))
    if not c:
        return
    picked = pick_sizes(c)
    if picked is None:
        return
    mode, skus = picked
    watch = {"name": c["name"], "pdpUrl": c["pdpUrl"], "productId": c["productId"], "sizes": [], "lengths": []}
    for key in ("color", "kicId", "imageUrl", "collectionId"):  # alerts keep photo/color/item # even if the page is challenged
        if c.get(key):
            watch[key] = c[key]
    if mode == "skus":
        watch["shortSkus"] = [s["shortSku"] for s in skus]
        watch["sizeLabels"] = [sku_label(s) for s in skus]
        size_rank = {v: i for i, v in enumerate(c.get("sizes", []))}
        watch["sizes"] = sorted({s["size"] for s in skus}, key=lambda v: size_rank.get(v, 99))
        watch["lengths"] = sorted({s["length"] for s in skus if s.get("length")})
    if ui.confirm("Also watch in-store stock near you?", default=True):
        stores = pick_stores(config, c["pdpUrl"], watch.get("shortSkus") or [s["shortSku"] for s in c["skus"]])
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
    name = ui.ask("Watch name:", default=c["name"])
    if not name:
        return
    watch["name"] = name.strip()
    anf_config(config)["watches"].append(watch)
    save_config(config)
    ui.ok(f"Watching {format_anf_watch(watch)}")


# ── One watch's settings ────────────────────────────────────────────────────────

def set_stores(config, w):
    if w.get("stores") and ui.menu("In-store:", [("Choose stores again", "pick"), ("Turn in-store off for this watch", "off")]) == "off":
        w.pop("stores", None)
        save_config(config)
        return
    store_skus = w.get("shortSkus")
    if not store_skus:
        res = run_anf_lookup(w["pdpUrl"])
        cand = next((c for c in res.get("candidates", []) if c["productId"] == w["productId"]), None)
        if not cand:
            ui.err("Couldn't read that product's sizes right now.")
            return
        store_skus = [s["shortSku"] for s in cand["skus"]]
    stores = pick_stores(config, w["pdpUrl"], store_skus)
    if stores:
        w["stores"] = stores
        save_config(config)

def set_discord(config, w):
    picked = pick_anf_discord(w.get("discord", []))
    if picked is None:
        return
    if picked:
        w["discord"] = picked
    else:
        w.pop("discord", None)
    save_config(config)

def toggle_auto_cart(config, w):
    if ask_anf_auto_cart(default=not w.get("autoCart", False)):
        w["autoCart"] = True
    else:
        w.pop("autoCart", None)
    save_config(config)

def toggle_stock_changes(config, w):
    on = ui.confirm('Ping on any stock change (e.g. "M Regular 12 → 11")? No = restock alerts only.', default=w.get("stockChanges", True))
    if on is None:
        return
    if on:
        w.pop("stockChanges", None)
    else:
        w["stockChanges"] = False
    save_config(config)

def set_price_target(config, w):
    if not w.get("discord"):
        ui.err("Price alerts go to Discord only — give this watch a Discord channel first.")
        return
    ui.hint("Every markdown on this item is posted to its Discord channel; a target adds a 🎯 alert when the price reaches it.")
    t = ui.ask("Target price ($, blank = no target):", default=str(w.get("targetPrice", "")),
               validate=lambda v: v.strip() == "" or v.replace(".", "", 1).isdigit() or "a number like 60")
    if t is None:
        return
    if t.strip():
        w["targetPrice"] = float(t)
    else:
        w.pop("targetPrice", None)
    save_config(config)

def set_keywords(config, w):
    ui.hint("Every few minutes the server searches A&F for these words. A NEW product whose name contains")
    ui.hint("them gets an alert right away and is then watched for this watch's sizes.")
    if w.get("keywords") and ui.confirm(f"Turn OFF keyword search \"{w['keywords']['search']}\"?", default=False):
        w.pop("keywords", None)
        save_config(config)
        return
    cur = w.get("keywords") or {}
    term = (ui.ask("Search for (what you'd type in A&F's search):", default=cur.get("search") or " ".join(w["name"].lower().split()[:2])) or "").strip()
    if len(term) < 3:
        ui.err("Need at least 3 characters — unchanged")
        return
    words = ui.ask("Product name must contain (comma-separated; usually the same):", default=", ".join(cur.get("nameIncludes") or [term])) or term
    phrases = [p.strip() for p in words.split(",") if p.strip()] or [term]
    kids = bool(ui.confirm("Include kids' items?", default=cur.get("includeKids", False)))
    cart = bool(ui.confirm("Auto-add found items to your bag when in stock? (applies to items already found too)", default=cur.get("autoCart", False)))
    kw = {"search": term}
    if phrases != [term]:
        kw["nameIncludes"] = phrases
    if kids:
        kw["includeKids"] = True
    if cart:
        kw["autoCart"] = True
    w["keywords"] = kw
    save_config(config)

def rename(config, w):
    name = ui.ask("Name:", default=w["name"])
    if name and name.strip():
        w["name"] = name.strip()
        save_config(config)

def show_watch(w):
    ui.kv(
        [
            ["Sizes", watch_sizes(w)],
            ["In-store", watch_stores(w) or ui.on_off(False)],
            ["Discord", ", ".join(w.get("discord", [])) or ui.on_off(False, off="phone only")],
            ["Auto-cart", ui.on_off(w.get("autoCart"))],
            ["Stock-change pings", ui.on_off(w.get("stockChanges", True))],
            ["Price target", f"${w['targetPrice']:g}" if w.get("targetPrice") is not None else ui.on_off(False, off="none (markdowns still posted)" if w.get("discord") else "none")],
            ["Keyword search", f"\"{w['keywords']['search']}\"" + (" + auto-cart" if w["keywords"].get("autoCart") else "") if w.get("keywords") else ui.on_off(False)],
            ["Product", w["pdpUrl"]],
        ],
    )

def watch_screen(i):
    while True:
        config = load_config()
        watches = anf_config(config)["watches"]
        if i >= len(watches):
            return
        w = watches[i]
        ui.title(w["name"], "Restock watch")
        show_watch(w)
        action = ui.menu("Change:", [
            ("In-store stores", set_stores), ("Discord channel", set_discord), ("Auto-cart on / off", toggle_auto_cart),
            ("Stock-change pings on / off", toggle_stock_changes), ("Price target (Discord)", set_price_target),
            ("Keyword search (catch it re-listed)", set_keywords), ("Rename", rename), ("🗑  Remove this watch", "remove"),
        ])
        if action is None:
            return
        if action == "remove":
            if ui.confirm(f"Remove {w['name']}?", default=False):
                watches.pop(i)
                save_config(config)
                return
            continue
        action(config, w)


def watches_screen():
    while True:
        config = load_config()
        watches = anf_config(config)["watches"]
        ui.title("Restock watches", "Online every 30–60s + in-store; alerts on your phone and Discord.")
        ui.table(
            ["#", "Watch", "Sizes", "In-store", "Discord", "Auto-cart", "Extras"],
            [[str(n + 1), w["name"], watch_sizes(w), watch_stores(w) or "—", ", ".join(w.get("discord", [])) or "—", ui.on_off(w.get("autoCart")),
              " ".join(x for x in [f"🎯${w['targetPrice']:g}" if w.get("targetPrice") is not None else "", "🔎" if w.get("keywords") else "",
                                   "" if w.get("stockChanges", True) else "no-stock-pings"] if x) or "—"]
             for n, w in enumerate(watches)],
            empty="no watches yet",
        )
        choice = ui.menu("Open a watch, or add one:", [(f"{n + 1}. {w['name']}", n) for n, w in enumerate(watches)] + [("➕ Add a watch", "add")])
        if choice is None:
            return
        if choice == "add":
            add_watch(config)
        else:
            watch_screen(choice)
