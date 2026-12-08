#!/usr/bin/env python3
"""Update every maintained application version string from a single command."""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
VERSION_RE = re.compile(r"\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?")

# Files that must contain the current version. These are written only after all
# preconditions pass, so a partial bump cannot be committed by accident.
REQUIRED_FILES = [
    "app/package.json",
    "src-tauri/Cargo.toml",
    "src-tauri/tauri.conf.json",
    "core/src/version.hpp",
    "app/src/renderer/src/store/app.ts",
    "tools/pipeline/test_core.py",
]

OPTIONAL_FILES = [
    "README.md",
    "README.en.md",
]


def read_version() -> str:
    return (ROOT / "VERSION").read_text(encoding="utf-8").strip()


def count_occurrences(path: Path, old: str) -> int:
    return path.read_bytes().count(old.encode("utf-8"))


def replace_text(path: Path, old: str, new: str) -> int:
    data = path.read_bytes()
    old_bytes = old.encode("utf-8")
    count = data.count(old_bytes)
    if count:
        path.write_bytes(data.replace(old_bytes, new.encode("utf-8")))
    return count


def replace_lock_version(path: Path, old: str, new: str) -> int:
    data = path.read_bytes()
    pattern = re.compile(
        rb'(name = "gitmanager-tauri"\r?\nversion = ")' + re.escape(old.encode("utf-8")) + rb'(")'
    )
    updated, count = pattern.subn(rb"\g<1>" + new.encode("utf-8") + rb"\g<2>", data)
    if count:
        path.write_bytes(updated)
    return count


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("version", help="new version, for example 0.1.0-beta.4")
    parser.add_argument("--dry-run", action="store_true", help="show replacement counts without writing")
    args = parser.parse_args()

    new_version = args.version.strip()
    if not VERSION_RE.fullmatch(new_version):
        print(f"invalid version: {new_version!r}", file=sys.stderr)
        return 1

    old_version = read_version()
    if old_version == new_version:
        print(f"version is already {new_version}")
        return 0

    missing: list[str] = []
    for relative in REQUIRED_FILES:
        path = ROOT / relative
        if not path.exists():
            missing.append(f"{relative} (missing)")
            continue
        if count_occurrences(path, old_version) == 0:
            missing.append(f"{relative} (does not contain {old_version})")

    lock_path = ROOT / "src-tauri" / "Cargo.lock"
    lock_data = lock_path.read_bytes()
    lock_pattern = re.compile(
        rb'name = "gitmanager-tauri"\r?\nversion = "' + re.escape(old_version.encode("utf-8")) + rb'"'
    )
    if not lock_pattern.search(lock_data):
        missing.append(f"src-tauri/Cargo.lock (does not contain gitmanager-tauri {old_version})")

    if missing:
        print("cannot bump version:", file=sys.stderr)
        for item in missing:
            print(f"  - {item}", file=sys.stderr)
        return 1

    if args.dry_run:
        print(f"{old_version} -> {new_version} (dry run)")
        for relative in REQUIRED_FILES + OPTIONAL_FILES:
            print(f"  {relative}: {count_occurrences(ROOT / relative, old_version)}")
        print(f"  src-tauri/Cargo.lock: {len(lock_pattern.findall(lock_data))}")
        print("  VERSION: 1")
        return 0

    replacements: list[tuple[str, int]] = []
    for relative in REQUIRED_FILES + OPTIONAL_FILES:
        count = replace_text(ROOT / relative, old_version, new_version)
        replacements.append((relative, count))

    lock_count = replace_lock_version(lock_path, old_version, new_version)
    (ROOT / "VERSION").write_bytes((new_version + "\n").encode("utf-8"))

    print(f"{old_version} -> {new_version}")
    for relative, count in replacements:
        print(f"  {relative}: {count}")
    print(f"  src-tauri/Cargo.lock: {lock_count}")
    print("  VERSION: 1")
    print()
    print("Next: update CHANGELOG.md, then run the build/tests and commit the changes.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
