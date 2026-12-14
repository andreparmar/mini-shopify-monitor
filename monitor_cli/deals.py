"""Deal hunter: whole sections / searches → every deal in your sizes (Discord only)."""
from . import ui
from .anf_common import anf_config, pick_anf_discord, run_anf_node
from .store import load_config, save_config

PRESETS = [
    ("Men's — everything full price + sale", "12202"), ("Men's clearance", "12204"), ("Men's new arrivals", "12835"),
    ("Women's — everything full price + sale", "12203"), ("Women's clearance", "12205"), ("Women's new arrivals", "12266"),
]
PRESET_IDS = [cid for _, cid in PRESETS]

def _words(text):
    return [w.strip() for w in (text or "").split(",") if w.strip()]

def section_names(h):
    names = {cid: label.split(" —")[0] for label, cid in PRESETS}
    names.update(h.get("categoryNames", {}))
    return [names.get(c, f"category {c}") for c in h.get("categories", [])] + ([f'search "{h["search"]}"'] if h.get("search") else [])

def hunt_rule(h):
    rule = f"{h.get('minPercentOff', 60)}%+ off"
    if h.get("maxPrice") is not None:
        rule += f" or ≤ ${h['maxPrice']:g}"
    return rule

def everyone_rule(h):
    e = h.get("everyone")
    if e is None:
        return "off"
    parts = ["price errors"] + ([f"{e['percentOff']}%+ off"] if "percentOff" in e else []) + ([f"price falls {e['drop']}%+"] if "drop" in e else [])
    return ", ".join(parts)

def hunt_sizes(h):
    tops = "/".join(h["sizes"]) if h.get("sizes") else "any size"
    if h.get("bottomSizes"):
        tops = f"tops {tops} · bottoms {'/'.join(h['bottomSizes'])}"
    if h.get("lengths") and (h.get("sizes") or h.get("bottomSizes")):
        tops += f"  ({'/'.join(h['lengths'])})"
    return tops

def watch_stores(config):
    """The stores your watches use (the same picked stores for deals)."""
    for w in anf_config(config).get("watches", []):
        if w.get("stores"):
            return w["stores"]
    return None

def store_names(st):
    nums = st.get("storeNumbers", [])
    if not nums:
        return f"every store within {st.get('radiusMiles', 55)} mi"
    names = st.get("storeNames", {})
    return ", ".join(names.get(n, f"store #{n}") for n in nums)

