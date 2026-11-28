#!/usr/bin/env python3
import json
import os
import re
import subprocess
import sys
import urllib.request
from collections import Counter

try:
    import questionary
except ImportError:
    print("Installing questionary...")
    subprocess.check_call([sys.executable, "-m", "pip", "install", "questionary", "-q"])
    import questionary

REPO_ROOT = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(REPO_ROOT, "config.json")
ENV_PATH = os.path.join(REPO_ROOT, ".env")


# ── Config helpers ────────────────────────────────────────────────────────────

def load_config():
    with open(CONFIG_PATH) as f:
        return json.load(f)

def save_config(config):
    with open(CONFIG_PATH, "w") as f:
        json.dump(config, f, indent=2)
        f.write("\n")
    print("  ✓ config.json saved")


# ── Target helpers ────────────────────────────────────────────────────────────

def format_target(target):
    t = target["type"]
    if t == "all":
        return "All products"
    if t == "handle":
        return f"Handle: {target['value']}"
    if t == "variant_id":
        return f"Variant ID: {target['value']}"
    if t == "keywords":
        inc = " ".join(target.get("include", []))
        exc = " ".join(f"-{k}" for k in target.get("exclude", []))
        kws = " ".join(p for p in [inc, exc] if p)
        return f"Keywords: {kws}"
    if t == "product_type":
        return f"Product type: {target['value']}"
    return str(target)

def parse_keywords(raw):
    tokens = [t.strip() for t in raw.replace(",", " ").split() if t.strip()]
    include = [t for t in tokens if not t.startswith("-")]
    exclude = [t.lstrip("-") for t in tokens if t.startswith("-")]
    return include, exclude


# ── Catalog discovery ────────────────────────────────────────────────────────

CATEGORY_STOPWORDS = {
    "the", "a", "an", "of", "for", "with", "and", "in", "on", "by", "to", "new",
    "s", "m", "l", "xl", "xs", "xxl", "xxs", "2xl", "3xl", "os",
}

def normalize_store_url(raw):
    url = raw.strip().rstrip("/")
    url = re.sub(r"/products\.json.*$", "", url)
    return url

def fetch_products_json(store_url):
    url = f"{store_url.rstrip('/')}/products.json?limit=250"
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (compatible; restock-monitor/1.0)"})
    with urllib.request.urlopen(req, timeout=15) as resp:
        return json.loads(resp.read().decode())

def tokenize_title(title):
    words = re.findall(r"[a-zA-Z']+", title.lower())
    return [w for w in words if w not in CATEGORY_STOPWORDS and len(w) > 2]

def discover_categories(store_url):
    print(f"\n  Fetching catalog from {store_url}...")
    try:
        data = fetch_products_json(store_url)
    except Exception as e:
        print(f"  ✗ Failed to fetch products.json: {e}")
        return None

    products = data.get("products", [])
    if not products:
        print("  ✗ No products found")
        return None

    print(f"  ✓ Found {len(products)} products\n")

    type_counts = Counter((p.get("product_type") or "").strip() for p in products if (p.get("product_type") or "").strip())

    token_counts = Counter()
    for p in products:
        for tok in set(tokenize_title(p.get("title", ""))):
            token_counts[tok] += 1

    choices = []

    if type_counts:
        for name, count in type_counts.most_common():
            choices.append(questionary.Choice(f"[product type] {name}  ({count} products)", value=("product_type", name)))

    for word, count in token_counts.most_common(60):
        choices.append(questionary.Choice(f"[title word] {word}  ({count} product{'s' if count != 1 else ''})", value=("word", word)))

    if not choices:
        print("  No clear categories found — this catalog's titles/types are too varied to group automatically.")
        return None

    print("  ⚠ Press SPACE to check a box, then ENTER to confirm — arrow keys alone select nothing.\n")

    selected = questionary.checkbox(
        "Select categories to monitor (space to toggle, enter to confirm):",
        choices=choices,
    ).ask()

    if not selected:
        print("  Nothing was checked (remember: SPACE toggles, ENTER confirms) — no targets added.")
        return None

    return selected

