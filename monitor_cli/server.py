"""The server (Fly.io): deploy, live logs, the monitor report, status, restart.

Deploy = push committed code to GitHub master → GitHub Actions runs the tests → deploys to Fly.
Settings are NOT deployed: they live on the server and save there directly (see store.py)."""
import json
import re
import subprocess

from . import ui
from .store import CONFIG_PATH, REPO_ROOT, ensure_admin_token, fly, fly_app, fly_machine, fly_secret_names, git, push_pending_settings, read_env_file, settings_pending, sync_env_to_server

PUSH_IGNORED = {"config.json", ".DS_Store", ".env", ".config-unsent"}

def needed_secrets(config, env):
    """Every Fly secret the current config needs to work fully."""
    needed = {"NTFY_TOPIC", "MONITOR_ADMIN_TOKEN"}
    if env.get("DISCORD_BOT_TOKEN"):
        needed.add("DISCORD_BOT_TOKEN")
    anf = config.get("anf", {})
    for w in anf.get("watches", []):
        needed.update(f"DISCORD_WEBHOOK_{l}" for l in w.get("discord", []))
        if w.get("stores"):
            needed.add("ANF_STORE_LOCATION")
        if w.get("autoCart"):
            needed.update({"ANF_EMAIL", "ANF_PASSWORD"})
            if env.get("ANF_SESSION"):
                needed.add("ANF_SESSION")
    for h in anf.get("deals", []):
        needed.update(f"DISCORD_WEBHOOK_{l}" for l in h.get("discord", []))
        if h.get("stores"):
            needed.add("ANF_STORE_LOCATION")
    alerts = anf.get("accountAlerts")
    if alerts:
        needed.update(f"DISCORD_WEBHOOK_{l}" for l in alerts.get("discord", []))
        needed.add("ANF_SESSION")
    needed.update(f"DISCORD_WEBHOOK_{l}" for l in (anf.get("report") or {}).get("discord", []))
    from .store import bot_labels
    return needed - {f"DISCORD_WEBHOOK_{l}" for l in bot_labels()}

def push_preflight():
    """Checks everything before a deploy. Blocks on anything that could break the server, leak
    private data, or silently deploy the wrong code. Returns (ok, notes)."""
    notes = []
    branch = git("rev-parse", "--abbrev-ref", "HEAD").stdout.strip()
    if branch != "master":
        ui.err(f"You're on branch '{branch}'. Deploys go out from master — switch to master first.")
        return False, notes
    if git("fetch", "-q", "origin", "master").returncode != 0:
        ui.err("Couldn't reach GitHub (git fetch failed). Check your connection and try again.")
        return False, notes
    behind = int(git("rev-list", "--count", "HEAD..origin/master").stdout.strip() or 0)
    if behind:
        ui.warn(f"GitHub has {behind} newer commit(s) than your copy (e.g. code pushed from elsewhere).")
        if not ui.confirm("Pull them in first (safe rebase, keeps your config changes)?", default=True):
            ui.err("Not pushing — your copy is behind GitHub.")
            return False, notes
        pull = git("pull", "--rebase", "--autostash", "origin", "master")
        if pull.returncode != 0:
            git("rebase", "--abort")
            ui.err(f"Pull hit a conflict — nothing was changed. Ask Claude to sort it out.\n{pull.stderr.strip()[:400]}")
            return False, notes
        ui.ok("Pulled latest from GitHub")

    with ui.console.status("  Checking config.json against the server's startup check…"):
        check = subprocess.run(["npx", "--no-install", "ts-node", "--transpile-only", "-e", "require('./src/config').loadConfig()"],
                               capture_output=True, text=True, cwd=REPO_ROOT)
    if check.returncode != 0:
        errs = check.stderr.strip().splitlines() or ["unknown error"]
        msg = next((l.strip() for l in errs if re.match(r"\s*Error: ", l)), errs[-1].strip())
        ui.err(f"config.json would crash the server on startup: {msg}")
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
        ui.err(f"config.json contains {', '.join(private)} — the GitHub repo is PUBLIC. Not pushing.")
        ui.hint("Secrets / location belong in .env + Fly secrets (the CLI's setup screens do this).")
        return False, notes
    notes.append("no webhooks, coordinates, zip or sign-in in config.json")

    dirty = []
    for line in git("status", "--porcelain").stdout.splitlines():
        path = line[3:].strip().strip('"')
        if path in PUSH_IGNORED or path.startswith(("data/", "node_modules", "dist/")):
            continue
        dirty.append(line.strip())
    if dirty:
        ui.warn("These changes are NOT committed and will NOT deploy (this only sends config.json):")
        for d in dirty[:15]:
            ui.hint(f"    {d}")
        ui.hint("If you meant to ship code changes, ask Claude to commit them first.")
        if not ui.confirm("Deploy config.json only anyway?", default=False):
            ui.err("Not pushing.")
            return False, notes

    needed = needed_secrets(json.loads(text), env)
    with ui.console.status("  Reading the server's secrets…"):
        names = fly_secret_names()
    if names is None:
        ui.warn("Couldn't read Fly secrets (run `fly auth login`) — skipping that check.")
    else:
        missing = sorted(needed - names)
        if "NTFY_TOPIC" in missing:
            ui.err("NTFY_TOPIC isn't set on Fly — the server would refuse to start. Set it first.")
            return False, notes
        fixable = {k: env[k] for k in missing if env.get(k)}
        if "ANF_STORE_LOCATION" in fixable and env.get("ANF_STORE_LOCATION_LABEL"):
            fixable["ANF_STORE_LOCATION_LABEL"] = env["ANF_STORE_LOCATION_LABEL"]
        if fixable:
            ui.warn(f"The server is missing {', '.join(k for k in missing if k in fixable)} (found in your .env).")
            sync_env_to_server(fixable, "the missing settings")
            names = fly_secret_names() or names
        still = sorted(needed - names)
        if still:
            ui.warn(f"Still missing on the server: {', '.join(still)} — those features will be OFF there.")
            if not ui.confirm("Deploy anyway?", default=False):
                ui.err("Not pushing.")
                return False, notes
        else:
            notes.append("every setting the config needs exists on the server")
    return True, notes

