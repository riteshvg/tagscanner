#!/usr/bin/env python3
"""Build and verify a runtime-only Chrome Web Store ZIP from this checkout."""
import argparse
import base64
import hashlib
import json
import posixpath
from pathlib import Path
import re
import struct
import subprocess
from html.parser import HTMLParser
from urllib.parse import unquote, urlsplit
import zipfile

ROOT = Path(__file__).resolve().parent.parent
ASSET_TYPES = {".js", ".css", ".png", ".jpg", ".jpeg", ".svg", ".woff", ".woff2", ".ttf", ".eot", ".txt"}


class References(HTMLParser):
    def __init__(self):
        super().__init__()
        self.paths = []
        self.errors = []

    def handle_starttag(self, tag, attributes):
        attrs = dict(attributes)
        if any(name.startswith("on") for name in attrs):
            self.errors.append("inline event handler")
        if tag == "script" and not attrs.get("src"):
            if attrs.get("type", "").lower() not in {"application/json", "application/ld+json"}:
                self.errors.append("inline executable script")
        for key in ("src", "href"):
            value = attrs.get(key, "")
            if not value:
                continue
            remote = bool(urlsplit(value).scheme or value.startswith("//"))
            if remote:
                if tag == "script" or (tag == "link" and attrs.get("rel") == "stylesheet"):
                    self.errors.append("remote executable/style reference: " + value)
                continue
            self.paths.append(value)


def resolve(source, value):
    path = unquote(urlsplit(value).path)
    if not path:
        return None
    return posixpath.normpath(path.lstrip("/") if path.startswith("/") else str(source.parent / path))

def unique_paths(files):
    names = {}
    for name in sorted(files):
        key = name.casefold()
        if key in names:
            raise RuntimeError(f"Duplicate files found in package: {names[key]}, {name}")
        names[key] = name
    return names


def build(output):
    manifest = json.loads((ROOT / "manifest.json").read_text())
    assert manifest["manifest_version"] == 3
    assert len(manifest["description"]) <= 132
    version = tuple(int(part) for part in manifest["version"].split("."))
    assert 1 <= len(version) <= 4 and all(0 <= part <= 65535 for part in version)
    assert version > (2, 5, 7), "Version must exceed the currently published 2.5.7"
    assert "<all_urls>" not in manifest.get("host_permissions", [])
    for size, name in manifest["icons"].items():
        image = (ROOT / name).read_bytes()
        assert image[:8] == b"\x89PNG\r\n\x1a\n"
        assert struct.unpack(">II", image[16:24]) == (int(size), int(size)), "Icon dimensions: " + name
    key_digest = hashlib.sha256(base64.b64decode(manifest["key"])).hexdigest()[:32]
    extension_id = "".join(chr(97 + int(digit, 16)) for digit in key_digest)
    assert extension_id == "mhejdbndckkddicchjjbaehfbmjjlmjn", "Extension identity changed"
    files = {"manifest.json"}
    for directory in ("css", "images", "js", "vendor"):
        for path in (ROOT / directory).rglob("*"):
            relative = path.relative_to(ROOT)
            if not path.is_file() or path.is_symlink() or path.suffix.lower() not in ASSET_TYPES:
                continue
            if any(part.startswith(".") or part in {"demo", "test", "tests", "node_modules"} for part in relative.parts):
                continue
            if path.name.startswith("test"):
                continue
            if "fontawesome-free" in relative.parts and not (
                "css" in relative.parts or "webfonts" in relative.parts or path.name == "LICENSE.txt"
            ):
                continue
            files.add(relative.as_posix())
    files.update(path.name for path in ROOT.glob("*.js") if not path.name.startswith("test"))
    canonical_names = unique_paths(files)
    pending = ["popup.html", manifest["background"]["service_worker"]]
    pending += list(manifest["icons"].values())
    for resource in manifest.get("web_accessible_resources", []):
        pending += resource["resources"]
    checked = set()
    errors = []
    while pending:
        name = pending.pop()
        # macOS can resolve a differently cased JS literal to the same file.
        # Keep the actual directory-entry spelling in the archive.
        name = canonical_names.get(name.casefold(), name)
        if name in checked:
            continue
        checked.add(name)
        path = ROOT / name
        if not path.is_file() or not path.resolve().is_relative_to(ROOT):
            errors.append("Missing or invalid runtime reference: " + name)
            continue
        files.add(name)
        canonical_names[name.casefold()] = name
        if path.suffix == ".html":
            parser = References()
            parser.feed(path.read_text())
            errors.extend(name + ": " + error for error in parser.errors)
            for value in parser.paths:
                reference = resolve(Path(name), value)
                if reference:
                    pending.append(reference)
        elif path.suffix == ".js":
            # Resolve literal page navigation and locally injected scripts.
            text = path.read_text()
            for value in re.findall(r"""['"`]([A-Za-z0-9_./-]+\.(?:html|js))(?:[?#][^'"`\s]*)?['"`]""", text):
                relative = resolve(Path(name), value)
                if (ROOT / relative).is_file():
                    pending.append(relative)
                elif (ROOT / value).is_file():
                    pending.append(value)
        elif path.suffix == ".css":
            for value in re.findall(r"url\(\s*['\"]?([^)'\"\s]+)", path.read_text()):
                if not urlsplit(value).scheme and not value.startswith("//"):
                    pending.append(resolve(Path(name), value))
    for name in sorted(files):
        path = ROOT / name
        if path.suffix == ".js":
            result = subprocess.run(
                ["node", "-e", "new(require('node:vm').Script)(require('node:fs').readFileSync(0,'utf8'))"],
                input=path.read_bytes(), capture_output=True
            )
            if result.returncode:
                result = subprocess.run(["node", "--check", "--input-type=module"], input=path.read_bytes(), capture_output=True)
            if result.returncode:
                errors.append(name + ": invalid JavaScript\n" + result.stderr.decode()[:500])
        if path.suffix in {".js", ".html", ".css", ".json", ".txt"}:
            if re.search(rb"-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\bAKIA[A-Z0-9]{16}\b", path.read_bytes()):
                errors.append(name + ": potential credential")
    if errors:
        raise RuntimeError("\n".join(errors))
    unique_paths(files)
    assert output.parent.is_dir(), "Output directory does not exist"
    with zipfile.ZipFile(output, "x", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        for name in sorted(files):
            archive.write(ROOT / name, name)
    with zipfile.ZipFile(output) as archive:
        assert archive.testzip() is None, "ZIP checksum failure"
        unique_paths(archive.namelist())
        assert json.loads(archive.read("manifest.json")) == manifest
        assert set(archive.namelist()) == files
        for name in files:
            assert archive.read(name) == (ROOT / name).read_bytes(), "Source mismatch: " + name
    print(f"Verified TagScanner {manifest['version']}: {len(files)} runtime files; ID {extension_id}")
    print(f"{output} ({output.stat().st_size:,} bytes)")
    print("SHA-256: " + hashlib.sha256(output.read_bytes()).hexdigest())


if __name__ == "__main__":
    arguments = argparse.ArgumentParser(description=__doc__)
    arguments.add_argument("--output", type=Path, required=True)
    build(arguments.parse_args().output.resolve())
