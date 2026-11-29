"""Shared CLI plumbing: repo paths, config.json, the local .env, and Railway variable sync."""
import json
import os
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
