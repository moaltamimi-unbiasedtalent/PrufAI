"""Exercise the actual read-only decoder gate with synthetic scanner evidence."""

from __future__ import annotations

import hashlib
import json
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest

ROOT = Path(__file__).resolve().parents[3]
CHECK = ROOT / "scripts/check-decoder-evidence.py"
IMAGE = "prufai-o1a-decoder:synthetic"
IMAGE_ID = "sha256:" + "a" * 64
FIXED = {
    "apt": "2.8.4ubuntu0.1",
    "libapt-pkg6.0t64": "2.8.4ubuntu0.1",
    "libc6": "2.39-0ubuntu8.13",
    "libc-bin": "2.39-0ubuntu8.13",
}
FILES = ("decoder.identity.json", "decoder.trivy.json", "decoder-apt-versions.tsv")


class Bundle:
    def __init__(self, path: Path) -> None:
        self.path = path
        self.versions = dict(FIXED)
        self.identity: dict[str, Any] = {
            "source": IMAGE,
            "reference": IMAGE,
            "image_id": IMAGE_ID,
            "os": "linux",
            "architecture": "amd64",
        }
        self.report: dict[str, Any] = {
            "SchemaVersion": 2,
            "ArtifactType": "container_image",
            "Metadata": {
                "ImageID": IMAGE_ID,
                "OS": {"Family": "ubuntu", "Name": "24.04"},
                "ImageConfig": {"os": "linux", "architecture": "amd64"},
            },
            "Results": [{"Class": "os-pkgs", "Packages": [], "Vulnerabilities": []}],
        }
        self.refresh_packages()

    def refresh_packages(self) -> None:
        inventory = []
        for name, version in self.versions.items():
            value = {
                "Name": name,
                "Version": version,
                "Arch": "amd64",
                "SrcName": "glibc" if name in {"libc6", "libc-bin"} else "apt",
            }
            if "-" in version:
                value["Version"], value["Release"] = version.rsplit("-", 1)
            inventory.append(value)
        self.report["Results"][0]["Packages"] = inventory

    def save(self) -> None:
        (self.path / FILES[0]).write_text(json.dumps(self.identity))
        (self.path / FILES[1]).write_text(json.dumps(self.report))
        (self.path / FILES[2]).write_text(
            "".join(f"{name}\t{version}\n" for name, version in self.versions.items())
        )

    def run(self, *, accepted: bool = False) -> subprocess.CompletedProcess[str]:
        before = {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in self.path.iterdir()}
        result = subprocess.run(
            [sys.executable, str(CHECK), str(self.path), IMAGE],
            capture_output=True,
            text=True,
            check=False,
            timeout=60,
        )
        after = {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in self.path.iterdir()}
        assert before == after, "the evidence checker changed an input"
        expected = "PASS" if accepted else "FAIL"
        safe = (
            result.returncode == (0 if accepted else 1)
            and result.stdout == f"DECODER_PACKAGE_CHECK = {expected}\n"
            and not result.stderr
        )
        assert safe, "decoder gate must return only the fixed expected diagnostic"
        return result


@pytest.fixture
def bundle(tmp_path: Path) -> Bundle:
    assert shutil.which("dpkg"), "provision Debian's comparator for this focused acceptance"
    return Bundle(tmp_path)


@pytest.mark.parametrize("glibc", ["2.39-0ubuntu8.13", "2.39-0ubuntu8.14", "2.39-0ubuntu8.13.1"])
def test_accepts_fixed_and_later_debian_versions_without_mutating_inputs(
    bundle: Bundle, glibc: str
) -> None:
    bundle.versions.update({"libc6": glibc, "libc-bin": glibc})
    bundle.refresh_packages()
    bundle.save()
    bundle.run(accepted=True)


@pytest.mark.parametrize(
    "name,old",
    [
        ("apt", "2.8.3"),
        ("libapt-pkg6.0t64", "2.8.3"),
        ("libc6", "2.39-0ubuntu8.9"),
        ("libc-bin", "2.39-0ubuntu8.9"),
        ("libc6", "2.39-0ubuntu8.13~rc1"),
    ],
)
def test_rejects_each_old_package_even_when_scan_lists_no_cve(
    bundle: Bundle, name: str, old: str
) -> None:
    bundle.versions[name] = old
    bundle.refresh_packages()
    bundle.save()
    bundle.run()


@pytest.mark.parametrize("cve", ["CVE-2026-109518", "CVE-2026-136270"])
def test_rejects_target_advisory_even_when_scanner_status_says_fixed(
    bundle: Bundle, cve: str
) -> None:
    bundle.report["Results"][0]["Vulnerabilities"] = [{"VulnerabilityID": cve, "Status": "fixed"}]
    bundle.save()
    bundle.run()


def test_original_old_glibc_and_available_fix_are_not_a_patch_receipt(bundle: Bundle) -> None:
    bundle.versions.update({"libc6": "2.39-0ubuntu8.9", "libc-bin": "2.39-0ubuntu8.9"})
    bundle.refresh_packages()
    bundle.report["Results"][0]["Vulnerabilities"] = [
        {
            "VulnerabilityID": "CVE-2026-136270",
            "Status": "fixed",
            "FixedVersion": "2.39-0ubuntu8.13",
        }
    ]
    bundle.save()
    bundle.run()