def build_targets_from_selection(selected):
    targets = []
    include_words = []

    for kind, value in selected:
        if kind == "product_type":
            targets.append({"type": "product_type", "value": value})
        elif kind == "word":
            include_words.append(value)

    if include_words:
        exclude_raw = questionary.text(
            "Exclude any words from those title matches? (optional, space separated):",
            default="",
        ).ask()
        exclude_words = [w.strip() for w in (exclude_raw or "").split() if w.strip()]
        targets.append({"type": "keywords", "include": include_words, "exclude": exclude_words})

    return targets

def discover_categories_flow(config):
    print()
    raw_url = questionary.text(
        "Store URL or products.json link (e.g. https://alexzono.com or https://alexzono.com/products.json):"
    ).ask()
    if not raw_url or not raw_url.strip():
        return

    store_url = normalize_store_url(raw_url)

    selected = discover_categories(store_url)
    if not selected:
        return

    new_targets = build_targets_from_selection(selected)
    if not new_targets:
        return

    print("\n  Targets built:")
    for t in new_targets:
        print(f"    • {format_target(t)}")

    action = questionary.select(
        "What would you like to do with these targets?",
        choices=["Add as a new store", "Add to an existing store", "Don't save — just show me"],
    ).ask()

    if not action or action == "Don't save — just show me":
        return

    if action == "Add as a new store":
        name = questionary.text("Store name (slug):").ask()
        if not name or not name.strip():
            return
        if any(s["name"] == name.strip() for s in config["stores"]):
            print(f"  ✗ Store '{name}' already exists.")
            return

        interval_raw = questionary.text("Poll interval in seconds:", default="30").ask()
        try:
            interval = max(5, int(interval_raw))
        except Exception:
            interval = 30

        config["stores"].append({
            "name": name.strip(),
            "url": store_url,
            "intervalSeconds": interval,
            "targets": new_targets,
        })
        save_config(config)
        print(f"  ✓ Store '{name}' added with {len(new_targets)} discovered target(s)")

    elif action == "Add to an existing store":
        if not config["stores"]:
            print("  No stores configured.")
            return

        choice = questionary.select(
            "Select store:",
            choices=[s["name"] for s in config["stores"]] + ["← Back"],
        ).ask()
        if not choice or choice == "← Back":
            return

        store = next(s for s in config["stores"] if s["name"] == choice)
        store["targets"].extend(new_targets)
        save_config(config)
        print(f"  ✓ Added {len(new_targets)} target(s) to '{choice}'")


# ── Cart link helpers ──────────────────────────────────────────────────────────

CART_LINK_LABELS = {"off": "Off", "cart": "Cart", "checkout": "Cart & Checkout"}
CART_LINK_CHOICES = ["Off", "Cart", "Cart & Checkout"]
CART_LINK_FROM_LABEL = {v: k for k, v in CART_LINK_LABELS.items()}

def format_cart_links(cart_links):
    if not cart_links:
        return "(inherits global)"
    mode = cart_links.get("mode", "off")
    qty = cart_links.get("quantity", 1)
    return f"{CART_LINK_LABELS.get(mode, mode)}  (qty {qty})"

def prompt_cart_links(current):
    current_mode = (current or {}).get("mode", "off")
    current_qty = (current or {}).get("quantity", 1)

    mode_choice = questionary.select(
        "Cart link mode:",
        choices=CART_LINK_CHOICES,
        default=CART_LINK_LABELS.get(current_mode, "Off"),
    ).ask()
    if not mode_choice:
        return None

    mode = CART_LINK_FROM_LABEL[mode_choice]

    qty_raw = questionary.text("Cart quantity:", default=str(current_qty)).ask()
    try:
        quantity = max(1, int(qty_raw))
    except Exception:
        quantity = 1

    return {"mode": mode, "quantity": quantity}


# ── Add store ─────────────────────────────────────────────────────────────────

