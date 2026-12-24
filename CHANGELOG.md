# Changelog

All notable changes to **Poly** (`@ritualdev-lab/poly` / `poly-build`) are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.8.1] - 2026-12-24

### Added

- **AI Agent Install Interception (`poly protect [--shims] [--check-hook]`)**: Installs Claude Code (`.claude/settings.json` `PreToolUse`) and Cursor (`.cursor/hooks.json` `beforeShellExecution`) hooks plus optional shell shims (`--shims`) that intercept raw agent `npm install` / `pip install` / `cargo add` / `go get` invocations and block packages under the 24h quarantine cooldown or containing dangerous lifecycle scripts (exit code `2`).
- **Transitive CVE Remediation (`poly fix`)**: Upgraded `SecurityAutoHealer` to inject `overrides` (plus `resolutions` for Yarn and `pnpm.overrides` for pnpm) into `package.json` when no direct dependency bump exists for transitive npm CVEs.
- **Verified Auto-Upgrade Rollback (`poly upgrade --verify`)**: Snapshots manifests and `poly.lock`, executes `poly test` after bumping dependencies, and automatically rolls back all modified manifests and `poly.lock` if tests fail.

## [0.8.0] - 2026-12-19

### Added

- **Library-Grade Subpath `"exports"` & `"sideEffects": false` (`package.json`, `src/sdk.ts`, `docs/api.md`)**: Published clean ESM + TypeScript subpath entrypoints (`@ritualdev-lab/poly/sdk`, `/detect`, `/workspace`, `/purl`, `/osv`, `/sbom`, `/licenses`, `/policy`, `/compliance`, `/outdated`, `/engines`) and high-level `scanWorkspace`, `auditWorkspace`, and `generateSbom` helpers.
- **SPDX License Resolution (`src/compliance/licenses.ts`, `src/compliance/sbom.ts`, `src/compliance/policy.ts`)**: Added offline license resolution from `package-lock.json` v2/v3, `composer.lock`, `node_modules` (including `licenses[]`), and `$CARGO_HOME`, plus async `scanAsync` / `generateAsync` SPDX enrichment via public registries and Deps.dev when online (skipped in `--offline` / `POLY_AIR_GAPPED=1`).
- **Lockfile-Only Detection & New Descriptors (`src/detector/tree-walker.ts`, `src/workspace/extractors/`)**: Added fallback detection & parsing for lockfile-only `yarn.lock` (`npm`) and `uv.lock` (`pypi`) directories, nested workflow manifest matching, and full descriptors/extractors for `github-actions`, `buf`, and `clib`.

### Fixed

- **Pipe-Clean JSON & SBOM `stdout` (`src/cli/security-cloud-cmds.ts`, `src/ui/reporter.ts`)**: Routed human status banners to `stderr` for `poly sbom` and `poly attest` when writing to `stdout`, suppressed banners on `license --json` / `policy --json` / `fix --json` / `docker --json`, and unified `--json` flag handling on `license`.

## [0.7.4] - 2026-12-18

### Fixed

- **Recursive Zero-Config 60-Ecosystem Discovery (`src/workspace/config.ts`, `src/cli/workspace-cmds.ts`, `src/engines/descriptors/languages.ts`)**: Replaced the hardcoded 2-level container directory limit with recursive bounded discovery across nested language/infra trees (`dotnet/`, `jvm/`, `functional/`, `mobile/`, `native/`, `science/`, `scripting/`, `infra/`, `web/`), added `jsr.json` manifest matching, and wired `poly detect` to report workspace members at monorepo roots.
- **Cargo Inline-Table & Poetry Dependency Parsing (`src/workspace/extractors/core-backends.ts`)**: Extracted clean `cargo:<name>@<version>` specs from `{ version = "...", features = [...] }` tables and added `[tool.poetry.dependencies]` support.
- **Zero-Config License, SBOM & Policy Without `poly.lock` (`src/compliance/licenses.ts`, `src/compliance/policy.ts`)**: Generated an in-memory composite snapshot when `poly.lock` is absent so `poly license`, `poly sbom`, and `poly policy` report real packages and CycloneDX/SPDX components immediately, plus hoisted root `node_modules` lookup and proper version parsing for `>=`/`==`/`=` specifiers.
- **OSV Auto-Fix Semver Preference (`src/compliance/osv.ts`)**: Ignored 40-char git commit SHAs in OSV `GIT` ranges whenever real ecosystem/semver fix versions are available.

## [0.7.3] - 2026-12-14

### Added

- **Zero-Config Cross-Stack Verification (`poly check`)**: Single-command OSV audit, `poly.lock` / `--frozen` parity, and 24h quarantine check across Node, Python, Rust, and Go with Markdown, SARIF, and JSON output.
- **Workspace Migration Engine (`poly migrate`)**: Inspects existing `npm`/`pnpm`/`yarn`/`uv`/`poetry`/`pip`/`cargo`/`go` workspaces and emits `poly.toml`, `poly.lock`, and a migration report.
- **Zed MCP Installer, Shell Completions & Native Gleam Support**: Added JSONC-preserving Zed MCP configuration, dynamic `--filter` shell completions, and native Gleam workspace support.

## [0.7.2] - 2026-12-08

### Added