def deploy():
    ui.title("Deploy", "Committed code → GitHub → tests → Fly. (Settings save to the server directly.)")
    if settings_pending():
        if push_pending_settings():
            ui.ok("Unsent settings are on the server now")
        else:
            ui.warn("Your unsent settings are still only on this Mac.")
    ok, notes = push_preflight()
    if not ok:
        return
    for n in notes:
        ui.ok(n)
    config_changed = bool(git("status", "--porcelain", "config.json").stdout.strip())
    ahead = int(git("rev-list", "--count", "origin/master..HEAD").stdout.strip() or 0)
    if not config_changed and ahead == 0:
        ui.info("Nothing new to deploy — the server already runs this exact version.")
        return
    ui.blank()
    ui.step("About to deploy:")
    if config_changed:
        ui.info("  config.json changes:")
        for line in git("diff", "--stat", "config.json").stdout.strip().splitlines():
            ui.hint(f"      {line}")
    if ahead:
        ui.info(f"  {ahead} already-committed change(s):")
        for line in git("log", "--oneline", "origin/master..HEAD").stdout.strip().splitlines():
            ui.hint(f"      {line}")
    if not ui.confirm("Deploy now?", default=True):
        ui.hint("Cancelled — nothing pushed.")
        return
    if config_changed:
        msg = ui.ask("Commit message:", default="Update monitor config")
        if not msg:
            ui.hint("Cancelled — nothing pushed.")
            return
        git("add", "config.json")
        commit = git("commit", "-m", msg)
        if commit.returncode != 0:
            ui.err(f"Commit failed: {commit.stderr.strip()}")
            return
        ui.ok(f"Committed: {msg}")
    push = git("push", "origin", "master")  # never --force
    if push.returncode != 0:
        ui.err(f"Push failed — nothing deployed: {push.stderr.strip()[:500]}")
        return
    ui.ok("Pushed — GitHub Actions is testing, then deploying (~1–2 min)")
    if ui.confirm("Watch the deploy here until it finishes?", default=True):
        subprocess.run(["sleep", "6"])
        run = subprocess.run(["gh", "run", "list", "-w", "Fly Deploy", "-L", "1", "--json", "databaseId", "-q", ".[0].databaseId"],
                             capture_output=True, text=True, cwd=REPO_ROOT).stdout.strip()
        if run:
            r = subprocess.run(["gh", "run", "watch", run, "--exit-status", "--interval", "10"], cwd=REPO_ROOT)
            (ui.ok if r.returncode == 0 else ui.err)("Deployed — the monitor restarted with your changes" if r.returncode == 0 else "The deploy failed — see the Actions tab on GitHub")
        else:
            ui.hint("Couldn't find the run — check the Actions tab on GitHub.")

