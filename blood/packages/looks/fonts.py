"""Writes the faces with digits of one width, and the one-width face.

    python3 fonts.py <mail-vault-app>/src/assets/fonts <assets>   (needs fonttools with brotli)

Each comes from the face that is there; its digits are the font's own `tnum` ones, moved by the face's letter spacing."""
import copy, pathlib, sys
from fontTools.ttLib import TTFont

fonts, assets = map(pathlib.Path, sys.argv[1:3])
for face, weight in [("regular", 400), ("medium", 500), ("semibold", 600), ("bold", 700), ("title", 600)]:
    to, of = TTFont(assets / f"{face}.ttf"), TTFont(fonts / f"instrument-sans-latin-{weight}.woff2")
    swap = {}
    for lookup in of["GSUB"].table.LookupList.Lookup:
        for sub in lookup.SubTable:
            for a, b in getattr(sub, "mapping", {}).items():
                if b.endswith(".tf"):
                    swap[a] = b
    there, here = of.getBestCmap(), to.getBestCmap()
    for c in "0123456789":
        name, src = here[ord(c)], swap[there[ord(c)]]
        spaced = to["hmtx"][name][0] - of["hmtx"][there[ord(c)]][0]
        glyph = copy.deepcopy(of["glyf"][src])
        assert not glyph.isComposite()
        glyph.removeHinting()
        to["glyf"][name] = glyph
        to["hmtx"][name] = (of["hmtx"][src][0] + spaced, of["hmtx"][src][1])
    for record in to["name"].names:
        if record.nameID in (1, 4, 6, 16):
            record.string = str(record) + " Tab"
    to.save(assets / f"{face}-tab.ttf")
mono = TTFont(fonts / "jetbrains-mono-latin.woff2")
if "fvar" in mono:
    from fontTools.varLib.instancer import instantiateVariableFont
    mono = instantiateVariableFont(mono, {"wght": 400})
mono.flavor = None
mono.save(assets / "mono.ttf")
