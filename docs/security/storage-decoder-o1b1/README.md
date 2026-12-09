# O1B.1 decoder remediation and MinIO request containment

The starting main commit is `121a5efcb7177a8c3c4337bb12ec31ed4b00ec13`, the PR #51 merge. [Application CI](https://github.com/moaltamimi-unbiasedtalent/PrufAI/actions/runs/42518049084) and [O1A evidence](https://github.com/moaltamimi-unbiasedtalent/PrufAI/actions/runs/42518049101) passed on that SHA. The single Alembic head is `0043_privacy_case_foundation`. The [O1A inventory](../supply-chain-o1a/README.md) and its artifacts remain historical evidence.

## Decoder

The pinned Ubuntu Noble base used by the decoder contained APT `2.8.3`. The decoder build uses the official signed Noble archives over HTTPS and supplies the CA bundle from the existing digest-pinned Go builder. Acquisition retries are disabled before the first update and throughout the package install. The build installs and asserts fixed versions of both `apt` and `libapt-pkg6.0t64`, requiring at least `2.8.4ubuntu0.1`. The existing FFmpeg pin and offline, unprivileged decoder runtime are preserved. [Canonical CVE and fixed version](https://ubuntu.com/security/CVE-2026-109518) · [Canonical mitigation guidance](https://ubuntu.com/blog/apt-vulnerability-fixes-available)

The evidence job rebuilds the Linux amd64 decoder, verifies installed versions in the actual image with networking disabled, and asserts that its Trivy results do not contain this CVE. It preserves the image config ID, package inventory, CycloneDX SBOM, database timestamp and full findings. The required application tests exercise real synthetic audio, full inspection, invalid media, duration and timestamp rules, checksum evidence and transcription transport. The APT finding in other images remains separate.

## Storage strategies and scope

The community MinIO executable remains `RELEASE.2025-10-15T17-29-55Z` at source commit `9e49d5e7a648f00e26f2246f4dc28e6b07f8c84a`. Both advisories apply to this release. The affected discriminator is the `X-Amz-Content-Sha256` header with value `STREAMING-UNSIGNED-PAYLOAD-TRAILER` on PUT. An actor with a usable access key and a target bucket can target the vulnerable Snowball and query-credential request paths without the corresponding signature. The upstream AIStor fix is `RELEASE.2026-04-11T03-20-12Z` or later. [Pinned source authentication classifier](https://github.com/minio/minio/blob/9e49d5e7a648f00e26f2246f4dc28e6b07f8c84a/cmd/auth-handler.go) · [Snowball advisory](https://github.com/minio/minio/security/advisories/GHSA-9c4q-hq6p-c237) · [Query-credential advisory](https://github.com/minio/minio/security/advisories/GHSA-hv4r-mvr4-25vw)

A supported S3-compatible replacement requires selection, approval and compatibility evidence, including private access, multipart, Range, integrity and existing metadata. No replacement was selected. AIStor requires an active license and no PrüfAI entitlement was verified. No community fork or commercial service was introduced. This change applies the vendor's ingress workaround to the repository-defined development, demo and CI topology. [AIStor license requirements](https://docs.min.io/aistor/operations/licenses/)

| Path | Checked-in boundary |
| --- | --- |
| Python and browser CI | Fresh guarded container, synthetic CI credentials and private bucket. Only guarded S3 port 9000 is published on host loopback. The CI logs record both binary hashes. |
| Development Compose | Guarded S3 and Console at host loopback ports 9000 and 9001. Bridge peers reach the same guarded listeners. Credentials stay server-side. |
| Berlin demo Compose | Guarded S3 published at host loopback port 59000. The bridge still uses the guarded listeners. Existing UAT attempts and volumes were outside the proof. |
| Local audio helper | Guarded S3 and Console publish on loopback ports 19000 and 19001. Startup rejects a pre-existing unguarded container and leaves recreation for a separately authorized operation. |
| In-container S3 and Console | MinIO binds to private loopback ports 19000 and 19001 inside the service container. The runtime can also open the IPv6 loopback address. The embedded Console uses the guarded S3 endpoint. The front door filters both listeners before forwarding. No peer has access to the container's loopback namespace. |
| Source and audio clients | The API signs private S3 operations. Source ingestion and candidate original upload, playback and transcription transport use the existing storage abstraction and application authorization. The repository does not hand candidates general S3 write credentials. Test credentials administer disposable buckets. Production IAM and credential scopes are unverified. |

The guard rejects the marker in all parsed header values, including duplicates, and retains the signed request Host, path and query. A disposable bridge peer must receive the guard's explicit denial on both public listeners and a connection refusal on both private backend ports. The test checks the backend sockets' loopback bind, rejects synthetic requests for both advisory routes, verifies unchanged original bytes and object inventory, denies anonymous read and write, and exercises signed Put/Get/Head, bounded Range, presigned read, multipart completion and deletion. It also runs the existing S3 audio integration.

**Classification for the verified repository topology only:** `VULNERABILITY_PRESENT_BUT_CONTAINED`. The MinIO executable remains affected, and the scanner findings remain visible. The proof excludes an operator with Docker or in-container execution privileges, existing running containers, shared network namespaces, externally configured object-store endpoints and any production topology. Do not apply this claim to a container that bypasses its entrypoint or to an existing environment that has not been separately verified.

Other O1A findings remain open, including MinIO application and dependency advisories, CI service and builder OS packages, the end-of-life demo Redis base, the development `minimatch` advisory and incomplete browser or hosted runner provenance. No production artifact, risk acceptance, existing data volume, deployment or licensing decision is covered by this work.

## Targeted Noble glibc correction — CVE-2026-136270

The PR #95 merge `dee325ee90bcd54a05560bfc2e0de8e25e92e7ef` container artifact
`16278603985` recorded `libc6` and `libc-bin` at `2.39-0ubuntu8.9` in the
Ubuntu 24.04 decoder. Both rows describe one glibc advisory. Canonical identifies
`2.39-0ubuntu8.13` as Noble's fixed source-package version:
[Ubuntu CVE record](https://ubuntu.com/security/CVE-2026-136270) and
[USN-9730-1](https://ubuntu.com/security/notices/USN-9730-1).
The upstream issue requires attacker influence over `OUTPUT_CHARSET` and the
ability to execute a setuid/AT_SECURE program. An advisory status of `fixed`
means a vendor fix exists; it is not proof that the scanned image contains it.

The decoder recipe now extends its existing named package upgrade with `libc6`
and `libc-bin`, asserting each installed Debian version is at least
`2.39-0ubuntu8.13`. It retains the Ubuntu and CA-builder digest pins, the exact
FFmpeg pin, the APT minimum, signed HTTPS repositories, `Acquire::Retries=0`,
and the unprivileged image entrypoint. This is a separate glibc backport, not a
replacement for the historical APT correction.

The existing `decoder-apt-versions.tsv` remains a two-column package/version
receipt; it now contains all four APT/glibc package rows. The read-only
`scripts/check-decoder-evidence.py` gate uses Debian's `dpkg --compare-versions`,
requires complete matching package inventory and image identities, and rejects
either targeted CVE in the decoder report. Missing, malformed, duplicate or
conflicting evidence fails closed with a fixed diagnostic. Other findings stay
visible and informational. No scanner suppression, scanner-version change,
new artifact schema, D-01/E06A change or application-runtime change is included.

Focused regressions cover the original old-version/fix-available observation,
each package floor (including Debian prerelease ordering), retained target CVEs,
missing/stale identity and package evidence, safe malformed-input diagnostics,
read-only inputs and unrelated informational findings. Local execution needs
Debian's comparator; on a non-Debian development host, use only a separately
owned disposable Debian image as the test comparator, never replace version
ordering with lexical comparison. Required hosted execution uses Ubuntu's dpkg.
Fresh built-image package/scan receipts and the existing actual-codec,
PostgreSQL/guarded-MinIO/Redis and full exact-head CI remain acceptance evidence.

The application Docker caller still supplies non-root UID/GID, capability drop,
`no-new-privileges`, no network, read-only filesystem and bounded resources; it
forwards no request-controlled environment or arbitrary program selection.
Source/command evidence does not establish a deployed target's actual controls.
Native-host package versions, setuid modes and production reachability remain
NOT VERIFIED. Do not turn these restrictions into blanket risk acceptance.

Formal findings, P1 acceptance, H10, historical review exceptions, O03 operational
verification and O02 production verification remain OPEN. E03A remains BLOCKED;
production readiness NO and pilot launch NOT AUTHORIZED. Historical decoder APT
acquisition and E05 startup causes remain UNRESOLVED. A successful package fix or
later CI run does not explain those earlier failures or supply human approval.
