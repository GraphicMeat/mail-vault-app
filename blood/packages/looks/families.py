"""Writes the files of the faces a person can pick in Settings: assets/fonts/<id>-<cut>.ttf, for `FAMILIES` in families.blood.

    python3 families.py <mail-vault-app> <assets>   (needs fonttools with brotli)

The cuts are those of `looks.FACES`: four weights, and the title's and the subject's with MailVault's letter spacing in them.
A family whose digits aren't of one width by themselves gets them a second time with the font's own `tnum` digits, as `-tab`."""
import pathlib, shutil, sys, tempfile
from fontTools.merge import Merger
from fontTools.subset import Options, Subsetter
from fontTools.ttLib import TTFont
from fontTools.ttLib.scaleUpem import scale_upem
from fontTools.varLib.instancer import instantiateVariableFont

app, assets = map(pathlib.Path, sys.argv[1:3])
of, to = app / "src/assets/fonts", assets / "fonts"
FAMILIES = {"inter": "inter", "atkinson": "atkinson-hyperlegible-next", "ibm-plex-sans": "ibm-plex-sans", "source-sans": "source-sans-3",
            "jetbrains-mono": "jetbrains-mono", "fira-code": "fira-code", "ibm-plex-mono": "ibm-plex-mono"}
CUTS = [("regular", 400, 0), ("medium", 500, 0), ("semibold", 600, 0), ("bold", 700, 0), ("title", 600, -20), ("subject", 600, -35)]
DIGITS = "0123456789"


def cut(name, script, weight):
    one = of / f"{name}-{script}-{weight}.woff2"
    font = TTFont(one if one.exists() else of / f"{name}-{script}.woff2")
    if "fvar" in font:
        font = instantiateVariableFont(font, {"wght": weight})
    for table in ("STAT", "MVAR", "HVAR", "avar"):
        if table in font:
            del font[table]
    keep = Options(layout_features=["kern", "mark", "mkmk", "ccmp", "liga", "calt", "tnum"], hinting=False, notdef_outline=True, name_IDs=[1, 2, 4, 6, 13, 14])
    only = Subsetter(keep)
    # Of the second script what Europe's languages and money need, as in the app's own face; the system's face has the rest.
    only.populate(unicodes=[u for u in font.getBestCmap() if script == "latin" or u < 0x250 or 0x20A0 <= u < 0x20D0])
    only.subset(font)
    if font["head"].unitsPerEm != 1000:
        scale_upem(font, 1000)
    font.flavor = None
    return font


def tabular(font):
    """The digit glyphs of the font's tnum feature."""
    swap = {}
    gsub = font["GSUB"].table if "GSUB" in font else None
    for f in gsub.FeatureList.FeatureRecord if gsub else []:
        if f.FeatureTag == "tnum":
            for i in f.Feature.LookupListIndex:
                for sub in gsub.LookupList.Lookup[i].SubTable:
                    swap.update(getattr(getattr(sub, "ExtSubTable", sub), "mapping", {}))
    return swap


shutil.rmtree(to, ignore_errors=True)
to.mkdir()
for id, name in FAMILIES.items():
    shutil.copy(app / f"public/licenses/fonts/{name}.txt", to / f"{id}.txt")
    for label, weight, by in CUTS:
        with tempfile.TemporaryDirectory() as tmp:
            parts = []
            for script in ("latin", "latin-ext"):
                cut(name, script, weight).save(f"{tmp}/{script}.ttf")
                parts.append(f"{tmp}/{script}.ttf")
            font = Merger().merge(parts)
        cmap = font.getBestCmap()
        for g, (w, left) in list(font["hmtx"].metrics.items()):
            if w and by:
                font["hmtx"][g] = (max(w + by, 0), left)
        family = f"BV {id} {label}"
        for record in font["name"].names:
            if record.nameID in (1, 4, 6, 16):
                record.string = family if record.nameID != 6 else family.replace(" ", "-")
        font.save(to / f"{id}-{label}.ttf")
        if label == "subject" or len({font["hmtx"][cmap[ord(d)]][0] for d in DIGITS}) == 1:
            continue
        swap = tabular(font)
        for table in font["cmap"].tables:
            for d in DIGITS:
                if ord(d) in table.cmap:
                    table.cmap[ord(d)] = swap[cmap[ord(d)]]
        for record in font["name"].names:
            if record.nameID in (1, 4, 6, 16):
                record.string = str(record) + " Tab"
        font.save(to / f"{id}-{label}-tab.ttf")
