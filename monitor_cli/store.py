"""Where settings live: config.json (public repo — no secrets), .env (local, gitignored) and Fly
secrets (the server). Plus small git / Fly helpers the screens share."""
import json
import os
import re
import subprocess

from . import ui

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CONFIG_PATH = os.path.join(REPO_ROOT, "config.json")
ENV_PATH = os.path.join(REPO_ROOT, ".env")


# ── config.json ───────────────────────────────────────────────────────────────

def load_config():
    with open(CONFIG_PATH) as f:
        return json.load(f)

def save_config(config, quiet=False):
    with open(CONFIG_PATH, "w") as f:
        json.dump(config, f, indent=2, ensure_ascii=False)
        f.write("\n")
    if not quiet:
        ui.ok("Saved — deploy to put it live (main menu → Deploy)")


# ── .env (gitignored — never committed) ───────────────────────────────────────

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
    lines, seen = [], set()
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
    ui.ok(".env saved locally (gitignored — never committed)")


# ── Fly.io ─────────────────────────────────────────────────────────────────────

def fly_app():
    """App name from fly.toml (e.g. mini-shopify-monitor-ap), or None."""
    path = os.path.join(REPO_ROOT, "fly.toml")
    if not os.path.exists(path):
        return None
    m = re.search(r'^app\s*=\s*["\']([^"\']+)["\']', open(path).read(), re.M)
    return m.group(1) if m else None

def fly(*args, timeout=60):
    return subprocess.run(["fly", *args], capture_output=True, text=True, cwd=REPO_ROOT, timeout=timeout)

def fly_secret_names():
    """Names of secrets set on Fly, or None if flyctl isn't logged in / the app can't be read."""
    app = fly_app()
    if not app:
        return None
    try:
        r = fly("secrets", "list", "-a", app, "--json", timeout=30)
    except Exception:
        return None
    if r.returncode != 0:
        return None
    try:
        return {s.get("Name") or s.get("name") for s in json.loads(r.stdout or "[]")} - {None}
    except Exception:
        return None

def fly_machine():
    """{'state': 'started', 'version': 34, 'region': 'iad', 'updated': '…'} or None."""
    app = fly_app()
    if not app:
        return None
    try:
        r = fly("machines", "list", "-a", app, "--json", timeout=20)
        ms = json.loads(r.stdout or "[]") if r.returncode == 0 else []
    except Exception:
        return None
    if not ms:
        return None
    m = ms[0]
    return {
        "id": m.get("id"),
        "state": m.get("state"),
        "region": m.get("region"),
        "version": (m.get("config") or {}).get("metadata", {}).get("fly_release_version") or m.get("image_ref", {}).get("tag", ""),
        "updated": (m.get("updated_at") or "")[:16].replace("T", " "),
    }

def sync_env_to_server(pairs, what, ask=True):
    """Saves KEY=VALUE pairs as Fly secrets (applying them restarts the monitor ~10s; saved
    state lives on the Fly volume, so nothing is lost). Never committed to GitHub."""
    pairs = {k: v for k, v in pairs.items() if v}
    if not pairs:
        return False
    app = fly_app()
    if not app:
        ui.err("No fly.toml found — can't tell which Fly app to update.")
        return False
    if ask and not ui.confirm(f"Save {what} on Fly now? (the monitor restarts ~10s to apply)", default=True):
        ui.hint(f"Not saved — the server won't have {what} until you sync.")
        return False
    with ui.console.status(f"  Saving {what} on Fly…"):
        r = fly("secrets", "set", *[f"{k}={v}" for k, v in pairs.items()], "-a", app, timeout=180)
    if r.returncode != 0:
        ui.err(f"Fly sync failed: {(r.stderr or r.stdout).strip()[-400:]}")
        return False
    ui.ok(f"{what} saved on Fly ({', '.join(pairs)}) and applied")
    return True

def unset_server_secrets(keys):
    """Removes Fly secrets (only the ones that exist). Returns how many were removed."""
    app, existing = fly_app(), fly_secret_names()
    keys = [k for k in keys if existing is not None and k in existing]
    if not app or not keys:
        return 0
    r = fly("secrets", "unset", *keys, "-a", app, timeout=180)
    return len(keys) if r.returncode == 0 else 0


# ── git ────────────────────────────────────────────────────────────────────────

def git(*args):
    return subprocess.run(["git", *args], capture_output=True, text=True, cwd=REPO_ROOT)

def undeployed_config():
    """True when config.json has changes that aren't on GitHub (so not live)."""
    return bool(git("status", "--porcelain", "config.json").stdout.strip())
