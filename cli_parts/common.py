"""Shared CLI plumbing: repo paths, config.json, the local .env, and server secret sync (Fly.io)."""
import json
import os
import re
import subprocess
import sys

try:
    import questionary
except ImportError:
    print("Installing questionary...")
    subprocess.check_call([sys.executable, "-m", "pip", "install", "questionary", "-q"])
    import questionary

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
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


# ── Local .env (gitignored — never committed) ──────────────────────────────────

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

# ── Railway variables ────────────────────────────────────────────────────────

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


# ── Fly.io secrets (the server) ──────────────────────────────────────────────

def fly_app():
    """App name from fly.toml (e.g. mini-shopify-monitor-ap), or None if there's no fly.toml."""
    path = os.path.join(REPO_ROOT, "fly.toml")
    if not os.path.exists(path):
        return None
    m = re.search(r'^app\s*=\s*"([^"]+)"', open(path).read(), re.M)
    return m.group(1) if m else None

def fly_secret_names():
    """Names of secrets set on Fly, or None if flyctl isn't logged in / the app can't be read."""
    app = fly_app()
    if not app:
        return None
    r = subprocess.run(["fly", "secrets", "list", "-a", app, "--json"], capture_output=True, text=True, cwd=REPO_ROOT)
    if r.returncode != 0:
        return None
    try:
        return {s.get("Name") or s.get("name") for s in json.loads(r.stdout or "[]")} - {None}
    except Exception:
        return None

def sync_env_to_server(pairs, what):
    """Saves KEY=VALUE pairs as Fly secrets. Applying them restarts the monitor (~10s);
    saved stock state lives on the Fly volume, so nothing is lost. Never committed to GitHub."""
    pairs = {k: v for k, v in pairs.items() if v}
    if not pairs:
        return
    app = fly_app()
    if not app:
        print("  ✗ No fly.toml found — can't tell which Fly app to update.")
        return
    if not questionary.confirm(f"Save {what} on Fly now? (the monitor restarts ~10s to apply)", default=True).ask():
        print(f"  (Not saved — the server won't have {what} until you sync.)")
        return
    result = subprocess.run(
        ["fly", "secrets", "set", *[f"{k}={v}" for k, v in pairs.items()], "-a", app],
        capture_output=True, text=True, cwd=REPO_ROOT,
    )
    if result.returncode != 0:
        print(f"  ✗ Fly sync failed:\n{(result.stderr or result.stdout).strip()[-500:]}")
    else:
        print(f"  ✓ {what} saved on Fly ({', '.join(pairs)}) and applied")

def unset_server_secrets(keys):
    """Removes Fly secrets (only the ones that exist). Returns how many were removed."""
    app, existing = fly_app(), fly_secret_names()
    keys = [k for k in keys if existing is not None and k in existing]
    if not app or not keys:
        return 0
    r = subprocess.run(["fly", "secrets", "unset", *keys, "-a", app], capture_output=True, text=True, cwd=REPO_ROOT)
    return len(keys) if r.returncode == 0 else 0