- **Multi-Ecosystem Pre-Install Security Gate & Sandbox Scanning**: Expanded `evaluateSandboxGate` beyond npm to inspect PyPI `sdist` (`setup.py` / source-only releases), Cargo `lib_links` / `build.rs` C-FFI hooks, and RubyGems native `extconf` extensions, wired alongside `SupplyChainFirewall` across both `poly add` and `poly update`.
- **Incremental Polyglot Task-Output Caching (`poly run`)**: Keyed task outputs and captured logs in `src/cache/` by member source hashes, `poly.lock`, and transitive upstream dependency graphs (`--no-cache`, local disk, and `poly-cloud-api` replay).
- **`poly doctor --fix`, `poly setup-mcp` & `poly init --mcp`**: Interactive and automated platform remediation for missing toolchains (`uv`, `pnpm`, `rustup`, `go`, `poly.lock` drift reconciliation) plus 1-command MCP wiring for Claude Code, Claude Desktop, Cursor, Windsurf, Cline, GitHub Copilot, OpenAI Codex, and Antigravity.
- **Release & Supply-Chain Integrity**: Added Cosign keyless checksum signatures (`checksums.txt.sigstore.json`) and SLSA Build Provenance v2 attestations to `release-binaries.yml`, included `LICENSE` in npm `files`, aligned `server.json` with `runtimeHint: "npx"` and `packageArguments: ["mcp"]`, and synced all manifests (`package.json`, `server.json`, `pyproject.toml`) to `0.7.2`.

## [0.7.1] - 2026-12-07

### Changed

- **Modularization & Security Hardening**: Split CLI, outdated fetchers, workspace extractors, and registry HTTP helpers; hardened keychain/OIDC auth, firewall SPDX allowlist/quarantine enforcement, and MCP workspace boundary containment; added CodeQL, OpenSSF Scorecard, OSV/Gitleaks CI workflows, Dependabot, and SHA-pinned Actions.

## [0.7.0] - 2026-12-07

### Added

- **60 Built-in Ecosystems across Phases 6–10** (all lazy-loaded with zero external runtime dependencies):
  - **Phase 6 (Editor Marketplaces, MCP & Data/Android Feeds)**: `vscode`, `openvsx`, `mcp`, `bioconductor`, `stackage` (`stack.yaml`), `expo` (SDK <-> React Native compatibility checker + `app.json`/`app.config.*`), plus Google Android Maven (`dl.google.com/dl/android/maven2`) and JitPack (`jitpack.io`) inside Maven/Gradle mutators and outdated checks.
  - **Phase 7 (Remaining Languages & Compilers)**: `nimble`, `opam`, `dub` (`dub.json` & `dub.sdl`), `shards`, `haxelib`, `fpm`, `zig` (`build.zig.zon` ZON AST mutator + `.fingerprint` tracking), `clojars` (`deps.edn` & `project.clj`), `elm` (`elm.json` exact version map), and `pursuit` (`spago.yaml`).
  - **Phase 8 (Containers, Cloud/IaC & Game Dev)**: `docker` / `oci` (OCI v2 manifest digest HEAD check + `Dockerfile`/`compose.yaml`), `terraform` / `opentofu` (HCL mutator + `.terraform.lock.hcl` parser), `helm` (`Chart.yaml` + Artifact Hub API), `ansible` (`requirements.yml`), `openupm` (`Packages/manifest.json` scopedRegistries), and `godot` (`project.godot` + `plugin.cfg`).
  - **Phase 9 (Reproducible & Declarative Builds)**: `bcr` (`MODULE.bazel` Starlark mutator + `bcr.bazel.build`), `nix` (`flake.nix` + `flake.lock` JSON graph parser), and `guix` (`manifest.scm` + `channels.scm`).
  - **Phase 10 (OS & System Package Managers)**: `homebrew` (`Brewfile`), `macports` (`Portfile`), `scoop` (`scoopfile.json`), `winget` (`packages.winget`), `chocolatey` (`packages.config`), `apt` (`Aptfile` + OSV `Debian`), `dnf` (`rpms.in.yaml` + OSV `Red Hat`), `pacman` (`PKGBUILD` / AUR RPC v5 + OSV `Arch Linux`), and `apk` (`APKBUILD` + OSV `Alpine`).
- Updated MCP tool schemas (`poly-mcp` v0.7.0), CLI help text, `llms.txt`, `llms-full.txt`, `CLAUDE.md`, `.cursorrules`, and `.cursor/rules/poly.mdc`.

## [0.6.3] - 2026-12-06

### Added

- Phase 5 long-tail scripting engines (`hackage`, `cran`, `cpan`, `luarocks`), custom `[engines.custom.*]` plugin loader, lazy adapter loading, `doctor --json` toolchain tests, and `poly-mcp` JSON-RPC examples.
- `badges/built-with-poly.svg` badge and feature comparison matrix in `README.md`.

## [0.6.2] - 2026-11-24

### Added

- Polyglot dependency orchestration (`npm`/`pnpm`/`bun`, PyPI/`uv`, Cargo, Go Modules), deterministic `poly.lock`, OSV vulnerability auditing + SARIF export, `--agent` compact JSON mode, and Winget / Homebrew / Scoop / PyPI distribution.
