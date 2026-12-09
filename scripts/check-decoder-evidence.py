"""Read-only APT/glibc gate for the existing decoder evidence bundle."""

from __future__ import annotations

import json
import re
import subprocess
import sys
from pathlib import Path
from typing import Any

MINIMUM = {
    "apt": "2.8.4ubuntu0.1",
    "libapt-pkg6.0t64": "2.8.4ubuntu0.1",
    "libc6": "2.39-0ubuntu8.13",
    "libc-bin": "2.39-0ubuntu8.13",
}
TARGET_CVES = {"CVE-2026-109518", "CVE-2026-136270"}


def unique_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate key")
        result[key] = value
    return result


def read_object(path: Path) -> dict[str, Any]:
    value = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique_object)
    if not isinstance(value, dict):
        raise TypeError("object required")
    return value


def verify(directory: Path, expected_image: str) -> None:
    identity = read_object(directory / "decoder.identity.json")
    report = read_object(directory / "decoder.trivy.json")
    image_id = identity.get("image_id")
    if (
        not isinstance(image_id, str)
        or not re.fullmatch(r"sha256:[a-f0-9]{64}", image_id)
        or identity.get("source") != expected_image
        or identity.get("reference") != expected_image
        or identity.get("os") != "linux"
        or identity.get("architecture") not in {"amd64", "arm64"}
        or report.get("SchemaVersion") != 2
        or report.get("ArtifactType") != "container_image"
    ):
        raise ValueError("image identity mismatch")
    metadata = report.get("Metadata")
    if not isinstance(metadata, dict) or metadata.get("ImageID") != image_id:
        raise ValueError("scan identity mismatch")
    system = metadata.get("OS")
    config = metadata.get("ImageConfig")
    if (
        not isinstance(system, dict)
        or system.get("Family") != "ubuntu"
        or system.get("Name") != "24.04"
        or not isinstance(config, dict)
        or config.get("os") != "linux"
        or config.get("architecture") != identity["architecture"]
    ):
        raise ValueError("unsupported decoder platform")

    versions: dict[str, str] = {}
    for line in (directory / "decoder-apt-versions.tsv").read_text(encoding="utf-8").splitlines():
        fields = line.split("\t")
        if len(fields) != 2 or fields[0] in versions or fields[0] not in MINIMUM:
            raise ValueError("invalid package receipt")
        name, version = fields
        if not re.fullmatch(r"[0-9][A-Za-z0-9.+:~-]{0,127}", version):
            raise ValueError("invalid package version")
        versions[name] = version
    if versions.keys() != MINIMUM.keys():
        raise ValueError("missing package receipt")

    results = report.get("Results")
    if not isinstance(results, list) or not results:
        raise ValueError("missing scan results")
    packages: dict[str, str] = {}
    for result in results:
        if not isinstance(result, dict):
            raise TypeError("invalid scan result")
        vulnerabilities = result.get("Vulnerabilities", [])
        if vulnerabilities is None:
            vulnerabilities = []
        if not isinstance(vulnerabilities, list):
            raise TypeError("invalid findings")
        for finding in vulnerabilities:
            if not isinstance(finding, dict) or not isinstance(finding.get("VulnerabilityID"), str):
                raise TypeError("invalid finding")
            if finding["VulnerabilityID"] in TARGET_CVES:
                raise ValueError("target advisory remains")
        if result.get("Class") != "os-pkgs":
            continue
        inventory = result.get("Packages")
        if not isinstance(inventory, list) or not inventory:
            raise ValueError("missing package inventory")
        for package in inventory:
            if not isinstance(package, dict):
                raise TypeError("invalid package inventory")
            package_name = package.get("Name")
            if not isinstance(package_name, str):
                raise TypeError("invalid package name")
            if package_name not in MINIMUM:
                continue
            source_package = "glibc" if package_name in {"libc6", "libc-bin"} else "apt"
            if (
                package.get("Arch") != identity["architecture"]
                or package.get("SrcName") != source_package
            ):
                raise ValueError("package platform or source mismatch")
            inventory_version, release = package.get("Version"), package.get("Release")
            if (
                package_name in packages
                or not isinstance(inventory_version, str)
                or (release is not None and not isinstance(release, str))
            ):
                raise ValueError("ambiguous package inventory")
            packages[package_name] = inventory_version + ("-" + release if release else "")
    if packages != versions:
        raise ValueError("package receipt and scan disagree")
    for name, minimum in MINIMUM.items():
        completed = subprocess.run(
            ["dpkg", "--compare-versions", versions[name], "ge", minimum],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=5,
            check=False,
        )
        if completed.returncode != 0:
            raise ValueError("package below fixed minimum")


def main() -> int:
    try:
        if len(sys.argv) != 3:
            raise ValueError("evidence directory and expected image required")
        verify(Path(sys.argv[1]), sys.argv[2])
    except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError, RecursionError):
        # Never print raw input, paths, parser excerpts or subprocess diagnostics.
        print("DECODER_PACKAGE_CHECK = FAIL")
        return 1
    print("DECODER_PACKAGE_CHECK = PASS")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