def ask_hunt(current=None, config=None):
    cur = current or {}
    name = ui.ask("Name for this hunt:", default=cur.get("name", "Men's deals"))
    if not name:
        return None
    cats = ui.checkbox("Scan which A&F sections?", [(label, cid, cid in cur.get("categories", ["12202", "12204"])) for label, cid in PRESETS])
    if cats is None:
        return None
    names = dict(cur.get("categoryNames", {}))
    extra = [c for c in cur.get("categories", []) if c not in PRESET_IDS]
    if extra:
        keep = ui.checkbox("Keep these sections you added by link?", [(names.get(c, f"category {c}"), c, True) for c in extra])
        if keep is None:
            return None
        cats += keep
    while ui.confirm("Add a section by pasting an A&F category link? (kids, jeans, a sale page…)", default=False):
        link = ui.ask("A&F category page link:")
        if not link:
            break
        r = run_anf_node("category.ts", [link.strip()], "Reading that page")
        if r.get("error"):
            ui.err(r["error"])
            continue
        if r["id"] not in cats:
            cats.append(r["id"])
        names[r["id"]] = r["name"]
        ui.ok(f"Added {r['name']} ({r.get('products') or '?'} products)")
    names = {k: v for k, v in names.items() if k in cats}
    search = ui.ask("Also a search term? (e.g. hoodie — blank = none):", default=cur.get("search", ""))
    if search is None:
        return None
    if not cats and not search.strip():
        ui.err("Pick at least one section or a search term.")
        return None
    hunt = {"name": name.strip(), **({"categories": cats} if cats else {}), **({"categoryNames": names} if names else {}),
            **({"search": search.strip()} if search.strip() else {})}
    if search.strip():
        dept = ui.menu("Search results from which department?", [("Men's", "men's"), ("Women's", "women's"), ("Any (kids skipped)", "any")], back=None)
        if dept is None:
            return None
        if dept != "any":
            hunt["departments"] = [dept]
    ui.hint("Commas, spaces optional. Bottoms = pants, jeans, shorts, joggers, sweatpants, skirts, swim trunks (by item name).")
    sizes = ui.ask("Sizes for tops + everything else (e.g. L, XL — blank = any size):", default=", ".join(cur.get("sizes", ["L"])))
    if sizes is None:
        return None
    if _words(sizes):
        hunt["sizes"] = _words(sizes)
    bottoms = ui.ask("Sizes for bottoms (e.g. M, L, 32, 33 — blank = same as tops):", default=", ".join(cur.get("bottomSizes", [])))
    if bottoms is None:
        return None
    if _words(bottoms):
        hunt["bottomSizes"] = _words(bottoms)
    if hunt.get("sizes") or hunt.get("bottomSizes"):
        lengths = ui.ask("Lengths (e.g. Regular, or 32 for jeans; blank = any):", default=", ".join(cur.get("lengths", ["Regular"])))
        if lengths is None:
            return None
        if _words(lengths):
            hunt["lengths"] = _words(lengths)
    pct = ui.ask("Alert at what % off or more? (after app price / extra % in bag)", default=str(cur.get("minPercentOff", 60)),
                 validate=lambda v: (v.isdigit() and 0 <= int(v) <= 100) or "0-100")
    if pct is None:
        return None
    hunt["minPercentOff"] = int(pct)
    maxp = ui.ask("…or anything at/under this price ($, blank = no):", default=str(cur.get("maxPrice", "")),
                  validate=lambda v: v.strip() == "" or v.replace(".", "", 1).isdigit() or "a number like 15")
    if maxp is None:
        return None
    if maxp.strip():
        hunt["maxPrice"] = float(maxp)
    inc = ui.ask("Only items named… (e.g. hoodie, sweater; blank = everything):", default=", ".join(cur.get("include", [])))
    exc = ui.ask("Never items named… (e.g. sock, underwear; blank = none):", default=", ".join(cur.get("exclude", [])))
    if inc is None or exc is None:
        return None
    if _words(inc):
        hunt["include"] = _words(inc)
    if _words(exc):
        hunt["exclude"] = _words(exc)
    ui.hint("@everyone: ping the whole Discord for the big ones (never on the first scan). Possible price errors always ping.")
    ev = cur.get("everyone")
    if ui.confirm("@everyone for the big ones?", default=ev is not None):
        num = lambda v: v.strip() == "" or (v.isdigit() and 1 <= int(v) <= 100) or "1-100, or blank"
        e_pct = ui.ask("@everyone at what % off or more? (blank = don't ping for % off)", default=str((ev or {}).get("percentOff", 80)), validate=num)
        e_drop = ui.ask("…or when the price falls this % or more since the last scan? (blank = no)", default=str((ev or {}).get("drop", 40)), validate=num)
        if e_pct is None or e_drop is None:
            return None
        hunt["everyone"] = {**({"percentOff": int(e_pct)} if e_pct.strip() else {}), **({"drop": int(e_drop)} if e_drop.strip() else {})}
    stores = cur.get("stores") or (watch_stores(config) if config else None)
    if stores:
        ui.hint(f"When a deal you were sent sells out online in your size, look at {store_names(stores)} and post if one has it.")
        on = ui.confirm("Check your stores when a deal sells out online?", default=True)
        if on is None:
            return None
        if on:
            hunt["stores"] = stores
    else:
        ui.hint("In-store check for sold-out deals: pick stores on a watch first (Watches → in-store), then edit this hunt.")
    ui.hint("Deal alerts go to Discord only (your phone stays for restocks).")
    picked = pick_anf_discord(cur.get("discord", []), purpose="these deals", allow_none=False)
    if not picked:
        ui.err("A deal hunt needs a Discord channel — not saved.")
        return None
    hunt["discord"] = picked
    return hunt

def show_hunt(h):
    ui.kv(
        [
            ["Sections", " + ".join(section_names(h))],
            ["Alert when", hunt_rule(h)],
            ["@everyone", everyone_rule(h)],
            ["Your sizes", hunt_sizes(h)],
            ["Only", ", ".join(h.get("include", [])) or "—"],
            ["Never", ", ".join(h.get("exclude", [])) or "—"],
            ["Back in size", "rechecked for a week after it sells out (3 days if your size was never in)"],
            ["In-store", store_names(h["stores"]) if h.get("stores") else "off"],
            ["Discord", ", ".join(h.get("discord", []))],
        ],
    )

