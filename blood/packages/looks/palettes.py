"""Writes colors.blood from MailVault's own CSS: python3 palettes.py <mail-vault-app>/src"""
import re, sys, pathlib

NAMES = ["indigo", "graphite", "teal", "mono", "slate", "stone", "sage", "clay", "blue"]
FIELDS = [
    ("bg", "bg", "The window's ground"), ("surface", "surface", "Panes, cards, menus"), ("hover", "surface-hover", "Under the pointer"),
    ("line", "border", "Hairlines between panes"), ("strong", "border-strong", "The edge of a control"), ("input", "input-bg", "Inside a field"),
    ("ink", "text", "Text"), ("muted", "text-muted", "Quiet text"),
    ("accent", "accent-text", "The accent as text or icon"), ("ring", "accent", "The accent as ring, border or edge"),
    ("fill", "accent-fill", "A filled control, white text on it"), ("fill_hover", "accent-hover", "The same under the pointer"), ("tint", "accent-tint", "Accent ground"),
    ("picked", "row-selected", "A picked row"), ("related", "row-related", "A row that belongs to the picked one"),
    ("on_tint", "text-on-tint", "Quiet text on a tint"),
    ("local", "local", "On this computer"), ("local_tint", "local-tint", ""), ("server", "server", "On the server"), ("server_tint", "server-tint", ""),
    ("only_copy", "only-copy", "Gone from the server; also the star"), ("only_copy_tint", "only-copy-tint", ""),
    ("success", "success", ""), ("success_tint", "success-tint", ""), ("warning", "warning", ""), ("warning_tint", "warning-tint", ""),
    ("danger", "danger", "Destructive text or icon"), ("danger_fill", "danger-fill", "A destructive button, white text on it"), ("danger_hover", "danger-hover", ""), ("danger_tint", "danger-tint", ""),
    ("list", "desk-list", "The mail list's ground"), ("sheet", "desk-sheet", "A side sheet or the settings window"), ("group", "desk-group", "A card on a sheet"),
]
css = "".join((pathlib.Path(sys.argv[1]) / f).read_text() for f in ("styles/tokens.css", "styles/palettes.css", "ui/workspace/responsive.css", "ui/mail/workspace.css"))
css = re.sub(r"/\*.*?\*/", "", css, flags=re.S)
held = {}
for heads, body in re.findall(r"([^{}]+)\{([^{}]*)\}", css):
    values = dict(re.findall(r"--mail-([a-z-]+):\s*#([0-9a-fA-F]{6})\s*[;}]", body))
    for head in heads.split(","):
        if re.search(r"\]\s+\S", head.strip()): continue  # a part of the window, not the whole
        mode, name = re.search(r'data-theme=[\'"](\w+)', head), re.search(r'data-palette=[\'"](\w+)', head)
        if mode: held.setdefault((name.group(1) if name else "indigo", mode.group(1)), {}).update(values)
for name in {n for n, _ in held} - set(NAMES): sys.exit(f"unknown palette {name}")

out = ["/// Written by palettes.py from MailVault's tokens.css, palettes.css, responsive.css and workspace.css. Do not edit.", "namespace looks", "", "@derive(Copy)", "pub struct Colors {"]
for field, _, doc in FIELDS:
    if doc: out.append(f"    /// {doc}.")
    out.append(f"    pub {field}: u32")
out += ["}", "", "/// A palette by its place in PALETTES; any other number is Blue, the default.", "pub fn colors(palette: u64, dark: bool) -> Colors {", "    match (palette, dark) {"]
# workspace.css and legibility.css: what the sheets and the list are made of.
BLUE = {"dark": {"desk-sheet": "1c1d21", "desk-group": "2c2d32", "desk-list": "11141a"}, "light": {"desk-sheet": "f2f2f7", "desk-group": "ffffff"}}
for i, name in enumerate(NAMES):
    for mode in ("dark", "light"):
        v = held["indigo", mode] | held[name, mode]
        v |= {"desk-sheet": v["surface"], "desk-group": v["surface-hover"], "desk-list": v["bg"] if mode == "dark" else "ffffff"}
        if name == "blue": v |= BLUE[mode]
        body = ", ".join(f"{f}: 0x{v[t].lower()}" for f, t, _ in FIELDS)
        out.append(f"        ({'_' if name == 'blue' else i}, {str(mode == 'dark').lower()}) => Colors {{ {body} }}")
out += ["    }", "}", ""]
(pathlib.Path(__file__).parent / "colors.blood").write_text("\n".join(out))