def add_store(config):
    print()
    name = questionary.text("Store name (slug, e.g. alexzono):").ask()
    if not name:
        return

    if any(s["name"] == name.strip() for s in config["stores"]):
        print(f"  ✗ Store '{name}' already exists.")
        return

    url = questionary.text("Store URL (e.g. https://alexzono.com):").ask()
    if not url:
        return

    interval_raw = questionary.text("Poll interval in seconds:", default="30").ask()
    try:
        interval = max(5, int(interval_raw))
    except Exception:
        interval = 30

    config["stores"].append({
        "name": name.strip(),
        "url": url.strip().rstrip("/"),
        "intervalSeconds": interval,
        "targets": [{"type": "all"}],
    })
    save_config(config)
    print(f"  ✓ Store '{name}' added — monitoring all products every {interval}s")


# ── Delete store ──────────────────────────────────────────────────────────────

def delete_store(config):
    if not config["stores"]:
        print("  No stores configured.")
        return

    choice = questionary.select(
        "Select store to delete:",
        choices=[s["name"] for s in config["stores"]] + ["← Back"],
    ).ask()

    if not choice or choice == "← Back":
        return

    confirmed = questionary.confirm(f"Delete '{choice}'?", default=False).ask()
    if confirmed:
        config["stores"] = [s for s in config["stores"] if s["name"] != choice]
        save_config(config)
        print(f"  ✓ Store '{choice}' deleted")


# ── Edit store ────────────────────────────────────────────────────────────────

def add_target(store):
    target_type = questionary.select(
        "Target type:",
        choices=["All products", "Handle", "Variant ID", "Product type", "Keywords", "Discover from catalog", "← Back"],
    ).ask()

    if not target_type or target_type == "← Back":
        return

    if target_type == "All products":
        store["targets"] = [t for t in store["targets"] if t["type"] != "all"]
        store["targets"].insert(0, {"type": "all"})
        print("  ✓ Set to monitor all products")

    elif target_type == "Handle":
        value = questionary.text("Product handle (e.g. some-product-slug):").ask()
        if value and value.strip():
            store["targets"].append({"type": "handle", "value": value.strip()})
            print(f"  ✓ Added handle: {value.strip()}")

    elif target_type == "Variant ID":
        value = questionary.text("Variant ID (numeric):").ask()
        if value and value.strip():
            store["targets"].append({"type": "variant_id", "value": value.strip()})
            print(f"  ✓ Added variant ID: {value.strip()}")

    elif target_type == "Product type":
        value = questionary.text("Product type (exact match, e.g. Hats):").ask()
        if value and value.strip():
            store["targets"].append({"type": "product_type", "value": value.strip()})
            print(f"  ✓ Added product type: {value.strip()}")

    elif target_type == "Keywords":
        print("  Enter keywords to match. Prefix with - to exclude. e.g.  hat trucker -kids -youth")
        raw = questionary.text("Keywords:").ask()
        if raw and raw.strip():
            include, exclude = parse_keywords(raw)
            store["targets"].append({"type": "keywords", "include": include, "exclude": exclude})
            inc_str = ", ".join(include) if include else "—"
            exc_str = ", ".join(exclude) if exclude else "—"
            print(f"  ✓ Added keywords  include: [{inc_str}]  exclude: [{exc_str}]")

    elif target_type == "Discover from catalog":
        selected = discover_categories(store["url"])
        if not selected:
            return
        new_targets = build_targets_from_selection(selected)
        if not new_targets:
            return
        store["targets"].extend(new_targets)
        for t in new_targets:
            print(f"  ✓ Added: {format_target(t)}")


def remove_target(store):
    if not store["targets"]:
        print("  No targets to remove.")
        return

    choices = [format_target(t) for t in store["targets"]] + ["← Back"]
    choice = questionary.select("Select target to remove:", choices=choices).ask()

    if not choice or choice == "← Back":
        return

    idx = next(i for i, t in enumerate(store["targets"]) if format_target(t) == choice)
    store["targets"].pop(idx)
    print(f"  ✓ Removed: {choice}")


def change_interval(store):
    val = questionary.text(
        "New poll interval in seconds:",
        default=str(store["intervalSeconds"]),
    ).ask()
    try:
        store["intervalSeconds"] = max(5, int(val))
        print(f"  ✓ Interval set to {store['intervalSeconds']}s")
    except Exception:
        print("  ✗ Invalid number — unchanged")


