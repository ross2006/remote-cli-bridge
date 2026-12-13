#!/usr/bin/env python3
import argparse
import ipaddress
import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


# Keep local overrides, extra scripts, repository metadata and file timestamps out of releases.
PLUGIN_FILES = (
    "ghost.json", "main.js", "icon.png", "accounts.cjs", "claude-harness.cjs", "claude.cjs",
    "codex.cjs", "controller.cjs", "native.cjs", "profiles.cjs", "sample.cjs", "session.cjs",
    "wire.cjs", "worker.cjs", "workspace.cjs", "activity.cjs", "connections.cjs", "settings.html", "settings.css", "settings.js", "setup-login.cjs",
)
DOCS = ("LICENSE", "README.md", "profiles.example.json")


def check_examples(filename):
    example = json.loads(filename.read_bytes())
    ranges = [ipaddress.ip_network(net) for net in ("192.0.2.0/24", "198.51.100.0/24", "203.0.113.0/24")]
    fields = {"driver", "name", "host", "user", "identityFile", "proxy", "models", "cwd", "claudeAuth", "workspacePort"}
    if set(example) != {"version", "profiles"} or example["version"] != 2:
        raise ValueError("Invalid example configuration")
    for profile in example["profiles"].values():
        proxy = profile["proxy"]
        if (set(profile) - fields or set(proxy) != {"port", "expectedPeer"}
                or profile["user"] != "agent" or profile["identityFile"] != "~/.ssh/remote_agent"
                or any(set(model) != {"id", "name"} for model in profile.get("models", []))):
            raise ValueError("Only placeholder account fields may ship")
        for address in (profile["host"], proxy["expectedPeer"]):
            if not any(ipaddress.ip_address(address) in net for net in ranges):
                raise ValueError("Examples must use documentation addresses")


def pack(destination, entries):
    with ZipFile(destination, "w") as package:
        for source, name in entries:
            if source.is_symlink() or source.parent.is_symlink() or not source.is_file():
                raise ValueError(f"Invalid release file: {name}")
            info = ZipInfo(name)
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            package.writestr(info, source.read_bytes(), compress_type=ZIP_DEFLATED)
    print(destination)


def main():
    root = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser(description="Build the Cindy plugin package.")
    parser.add_argument("--out", type=Path, default=root / "dist")
    parser.add_argument("--source", action="store_true", help="Include a separate, clean source archive")
    options = parser.parse_args()
    options.out.mkdir(parents=True, exist_ok=True)
    plugin = root / "plugin"
    check_examples(root / "profiles.example.json")
    manifest = json.loads((plugin / "ghost.json").read_text(encoding="utf-8"))
    release = options.out / f"{manifest['id']}-{manifest['version']}.cindy"
    sources = [plugin / name for name in PLUGIN_FILES] + [root / name for name in DOCS]
    pack(release, [(file, file.name) for file in sources])
    if options.source:
        sources.extend(root / name for name in (".gitignore", "build.py", "tests/bridge.test.cjs", "tests/unified.test.cjs", "tests/settings.test.cjs", "tests/setup-login.test.cjs", "tests/activity.test.cjs"))
        pack(release.with_name(release.stem + "-source.zip"),
             [(file, "remote-cli-bridge/" + file.relative_to(root).as_posix()) for file in sources])


if __name__ == "__main__":
    main()
