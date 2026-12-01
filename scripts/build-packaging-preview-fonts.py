#!/usr/bin/env python3
"""Create full-glyph preview-only WOFF2 companions for large built-in fonts.

The originals remain the sole export/auto-layout source. This script never
subsets: every cmap entry and every hmtx advance must survive the round trip.
"""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path

from fontTools.ttLib import TTFont


PREVIEW_FONTS = (
    "NotoSansCJKsc-Black.otf",
    "SourceHanSerifCN-Bold.otf",
    "SourceHanSerifCN-Regular.otf",
    "FZY4JW.TTF",
    "FZLTKHJW.TTF",
    "FZZDHJW.TTF",
)


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def metrics(font: TTFont) -> dict[str, int]:
    head = font["head"]
    hhea = font["hhea"]
    os2 = font["OS/2"]
    return {
        "unitsPerEm": head.unitsPerEm,
        "hheaAscender": hhea.ascent,
        "hheaDescender": hhea.descent,
        "hheaLineGap": hhea.lineGap,
        "os2TypoAscender": os2.sTypoAscender,
        "os2TypoDescender": os2.sTypoDescender,
        "os2TypoLineGap": os2.sTypoLineGap,
        "os2WinAscent": os2.usWinAscent,
        "os2WinDescent": os2.usWinDescent,
    }


def verify(source: Path, woff2: Path) -> tuple[int, int, dict[str, int]]:
    original = TTFont(source, lazy=False, recalcBBoxes=False, recalcTimestamp=False)
    preview = TTFont(woff2, lazy=False, recalcBBoxes=False, recalcTimestamp=False)
    original_cmap = original.getBestCmap()
    preview_cmap = preview.getBestCmap()
    if set(original_cmap) != set(preview_cmap):
        raise SystemExit(f"{source.name}: cmap differs after WOFF2 conversion")
    if original.getGlyphOrder() != preview.getGlyphOrder():
        raise SystemExit(f"{source.name}: glyph order differs after WOFF2 conversion")
    original_metrics = metrics(original)
    preview_metrics = metrics(preview)
    if original_metrics != preview_metrics:
        raise SystemExit(
            f"{source.name}: vertical metrics differ ({original_metrics} != {preview_metrics})"
        )
    original_hmtx = original["hmtx"].metrics
    preview_hmtx = preview["hmtx"].metrics
    for glyph in original.getGlyphOrder():
        if original_hmtx[glyph] != preview_hmtx[glyph]:
            raise SystemExit(f"{source.name}: hmtx differs for {glyph}")
    if original["name"].getDebugName(1) != preview["name"].getDebugName(1):
        raise SystemExit(f"{source.name}: family name differs after WOFF2 conversion")
    return len(original.getGlyphOrder()), len(original_cmap), original_metrics


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--fonts-dir",
        type=Path,
        default=Path(__file__).resolve().parents[1] / "packaging" / "fonts",
    )
    args = parser.parse_args()
    fonts_dir: Path = args.fonts_dir
    entries: list[dict[str, object]] = []
    for name in PREVIEW_FONTS:
        source = fonts_dir / name
        if not source.is_file():
            raise SystemExit(f"missing built-in font: {source}")
        target = source.with_suffix(".woff2")
        font = TTFont(source, lazy=False, recalcBBoxes=False, recalcTimestamp=False)
        font.flavor = "woff2"
        font.save(target, reorderTables=False)
        font.close()
        glyph_count, code_point_count, vertical_metrics = verify(source, target)
        entries.append(
            {
                "source": name,
                "woff2": target.name,
                "sourceSha256": sha256(source),
                "woff2Sha256": sha256(target),
                "sourceBytes": source.stat().st_size,
                "woff2Bytes": target.stat().st_size,
                "glyphCount": glyph_count,
                "codePointCount": code_point_count,
                "verticalMetrics": vertical_metrics,
            }
        )
        print(
            f"{name}: {source.stat().st_size} -> {target.stat().st_size} bytes, "
            f"{glyph_count} glyphs, {code_point_count} code points"
        )
    manifest = {"schemaVersion": 1, "fonts": entries}
    (fonts_dir / "preview-woff2.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )


if __name__ == "__main__":
    main()
