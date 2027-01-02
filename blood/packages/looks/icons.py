"""Writes icons.blood and the icon font from the Lucide icons MailVault's source names.
python3 icons.py <mail-vault-app>/src <lucide-static>/font <where icons.ttf goes>   (needs fonttools)"""
import json, pathlib, re, subprocess, sys

src, font, out = map(pathlib.Path, sys.argv[1:])
here = pathlib.Path(__file__).parent
code = (here / "icons.blood").read_text() if (here / "icons.blood").exists() else ""
css = {n: c for n, c in re.findall(r"\.icon-([a-z0-9-]+)::?before\s*\{\s*content:\s*['\"]\\([0-9a-f]+)", (font / "lucide.css").read_text())}
names = set()
for f in src.rglob("*.js*"):
    for block in re.findall(r"import\s*\{([^}]*)\}\s*from\s*['\"]lucide-react['\"]", f.read_text()):
        names |= {part.split(" as ")[0].strip() for part in block.split(",") if part.strip()}
kebab = lambda n: re.sub(r"(?<=[a-z])(?=[A-Z0-9])|(?<=[A-Z0-9])(?=[A-Z][a-z])|(?<=[0-9])(?=[A-Z])", "-", n).lower()
RENAMED = {"book-template": "book-dashed", "edit": "pen-square"}  # lucide-react's older names
# MailVault's own drawings, copied over from the font that is replaced.
OWN = {"starfill": ("star_filled", 0xF001), "brand0": ("brand_0", 0xF002), "brand1": ("brand_1", 0xF003), "brand2": ("brand_2", 0xF004), "filethin": ("file_thin", 0xF005)}
wanted, lost = {}, []
for n in sorted(names):
    k = kebab(n)
    k = RENAMED.get(k, k)
    hit = next((c for c in (k, re.sub(r"(\d)-([a-z])$", r"\1\2", k)) if c in css), None)
    if hit: wanted[hit] = css[hit]
    else: lost.append(n)
if lost: sys.exit("not in the font: " + " ".join(lost))
from fontTools.ttLib import TTFont
old = TTFont(out)
byname = {int(c, 16): n for n, c in css.items()}
for c in old.getBestCmap():
    if c in byname: wanted.setdefault(byname[c], f"{c:x}")
subprocess.run(["pyftsubset", font / "lucide.ttf", "--unicodes=" + ",".join("U+" + c for c in wanted.values()), f"--output-file={out}", "--glyph-names"], check=True)
new = TTFont(out)
assert new["head"].unitsPerEm == old["head"].unitsPerEm
for name, (_, at) in OWN.items():
    new["glyf"][name] = old["glyf"][name]  # also adds it to the glyph order
    new["hmtx"][name] = old["hmtx"][name]
    for t in new["cmap"].tables: t.cmap[at] = name
for name, (wide, _) in new["hmtx"].metrics.items():  # lucide.ttf says 0 for all, which draws narrow icons too far left
    drawn = new["glyf"][name]
    if drawn.numberOfContours: drawn.recalcBounds(new["glyf"])  # its boxes are wrong as well
    new["hmtx"][name] = (wide, getattr(drawn, "xMin", 0))
new.save(out)
saved = TTFont(out)
for name, (_, left) in saved["hmtx"].metrics.items(): assert left == getattr(saved["glyf"][name], "xMin", 0), name
every = {n.replace("-", "_"): int(c, 16) for n, c in wanted.items()} | dict(OWN.values())
lines = ["/// Written by icons.py: MailVault's Lucide icons, and its own, as letters of the ICON face. Do not edit.", "namespace looks", ""]
lines += [f'pub const ICON_{n.upper()}: str = "\\u{{{c:x}}}"' for n, c in sorted(every.items())]
(here / "icons.blood").write_text("\n".join(lines) + "\n")
print(len(every), "icons")