@pytest.mark.parametrize(
    "field,value",
    [
        ("source", "other-image"),
        ("reference", "other-image"),
        ("image_id", "sha256:" + "b" * 64),
        ("os", "other"),
    ],
)
def test_rejects_identity_conflicts(bundle: Bundle, field: str, value: str) -> None:
    bundle.identity[field] = value
    bundle.save()
    bundle.run()


@pytest.mark.parametrize(
    "case", ["scan-image", "distribution", "architecture", "schema", "artifact"]
)
def test_rejects_unsupported_or_mismatched_scan(bundle: Bundle, case: str) -> None:
    if case == "scan-image":
        bundle.report["Metadata"]["ImageID"] = "sha256:" + "b" * 64
    elif case == "distribution":
        bundle.report["Metadata"]["OS"]["Name"] = "22.04"
    elif case == "architecture":
        bundle.report["Metadata"]["ImageConfig"]["architecture"] = "arm64"
    elif case == "schema":
        bundle.report["SchemaVersion"] = 999
    else:
        bundle.report["ArtifactType"] = "filesystem"
    bundle.save()
    bundle.run()


@pytest.mark.parametrize(
    "case",
    [
        "missing-results",
        "empty-results",
        "empty-inventory",
        "missing-package",
        "duplicate-package",
        "stale-version",
        "invalid-findings",
        "wrong-package-arch",
        "wrong-package-source",
    ],
)
def test_missing_or_conflicting_scan_cannot_pass(bundle: Bundle, case: str) -> None:
    result = bundle.report["Results"][0]
    if case == "missing-results":
        del bundle.report["Results"]
    elif case == "empty-results":
        bundle.report["Results"] = []
    elif case == "empty-inventory":
        result["Packages"] = []
    elif case == "missing-package":
        result["Packages"].pop()
    elif case == "duplicate-package":
        result["Packages"].append(dict(result["Packages"][0]))
    elif case == "stale-version":
        result["Packages"][-1]["Release"] = "0ubuntu8.9"
    elif case == "wrong-package-arch":
        result["Packages"][-1]["Arch"] = "arm64"
    elif case == "wrong-package-source":
        result["Packages"][-1]["SrcName"] = "other"
    else:
        result["Vulnerabilities"] = {}
    bundle.save()
    bundle.run()


@pytest.mark.parametrize("file", FILES)
def test_missing_original_input_is_not_success(bundle: Bundle, file: str) -> None:
    bundle.save()
    (bundle.path / file).unlink()
    bundle.run()


@pytest.mark.parametrize("case", ["duplicate", "missing", "extra", "invalid-version", "malformed"])
def test_rejects_invalid_package_receipt(bundle: Bundle, case: str) -> None:
    bundle.save()
    p = bundle.path / FILES[2]
    if case == "duplicate":
        p.write_text(p.read_text() + "libc6\t2.39-0ubuntu8.13\n")
    elif case == "missing":
        p.write_text("\n".join(p.read_text().splitlines()[:-1]) + "\n")
    elif case == "extra":
        p.write_text(p.read_text() + "unknown\t1.0\n")
    elif case == "invalid-version":
        p.write_text(p.read_text().replace("2.39-0ubuntu8.13", "2.39;do-not-execute"))
    else:
        p.write_text("not a TSV receipt")
    bundle.run()


@pytest.mark.parametrize("case", ["truncated", "duplicate-key", "wrong-root"])
def test_malformed_json_has_only_fixed_safe_diagnostics(bundle: Bundle, case: str) -> None:
    bundle.save()
    canary = "SYNTHETIC_UNPRINTED_DECODER_CANARY"
    data = {
        "truncated": '{"private":"' + canary + '",',
        "duplicate-key": '{"private":"' + canary + '","private":0}',
        "wrong-root": json.dumps([canary]),
    }[case]
    (bundle.path / FILES[1]).write_text(data)
    result = bundle.run()
    leaked = canary in result.stdout + result.stderr
    assert not leaked, "private input appeared in a decoder diagnostic"


def test_unrelated_findings_remain_informational_and_input_order_does_not_matter(
    bundle: Bundle,
) -> None:
    bundle.report["Results"][0]["Vulnerabilities"] = [
        {"VulnerabilityID": "CVE-SYNTHETIC-OTHER", "Severity": "HIGH"}
    ]
    bundle.versions = dict(reversed(list(bundle.versions.items())))
    bundle.refresh_packages()
    bundle.save()
    bundle.run(accepted=True)


def test_missing_debian_comparator_fails_closed(
    bundle: Bundle, monkeypatch: pytest.MonkeyPatch
) -> None:
    bundle.save()
    monkeypatch.setenv("PATH", "/nonexistent/decoder-comparator")
    bundle.run()


@pytest.mark.parametrize("file", FILES[:2], ids=["identity", "trivy"])
@pytest.mark.parametrize("complete", [False, True], ids=["truncated", "complete"])
def test_deeply_nested_json_has_only_fixed_safe_diagnostics(
    bundle: Bundle, file: str, complete: bool
) -> None:
    bundle.save()
    canary = "SYNTHETIC_UNPRINTED_DECODER_CANARY"
    data = '{"private":' + json.dumps(canary) + ',"nested":' + "[" * 2048
    if complete:
        data += "0" + "]" * 2048 + "}"
    (bundle.path / file).write_text(data)
    result = bundle.run()
    safe = canary not in result.stdout + result.stderr and "Traceback" not in result.stderr
    assert safe, "private input or traceback appeared in a decoder diagnostic"
