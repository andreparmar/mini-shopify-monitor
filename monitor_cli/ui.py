"""Look and feel: one console, one prompt style, consistent status lines, tables and menus."""
import subprocess
import sys

try:
    import questionary
    from questionary import Choice, Separator, Style
except ImportError:  # first run on a new machine
    subprocess.check_call([sys.executable, "-m", "pip", "install", "questionary", "-q"])
    import questionary
    from questionary import Choice, Separator, Style

try:
    from rich.console import Console
    from rich.panel import Panel
    from rich.table import Table
    from rich.text import Text
    from rich import box
except ImportError:
    subprocess.check_call([sys.executable, "-m", "pip", "install", "rich", "-q"])
    from rich.console import Console
    from rich.panel import Panel
    from rich.table import Table
    from rich.text import Text
    from rich import box

console = Console(highlight=False)

ACCENT = "#5fafff"
STYLE = Style([
    ("qmark", f"fg:{ACCENT} bold"),
    ("question", "bold"),
    ("pointer", f"fg:{ACCENT} bold"),
    ("highlighted", f"fg:{ACCENT} bold"),
    ("selected", "fg:#87d787"),
    ("answer", f"fg:{ACCENT}"),
    ("instruction", "fg:#808080 italic"),
    ("separator", "fg:#585858"),
    ("disabled", "fg:#585858 italic"),
])

BACK = "__back__"


# ── Status lines (plain text — never parsed as markup, so "[...]" is safe) ─────

def _line(icon, style, msg):
    console.print(Text.assemble(("  " + icon + " ", style), (str(msg), "")))

def ok(msg):
    _line("✓", "bold green", msg)

def err(msg):
    _line("✗", "bold red", msg)

def warn(msg):
    _line("⚠", "bold yellow", msg)

def info(msg):
    console.print(Text("  " + str(msg), style="default"))

def hint(msg):
    console.print(Text("  " + str(msg), style="dim"))

def step(msg):
    _line("›", f"bold {ACCENT}", msg)

def blank():
    console.print()


# ── Structure ──────────────────────────────────────────────────────────────────

def title(text, subtitle=None):
    """A screen heading: bold title + dim subtitle, with a rule under it."""
    console.print()
    console.rule(Text(f" {text} ", style=f"bold {ACCENT}"), align="left", style="#3a3a3a")
    if subtitle:
        console.print(Text("  " + subtitle, style="dim"))

def banner(lines):
    """The app header: name + a few status lines."""
    body = Text()
    body.append("A&F + SHOPIFY MONITOR", style=f"bold {ACCENT}")
    for l in lines:
        body.append("\n")
        if isinstance(l, Text):
            body.append_text(l)
        else:
            body.append(str(l))
    console.print()
    console.print(Panel(body, box=box.ROUNDED, border_style="#3a3a3a", padding=(0, 2), expand=False))

def table(columns, rows, title_text=None, empty="nothing here yet"):
    """columns: list of names or (name, {kwargs}); rows: list of lists (str or Text)."""
    t = Table(box=box.SIMPLE_HEAD, header_style="bold dim", show_edge=False, pad_edge=False, title=title_text,
              title_style="bold", title_justify="left")
    for c in columns:
        if isinstance(c, tuple):
            t.add_column(c[0], **c[1])
        else:
            t.add_column(c)
    if not rows:
        console.print(Text(f"  ({empty})", style="dim"))
        return
    for r in rows:
        t.add_row(*[x if isinstance(x, Text) else Text(str(x)) for x in r])
    console.print(t, new_line_start=False)

def kv(rows):
    """A two-column settings list (label → value), no header."""
    t = Table(box=None, show_header=False, pad_edge=False, padding=(0, 2, 0, 2))
    t.add_column(style="dim", no_wrap=True)
    t.add_column()
    for k, v in rows:
        t.add_row(Text(str(k)), v if isinstance(v, Text) else Text(str(v)))
    console.print(t)

def on_off(flag, on="on", off="off"):
    return Text(on, style="green") if flag else Text(off, style="dim")


# ── Prompts (None = cancelled / back) ─────────────────────────────────────────

def menu(question, choices, back="← Back"):
    """Arrow-key menu. choices: strings, (label, value) tuples, Choice or Separator.
    Returns the chosen value, or None for Back / Ctrl-C."""
    items = []
    for c in choices:
        if isinstance(c, (Choice, Separator)):
            items.append(c)
        elif isinstance(c, tuple):
            items.append(Choice(c[0], value=c[1]))
        else:
            items.append(Choice(c, value=c))
    if back:
        items += [Separator(" "), Choice(back, value=BACK)]
    ans = questionary.select(question, choices=items, style=STYLE, qmark="›", pointer="❯",
                             instruction="(↑↓ · enter)", use_shortcuts=False).ask()
    return None if ans in (None, BACK) else ans

def ask(question, default="", **kw):
    return questionary.text(question, default=default, style=STYLE, qmark="›", **kw).ask()

def secret(question):
    return questionary.password(question, style=STYLE, qmark="›").ask()

def confirm(question, default=True):
    return questionary.confirm(question, default=default, style=STYLE, qmark="›").ask()

def checkbox(question, choices, **kw):
    items = [c if isinstance(c, (Choice, Separator)) else Choice(c[0], value=c[1], checked=(c[2] if len(c) > 2 else False))
             if isinstance(c, tuple) else Choice(c, value=c) for c in choices]
    return questionary.checkbox(question, choices=items, style=STYLE, qmark="›", instruction="(space to check · enter)", **kw).ask()

def pause():
    questionary.press_any_key_to_continue("  press any key…", style=STYLE).ask()
