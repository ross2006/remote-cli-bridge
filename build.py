#!/usr/bin/env python3
import argparse
import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile


def main():
    root = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser(description="Build the Cindy plugin package.")
    parser.add_argument("--out", type=Path, default=root / "dist")
    options = parser.parse_args()
    options.out.mkdir(parents=True, exist_ok=True)
    plugin = root / "plugin"
    manifest = json.loads((plugin / "ghost.json").read_text(encoding="utf-8"))
    release = options.out / f"{manifest['id']}-{manifest['version']}.cindy"
    sources = [plugin / "ghost.json", plugin / "main.js", *sorted(plugin.glob("*.cjs"))]
    sources.append(plugin / "icon.png")
    sources.extend(root / name for name in ("LICENSE", "README.md", "profiles.example.json"))
    with ZipFile(release, "w", ZIP_DEFLATED) as package:
        for source in sources:
            if source.is_symlink():
                raise ValueError(f"Unexpected symlink: {source.name}")
            package.write(source, source.name)
    print(release)


if __name__ == "__main__":
    main()
