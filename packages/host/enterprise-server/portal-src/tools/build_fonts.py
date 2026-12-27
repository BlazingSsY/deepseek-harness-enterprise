"""
Static WOFF2 subsetter for the portal (invoked by tools/build-fonts.mjs, never by hand).

Reads a JSON job file (argv[1]) of the form
  {"jobs": [{"src": ".../NotoSansSC-VF.ttf", "out": ".../x.woff2", "wght": 500,
             "text": "...", "features": ["*"] | null}]}
For every job it subsets the source to `text`, pins variable fonts to a single `wght`
instance with fontTools.varLib.instancer, strips every remaining variation table and saves a
static WOFF2. Each output is re-opened and verified (flavor woff2, no fvar / gvar / STAT ...).

Requires: fonttools + brotli (installed in $TEMP/portal-font-venv by the build script).
"""
import json
import sys

from fontTools import subset
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer

VARIATION_TABLES = ("fvar", "gvar", "avar", "cvar", "HVAR", "MVAR", "VVAR", "STAT")


def gb2312_level1():
    """The 3,755 GB2312 level-1 hanzi (the standard set of frequently used characters)."""
    chars = []
    for hi in range(0xB0, 0xD8):
        for lo in range(0xA1, 0xFF):
            if hi == 0xD7 and lo > 0xF9:
                break
            chars.append(bytes([hi, lo]).decode("gb2312"))
    return "".join(chars)


def build(job):
    font = TTFont(job["src"])
    opts = subset.Options()
    opts.hinting = False
    opts.desubroutinize = True
    opts.notdef_outline = True
    opts.glyph_names = False
    opts.name_IDs = [0, 1, 2, 3, 4, 5, 6]
    opts.name_languages = [0x409]
    if job.get("features"):
        opts.layout_features = job["features"]
    text = job["text"]
    if job.get("gb2312"):
        text += gb2312_level1()
    subsetter = subset.Subsetter(opts)
    subsetter.populate(text=text)
    subsetter.subset(font)

    wght = job.get("wght")
    if "fvar" in font:
        if wght is None:
            raise SystemExit("variable source needs a wght: " + job["src"])
        axes = {a.axisTag: a for a in font["fvar"].axes}
        pin = {"wght": wght}
        for tag, axis in axes.items():
            if tag != "wght":
                pin[tag] = axis.defaultValue
        font = instancer.instantiateVariableFont(font, pin, inplace=False)
    for tag in VARIATION_TABLES:
        if tag in font:
            del font[tag]
    if wght is not None:
        font["OS/2"].usWeightClass = int(wght)

    font.flavor = "woff2"
    font.save(job["out"])

    check = TTFont(job["out"])
    if check.flavor != "woff2":
        raise SystemExit("not woff2: " + job["out"])
    left = [t for t in VARIATION_TABLES if t in check]
    if left:
        raise SystemExit("variation tables left in %s: %s" % (job["out"], left))
    glyphs = len(check.getGlyphOrder())
    cmap = len(check.getBestCmap())
    print("built %-40s wght=%-4s glyphs=%-5d cmap=%d" % (job["out"].replace("\\", "/").split("/")[-1], wght, glyphs, cmap))


def main():
    with open(sys.argv[1], "r", encoding="utf-8") as fh:
        spec = json.load(fh)
    for job in spec["jobs"]:
        build(job)


if __name__ == "__main__":
    main()