def edit_store_cart_links(store):
    current = store.get("cartLinks")
    action = questionary.select(
        "Cart links for this store:",
        choices=["Set override", "Clear override (use global)", "← Back"],
    ).ask()

    if not action or action == "← Back":
        return

    if action == "Clear override (use global)":
        store.pop("cartLinks", None)
        print("  ✓ Cleared override — this store now inherits the global cart link setting")
        return

    result = prompt_cart_links(current)
    if result:
        store["cartLinks"] = result
        print(f"  ✓ Store cart links set to: {format_cart_links(result)}")


def toggle_new_product_alerts(store):
    current = store.get("notifyNewProducts", True)
    choice = questionary.select(
        f"New-drop alerts (currently {'On' if current else 'Off'}):",
        choices=["On", "Off", "← Back"],
    ).ask()

    if not choice or choice == "← Back":
        return

    store["notifyNewProducts"] = (choice == "On")
    print(f"  ✓ New-drop alerts set to: {choice}")


def edit_store(store):
    while True:
        new_drops_state = "On" if store.get("notifyNewProducts", True) else "Off"
        print(f"\n  Store: {store['name']}  ({store['url']})  every {store['intervalSeconds']}s")
        print(f"  Cart links: {format_cart_links(store.get('cartLinks'))}")
        print(f"  New drops:  {new_drops_state}")
        print("  Targets:")
        for i, t in enumerate(store["targets"]):
            print(f"    {i + 1}. {format_target(t)}")

        action = questionary.select(
            "Action:",
            choices=["Add target", "Remove target", "Change interval", "Cart links override", "New-drop alerts", "← Back"],
        ).ask()

        if not action or action == "← Back":
            break
        elif action == "Add target":
            add_target(store)
        elif action == "Remove target":
            remove_target(store)
        elif action == "Change interval":
            change_interval(store)
        elif action == "Cart links override":
            edit_store_cart_links(store)
        elif action == "New-drop alerts":
            toggle_new_product_alerts(store)


def edit_menu(config):
    if not config["stores"]:
        print("  No stores configured.")
        return

    choice = questionary.select(
        "Select store to edit:",
        choices=[s["name"] for s in config["stores"]] + ["← Back"],
    ).ask()

    if not choice or choice == "← Back":
        return

    store = next(s for s in config["stores"] if s["name"] == choice)
    edit_store(store)
    save_config(config)


# ── Global cart links ─────────────────────────────────────────────────────────

def edit_global_cart_links(config):
    current = config.get("cartLinks")
    print(f"\n  Current global cart links: {format_cart_links(current)}")
    print("  (Per-store overrides take precedence — set via Edit store → Cart links override)")

    result = prompt_cart_links(current)
    if result:
        config["cartLinks"] = result
        save_config(config)
        print(f"  ✓ Global cart links set to: {format_cart_links(result)}")


# ── Shipping info (local .env, synced to Railway variables — never committed) ──

CHECKOUT_FIELDS = [
    ("CHECKOUT_EMAIL", "Email"),
    ("CHECKOUT_FIRST_NAME", "First name"),
    ("CHECKOUT_LAST_NAME", "Last name"),
    ("CHECKOUT_ADDRESS1", "Address line 1"),
    ("CHECKOUT_ADDRESS2", "Address line 2"),
    ("CHECKOUT_CITY", "City"),
    ("CHECKOUT_PROVINCE", "Province/State (2-letter, e.g. NY)"),
    ("CHECKOUT_ZIP", "ZIP/Postal code"),
    ("CHECKOUT_COUNTRY", "Country (2-letter, e.g. US)"),
    ("CHECKOUT_PHONE", "Phone"),
]

def read_env_file():
    values = {}
    if os.path.exists(ENV_PATH):
        with open(ENV_PATH) as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                key, _, val = line.partition("=")
                values[key.strip()] = val.strip()
    return values

def write_env_file(updates):
    lines = []
    seen = set()

    if os.path.exists(ENV_PATH):
        with open(ENV_PATH) as f:
            for line in f:
                raw = line.rstrip("\n")
                stripped = raw.strip()
                if stripped and not stripped.startswith("#") and "=" in stripped:
                    key = stripped.split("=", 1)[0].strip()
                    if key in updates:
                        lines.append(f"{key}={updates[key]}")
                        seen.add(key)
                        continue
                lines.append(raw)

    for key, val in updates.items():
        if key not in seen:
            lines.append(f"{key}={val}")

    with open(ENV_PATH, "w") as f:
        f.write("\n".join(lines) + "\n")

    print("  ✓ .env saved locally (gitignored — never committed)")