LOG_FILTERS = {
    "all": None,
    "alerts": r"SENT|DISCORD SENT|HEALTH SENT|ERROR|BLOCKED|FAILED|cart\]",
    "deals": r"\[deals\]|\[account-watch\]|PRICE_DEALS|ERROR",
    "restock": r"online |in-store |SENT\]|cart\]|ERROR|BLOCKED|FAILED",
}

def live_logs(which="all"):
    app = fly_app()
    if not app:
        ui.err("No fly.toml found.")
        return
    pattern = LOG_FILTERS.get(which)
    ui.hint(f"Live logs ({which}) — Ctrl-C to stop.")
    try:
        p = subprocess.Popen(["fly", "logs", "-a", app], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, cwd=REPO_ROOT)
        for line in p.stdout:
            clean = re.sub(r"\x1b\[[0-9;]*m", "", line.rstrip())
            if pattern and not re.search(pattern, clean):
                continue
            m = re.match(r"(\S+Z) app\[\w+\] \w+ \[\w+\](.*)", clean)
            ui.console.print(ui.Text.assemble((m.group(1)[11:19] + " ", "dim"), (m.group(2).strip(), "")) if m else ui.Text(clean))
    except KeyboardInterrupt:
        pass
    finally:
        try:
            p.terminate()
        except Exception:
            pass

def report(hours=None):
    """The check journal on the server: every check, gap, failure, alert and restart."""
    if hours is None:
        hours = ui.menu("Report for:", [("Last 12 hours", 12), ("Last 24 hours", 24), ("Last 3 days", 72), ("Last 7 days", 168)])
        if not hours:
            return
    app = fly_app()
    if not app:
        ui.err("No fly.toml found — can't tell which Fly app to read.")
        return
    with ui.console.status("  Reading the check journal on the server…"):
        r = subprocess.run(["fly", "ssh", "console", "-a", app, "-C", f"sh -c 'cd /app && node dist/anf/journal.js {int(hours)}'"],
                           capture_output=True, text=True, cwd=REPO_ROOT)
    out = "\n".join(l for l in r.stdout.splitlines() if not l.startswith("Connecting to"))
    if r.returncode != 0 or not out.strip():
        ui.err(f"Couldn't read it ({(r.stderr or r.stdout).strip()[-300:] or 'no output'}). Logged in? Try: fly auth login")
        return
    ui.blank()
    for line in out.splitlines():
        ui.console.print(ui.Text("  " + line))

def restart():
    m = fly_machine()
    if not m:
        ui.err("Couldn't read the server (run `fly auth login`).")
        return
    if not ui.confirm("Restart the monitor now? (~10s; saved stock state is kept)", default=False):
        return
    with ui.console.status("  Restarting…"):
        r = fly("machine", "restart", m["id"], "-a", fly_app(), timeout=120)
    (ui.ok if r.returncode == 0 else ui.err)("Restarted" if r.returncode == 0 else (r.stderr or r.stdout).strip()[-300:])

def server_screen():
    while True:
        ui.title("Server", f"Fly.io app {fly_app() or '?'}")
        with ui.console.status("  Asking Fly…"):
            m = fly_machine()
        if m:
            ui.kv([
                ["State", ui.on_off(m["state"] == "started", on=m["state"], off=m["state"] or "?")],
                ["Region", m["region"] or "?"],
                ["Last change", m["updated"] or "?"],
            ])
        else:
            ui.warn("Couldn't reach Fly — run `fly auth login` (prefix with ! in Claude Code).")
        action = ui.menu("Do:", [
            *([("🔑 Set up settings sync (edit the server's settings from here + Discord)", "sync")] if not read_env_file().get("MONITOR_ADMIN_TOKEN") else []),
            *([("⬆️  Send this Mac's unsent settings to the server", "push")] if settings_pending() else []),
            ("📜 Live logs — alerts only", "alerts"), ("📜 Live logs — restock checks", "restock"), ("📜 Live logs — deals + account", "deals"),
            ("📜 Live logs — everything", "all"), ("📊 What happened? (monitor report)", "report"), ("🔄 Restart the monitor", "restart"),
        ])
        if action is None:
            return
        if action in LOG_FILTERS:
            live_logs(action)
        elif action == "report":
            report()
        elif action == "restart":
            restart()
        elif action == "sync":
            ensure_admin_token()
        elif action == "push":
            push_pending_settings()