def speed_settings(config):
    anf = anf_config(config)
    r = anf.get("dealIntervalRangeMinutes", [10, 15])
    ui.hint("Full scan = every product in every section (~4–10 min of gentle requests).")
    lo = ui.ask("Full scan — shortest wait between scans (minutes, ≥ 10):", default=str(r[0]), validate=lambda v: (v.isdigit() and int(v) >= 10) or "at least 10")
    hi = ui.ask("Full scan — longest wait (minutes):", default=str(r[1]), validate=lambda v: (v.isdigit() and int(v) <= 240) or "at most 240")
    if lo is None or hi is None:
        return
    if int(hi) <= int(lo):
        ui.err("Longest must be more than shortest — unchanged.")
        return
    anf["dealIntervalRangeMinutes"] = [int(lo), int(hi)]
    fl = anf.get("dealFastLaneMinutes", [2, 4])
    ui.hint("Fast lane = each section's 90 cheapest + 90 newest items between full scans: price errors, deep markdowns and items just moved to clearance, in minutes.")
    on = ui.confirm("Fast lane on?", default=fl is not False)
    if on is None:
        return
    if not on:
        anf["dealFastLaneMinutes"] = False
    else:
        fr = fl or [2, 4]
        flo = ui.ask("Fast lane — shortest wait (minutes, ≥ 2):", default=str(fr[0]), validate=lambda v: (v.isdigit() and int(v) >= 2) or "at least 2")
        fhi = ui.ask("Fast lane — longest wait (minutes):", default=str(fr[1]), validate=lambda v: (v.isdigit() and int(v) <= 60) or "at most 60")
        if flo is None or fhi is None or int(fhi) <= int(flo):
            ui.err("Longest must be more than shortest — fast lane unchanged.")
        elif [int(flo), int(fhi)] == [2, 4]:
            anf.pop("dealFastLaneMinutes", None)
        else:
            anf["dealFastLaneMinutes"] = [int(flo), int(fhi)]
    save_config(config)

def hunt_screen(i):
    while True:
        config = load_config()
        hunts = anf_config(config).get("deals", [])
        if i >= len(hunts):
            return
        h = hunts[i]
        ui.title(h["name"], "Deal hunt")
        show_hunt(h)
        action = ui.menu("Change:", [("Edit this hunt", "edit"), ("🗑  Remove this hunt", "remove")])
        if action is None:
            return
        if action == "remove":
            if ui.confirm(f"Remove {h['name']}?", default=False):
                hunts.pop(i)
                if not hunts:
                    anf_config(config).pop("deals", None)
                save_config(config)
                return
        elif action == "edit":
            new = ask_hunt(h, config)
            if new:
                hunts[i] = new
                save_config(config)

def deals_screen():
    while True:
        config = load_config()
        anf = anf_config(config)
        hunts = anf.get("deals", [])
        r = anf.get("dealIntervalRangeMinutes", [10, 15])
        fl = anf.get("dealFastLaneMinutes", [2, 4])
        ui.title("Deal hunter", f"Full scan every {r[0]}–{r[1]} min · fast lane {'off' if fl is False else f'every {fl[0]}–{fl[1]} min'} · Discord only")
        ui.table(["#", "Hunt", "Sections", "Alert when", "Sizes", "Discord"],
                 [[str(n + 1), h["name"], " + ".join(section_names(h)), hunt_rule(h), hunt_sizes(h), ", ".join(h.get("discord", []))] for n, h in enumerate(hunts)],
                 empty="no deal hunts yet")
        choice = ui.menu("Open a hunt, or:", [(f"{n + 1}. {h['name']}", n) for n, h in enumerate(hunts)] + [("➕ Add a hunt", "add"), ("⏱  Scan speed + fast lane", "speed")])
        if choice is None:
            return
        if choice == "add":
            h = ask_hunt(None, config)
            if h:
                if any(x["name"] == h["name"] for x in hunts):
                    ui.err("A hunt with that name already exists.")
                    continue
                anf["deals"] = hunts + [h]
                save_config(config)
        elif choice == "speed":
            speed_settings(config)
        else:
            hunt_screen(choice)