def format_shipping_summary(env):
    filled = sum(1 for key, _ in CHECKOUT_FIELDS if env.get(key))
    return f"{filled}/{len(CHECKOUT_FIELDS)} fields set"

def edit_shipping_info():
    env = read_env_file()
    print(f"\n  Shipping info — {format_shipping_summary(env)}")
    print("  Stored only in local .env (gitignored). Leave blank to clear a field.\n")

    updates = {}
    for key, label in CHECKOUT_FIELDS:
        current = env.get(key, "")
        val = questionary.text(f"{label}:", default=current).ask()
        if val is None:
            print("  Cancelled — no changes saved")
            return
        updates[key] = val.strip()

    write_env_file(updates)

    sync = questionary.confirm("Sync these values to Railway now?", default=True).ask()
    if sync:
        sync_shipping_to_railway(updates)

def sync_shipping_to_railway(values=None):
    if values is None:
        values = read_env_file()

    # Railway's CLI rejects `KEY=` with an empty value in `variable set`, so blank
    # fields have to go through `variable delete` instead to actually clear them.
    non_empty = [(key, values.get(key, "").strip()) for key, _ in CHECKOUT_FIELDS if values.get(key, "").strip()]
    empty_keys = [key for key, _ in CHECKOUT_FIELDS if not values.get(key, "").strip()]

    if non_empty:
        pairs = [f"{key}={val}" for key, val in non_empty]
        print("  Syncing to Railway (skipping auto-deploy)...")
        result = subprocess.run(
            ["railway", "variable", "set", *pairs, "--skip-deploys"],
            capture_output=True, text=True, cwd=REPO_ROOT,
        )
        if result.returncode != 0:
            print(f"  ✗ Sync failed:\n{result.stderr.strip()}")
            return
        print(f"  ✓ Railway variables updated ({len(non_empty)} field(s))")

    if empty_keys:
        existing = subprocess.run(
            ["railway", "variable", "list", "--kv"],
            capture_output=True, text=True, cwd=REPO_ROOT,
        )
        existing_keys = set()
        if existing.returncode == 0:
            for line in existing.stdout.splitlines():
                if "=" in line:
                    existing_keys.add(line.split("=", 1)[0])

        cleared = 0
        for key in empty_keys:
            if key in existing_keys:
                subprocess.run(
                    ["railway", "variable", "delete", key],
                    capture_output=True, text=True, cwd=REPO_ROOT,
                )
                cleared += 1
        if cleared:
            print(f"  ✓ Cleared {cleared} blank field(s) on Railway")

    redeploy = questionary.confirm("Redeploy now to apply?", default=True).ask()
    if redeploy:
        rd = subprocess.run(
            ["railway", "redeploy", "--yes"],
            capture_output=True, text=True, cwd=REPO_ROOT,
        )
        if rd.returncode == 0:
            print("  ✓ Redeploy triggered")
        else:
            print(f"  ✗ Redeploy failed:\n{rd.stderr.strip()}")


