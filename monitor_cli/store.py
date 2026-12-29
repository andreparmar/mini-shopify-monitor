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


# ── Settings: live on the server, mirrored in ./config.json ──────────────────
#
# The monitor's live settings are on the Fly volume (the Discord bot edits them there too).
# load_config() reads the server's copy (and refreshes the local mirror); save_config() sends
# the change straight to the server, which validates it and applies it live. The
# local config.json is a gitignored mirror — it never goes to the public repo.
# If the server can't be reached, the change is kept here and sent with the next save/Deploy.

import secrets
import time
import urllib.error
import urllib.request

PENDING_PATH = os.path.join(REPO_ROOT, ".config-unsent")
_server = {"at": 0.0, "config": None, "rev": None, "error": None, "botLabels": []}
_revs = {}  # id(config dict) → the server revision it was loaded from
CACHE_S = 20

def admin_url():
    app = fly_app()
    return f"https://{app}.fly.dev/admin/config" if app else None

def admin_token():
    return read_env_file().get("MONITOR_ADMIN_TOKEN", "").strip() or None

def _admin(method, body=None, timeout=8):
    url, token = admin_url(), admin_token()
    if not url or not token:
        raise RuntimeError("settings sync isn't set up yet (main menu → Server → Set up settings sync)")
    req = urllib.request.Request(url, method=method, data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json", "User-Agent": "monitor-cli"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read() or b"{}")
        except Exception:
            return e.code, {"error": f"HTTP {e.code}"}

def _write_mirror(config):
    with open(CONFIG_PATH, "w") as f:
        json.dump(config, f, indent=2, ensure_ascii=False)
        f.write("\n")

def settings_pending():
    return os.path.exists(PENDING_PATH)

def bot_labels():
    """Channels the Discord bot set up itself (no DISCORD_WEBHOOK_ secret needed)."""
    return set(_server.get("botLabels") or [])

def server_settings_error():
    return _server["error"]

def load_config(fresh=False):
    """The server's live settings (cached 20 s), else this Mac's copy."""
    if not settings_pending() and admin_token():
        if fresh or _server["config"] is None or time.time() - _server["at"] > CACHE_S:
            try:
                status, body = _admin("GET")
                if status == 200 and isinstance(body.get("config"), dict):
                    _server.update(at=time.time(), config=body["config"], rev=body.get("rev"), error=None, botLabels=body.get("botLabels") or [])
                    _write_mirror(body["config"])
                else:
                    _server.update(at=time.time(), error=body.get("error") or f"HTTP {status}")
            except Exception as e:
                _server.update(at=time.time(), error=str(e)[:200])
        if _server["config"] is not None and not _server["error"]:
            config = json.loads(json.dumps(_server["config"]))
            _revs[id(config)] = _server["rev"]
            return config
    with open(CONFIG_PATH) as f:
        return json.load(f)

def save_config(config, quiet=False):
    """Saves to the server (validated there, applied live). Falls back to this Mac."""
    config.pop("__rev__", None)
    _write_mirror(config)
    if not admin_token():
        open(PENDING_PATH, "w").write("1")
        if not quiet:
            ui.warn("Saved on this Mac only — settings sync isn't set up (Server → Set up settings sync).")
        return False
    rev = _revs.get(id(config), _server["rev"])
    try:
        status, body = _admin("PUT", {"rev": rev, "config": config})
    except Exception as e:
        open(PENDING_PATH, "w").write("1")
        ui.warn(f"Couldn't reach the server ({str(e)[:120]}) — saved on this Mac; it's sent with your next save or Deploy.")
        return False
    if status == 200:
        _server.update(at=time.time(), config=json.loads(json.dumps(config)), rev=body.get("rev"), error=None)
        _revs[id(config)] = body.get("rev")
        if os.path.exists(PENDING_PATH):
            os.remove(PENDING_PATH)
        if not quiet:
            ui.ok("Saved on the server — the monitor uses it from its next check (no restart)")
        return True
    if status == 409:
        _server.update(config=None, at=0)
        ui.err("Not saved: the settings changed on the server since this screen opened (from Discord?).")
        ui.hint("Reloaded the latest — make that change again.")
        load_config(fresh=True)
        return False
    if status == 400:
        ui.err(f"The server refused it (nothing changed there): {body.get('error')}")
        load_config(fresh=True)  # put the mirror back to what's live
        return False
    open(PENDING_PATH, "w").write("1")
    ui.warn(f"The server answered {status} ({body.get('error', '')}) — saved on this Mac; it's sent with your next save or Deploy.")
    return False

def push_pending_settings():
    """Sends this Mac's unsent settings. Returns True when the server has them (or nothing was pending)."""
    if not settings_pending():
        return True
    with open(CONFIG_PATH) as f:
        local = json.load(f)
    try:
        status, body = _admin("GET")
    except Exception as e:
        ui.err(f"Couldn't reach the server: {str(e)[:200]}")
        return False
    if status != 200:
        ui.err(f"The server answered {status}: {body.get('error', '')}")
        return False
    if body.get("config") == local:
        os.remove(PENDING_PATH)
        return True
    ui.warn("This Mac has settings changes the server doesn't (saved while it couldn't be reached).")
    if not ui.confirm("Send this Mac's settings to the server now (replacing what's there)?", default=True):
        return False
    _revs[id(local)] = body.get("rev")
    return save_config(local)

def ensure_admin_token():
    """Creates the settings-sync key (once): .env + Fly secret. Returns True when it's set up."""
    if admin_token():
        return True
    ui.hint("Settings sync lets this app and the Discord bot edit the server's live settings directly.")
    if not ui.confirm("Set it up now? (creates a private key in .env + Fly secrets; the monitor restarts ~10 s)", default=True):
        return False
    token = secrets.token_urlsafe(36)
    write_env_file({"MONITOR_ADMIN_TOKEN": token})
    return sync_env_to_server({"MONITOR_ADMIN_TOKEN": token}, "the settings-sync key", ask=False)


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
    """True when this Mac has settings the server doesn't have yet."""
    return settings_pending()