def sync_env_to_railway(pairs, what):
    """Pushes KEY=VALUE pairs to Railway variables (no redeploy). Secrets stay off GitHub."""
    pairs = {k: v for k, v in pairs.items() if v}
    if not pairs:
        return
    if not questionary.confirm(f"Sync {what} to Railway now?", default=True).ask():
        print(f"  (Not synced — the server won't have {what} until you sync.)")
        return
    result = subprocess.run(
        ["railway", "variable", "set", *[f"{k}={v}" for k, v in pairs.items()], "--skip-deploys"],
        capture_output=True, text=True, cwd=REPO_ROOT,
    )
    if result.returncode != 0:
        print(f"  ✗ Railway sync failed:\n{result.stderr.strip()}")
    else:
        print(f"  ✓ {what} synced to Railway ({', '.join(pairs)}) — applies on next deploy")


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
    return f"{w['name']}  [{sizes}]{stores}{discord}{cart}"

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
    # Home location is personal and config.json is in a PUBLIC repo — keep it in .env/Railway.
    env_pairs = {
        "ANF_STORE_ZIP": zip_code,
        "ANF_STORE_LOCATION": f"{loc['latitude']},{loc['longitude']}",
        "ANF_STORE_LOCATION_LABEL": loc["label"],
    }
    write_env_file(env_pairs)
    sync_env_to_railway({k: env_pairs[k] for k in ("ANF_STORE_LOCATION", "ANF_STORE_LOCATION_LABEL")}, "store location")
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
    """Asks for a label + webhook URL, stores it in .env (+ Railway). Returns the label or None."""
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
    sync_env_to_railway({key: url}, f"webhook {label}")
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
# Email + password live in .env + Railway variables only — the repo is public.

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
        choices=["Set email + password", "Turn auto-cart on/off for a watch", "Test sign-in (changes nothing)",
                 "Test add-to-bag (adds + removes a cheap tee)", "Sync account to Railway", "Remove account", "← Back"],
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
        if check_anf_account():
            sync_env_to_railway({"ANF_EMAIL": email.strip(), "ANF_PASSWORD": password}, "your A&F sign-in")
            if not any(w.get("autoCart") for w in anf_config(config)["watches"]):
                edit_anf_auto_cart(config)
        else:
            print("  Saved locally, NOT synced — fix the sign-in first (wrong details would make the server stop auto-cart).")
    elif action == "Turn auto-cart on/off for a watch":
        edit_anf_auto_cart(config)
    elif action == "Test sign-in (changes nothing)":
        if check_anf_account():
            print("  ✓ Sign-in works")
    elif action.startswith("Test add-to-bag"):
        if check_anf_account(roundtrip=True):
            print("  ✓ Auto-cart works end to end on your account")
    elif action == "Sync account to Railway":
        if not anf_account_saved():
            print("  ✗ Nothing saved to sync.")
            return
        sync_env_to_railway({"ANF_EMAIL": env["ANF_EMAIL"], "ANF_PASSWORD": env["ANF_PASSWORD"]}, "your A&F sign-in")
    elif action == "Remove account":
        if not questionary.confirm("Remove your A&F sign-in from .env? (Railway keeps it until you delete it there)", default=False).ask():
            return
        write_env_file({"ANF_EMAIL": "", "ANF_PASSWORD": ""})
        print("  ✓ Removed locally. To remove from the server: railway variable delete ANF_EMAIL ANF_PASSWORD")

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

def change_anf_interval(config, key, label, minimum, default):
    anf = anf_config(config)
    val = questionary.text(f"{label} — seconds between checks (min {minimum}):", default=str(anf.get(key, default))).ask()
    try:
        anf[key] = max(minimum, int(val))
        save_config(config)
        print(f"  ✓ {label} set to ~{anf[key]}s (randomized ±25% so it never looks robotic)")
    except Exception:
        print("  ✗ Invalid number — unchanged")

def anf_menu(config):
    while True:
        # Re-read from disk every time: never save a stale in-memory copy over edits made
        # elsewhere (another CLI window, a manual edit, a deploy prep).
        config.clear()
        config.update(load_config())
        anf = anf_config(config)
        print(f"\n  Abercrombie & Fitch — online every ~{anf['intervalSeconds']}s · in-store every ~{anf.get('storeIntervalSeconds', ANF_DEFAULT_STORE_INTERVAL)}s")
        if anf["watches"]:
            for i, w in enumerate(anf["watches"]):
                print(f"    {i + 1}. {format_anf_watch(w)}")
        else:
            print("    (no watches yet)")

        action = questionary.select(
            "Action:",
            choices=["Add watch", "In-store stores for a watch", "Discord webhooks for a watch", "Auto-cart for a watch",
                     "Remove watch", "Online check speed", "In-store check speed", "Discord name & avatar",
                     "A&F account (auto-cart sign-in)", "← Back"],
        ).ask()
        if not action or action == "← Back":
            break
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
        elif action.startswith("A&F account"):
            edit_anf_account(config)
        elif action == "Remove watch":
            remove_anf_watch(config)
        elif action == "Online check speed":
            change_anf_interval(config, "intervalSeconds", "Online check", 20, ANF_DEFAULT_INTERVAL)
        elif action == "In-store check speed":
            change_anf_interval(config, "storeIntervalSeconds", "In-store check", 60, ANF_DEFAULT_STORE_INTERVAL)


# ── Push to Railway ───────────────────────────────────────────────────────────

def git(*args):
    return subprocess.run(["git", *args], capture_output=True, text=True, cwd=REPO_ROOT)

def railway_var_names():
    """Names of variables set on Railway, or None if the Railway CLI can't be reached."""
    r = subprocess.run(["railway", "variable", "list", "--kv"], capture_output=True, text=True, cwd=REPO_ROOT)
    if r.returncode != 0:
        return None
    return {line.split("=", 1)[0] for line in r.stdout.splitlines() if "=" in line}

# Files that may be dirty without affecting the deploy.
PUSH_IGNORED = {"config.json", ".DS_Store", ".env"}

def push_preflight():
    """Checks everything before a deploy. Returns (ok, notes). Blocks on anything that could
    break the server, leak private data, or silently deploy the wrong code."""
    notes = []

    branch = git("rev-parse", "--abbrev-ref", "HEAD").stdout.strip()
    if branch != "master":
        print(f"  ✗ You're on branch '{branch}'. Railway deploys from master — switch to master first.")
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
    for key in ("ANF_STORE_LOCATION", "ANF_STORE_ZIP", "ANF_EMAIL", "ANF_PASSWORD"):
        val = env.get(key, "").strip()
        if val and val in text:
            private.append(f"your {key}")
    if private:
        print(f"  ✗ config.json contains {', '.join(private)} — the GitHub repo is PUBLIC. Not pushing.")
        print("    Secrets/location belong in .env + Railway (the CLI store/Discord setup does this).")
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
    names = railway_var_names()
    if names is None:
        print("  ⚠ Couldn't read Railway variables (railway CLI not logged in/linked) — skipping that check.")
    else:
        missing = sorted(needed - names)
        if "NTFY_TOPIC" in missing:
            print("  ✗ NTFY_TOPIC isn't set on Railway — the server would refuse to start. Set it first.")
            return False, notes
        fixable = {k: env[k] for k in missing if env.get(k)}
        if "ANF_STORE_LOCATION" in fixable and env.get("ANF_STORE_LOCATION_LABEL"):
            fixable["ANF_STORE_LOCATION_LABEL"] = env["ANF_STORE_LOCATION_LABEL"]
        if fixable:
            print(f"  ⚠ Railway is missing {', '.join(k for k in missing if k in fixable)} (found in your .env).")
            sync_env_to_railway(fixable, "the missing settings")
            names = railway_var_names() or names
        still = sorted(needed - names)
        if still:
            print(f"  ⚠ Still missing on Railway: {', '.join(still)} — those alerts/checks will be OFF on the server.")
            if not questionary.confirm("Push anyway?", default=False).ask():
                print("  ✗ Not pushing.")
                return False, notes
        else:
            notes.append("all needed settings exist on Railway")
    return True, notes

def push_to_railway():
    print("\n  Checking everything before deploying...")
    ok, notes = push_preflight()
    if not ok:
        return
    for n in notes:
        print(f"  ✓ {n}")

    config_changed = bool(git("status", "--porcelain", "config.json").stdout.strip())
    ahead = int(git("rev-list", "--count", "origin/master..HEAD").stdout.strip() or 0)
    if not config_changed and ahead == 0:
        print("  Nothing new to deploy — GitHub/Railway already have this exact version.")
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
    if not questionary.confirm("Push to GitHub master now? (Railway redeploys automatically)", default=True).ask():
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
        print("  ✓ Pushed — Railway is redeploying (watch it with: railway logs)")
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
            choices=["Add store", "Edit store", "Delete store", "Discover categories", "A&F watches", "Cart link settings", "Shipping info", "Push to Railway", "Exit"],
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
        elif action == "Push to Railway":
            push_to_railway()


if __name__ == "__main__":
    main()
