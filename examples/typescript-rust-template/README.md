# TypeScript + Rust with Poly

A ready-to-clone starter: a TypeScript CLI package (`apps/cli`) and a Rust crate (`crates/core`) managed as one Poly workspace. Native manifests stay in charge (`package.json` + `package-lock.json`, `Cargo.toml` + `Cargo.lock`); Poly adds one composite `poly.lock`, one `verify` task, and one audit/frozen-install gate.

## Try it from a fresh checkout

Requirements: Node.js 20+, Rust/Cargo, and network access on the first sync (the audit also contacts OSV).

```bash
# 1. Install every member with its native manager and write poly.lock
npx -y @ritualdev-lab/poly sync

# 2. Verify the composite lock, then audit all dependencies (JSON report artifact)
npx -y @ritualdev-lab/poly lock --verify
npx -y @ritualdev-lab/poly audit --json --output poly-audit.json

# 3. Frozen install + the shared verify task (Node test + cargo test)
npx -y @ritualdev-lab/poly install --frozen
npx -y @ritualdev-lab/poly lock --verify
npx -y @ritualdev-lab/poly run verify
```

Commit `poly.lock`, `package-lock.json`, and `Cargo.lock` together. In CI, run `poly install --frozen`, `poly lock --verify`, and `poly audit --fail-on high` (see the copy-paste [`setup-poly`](../../README.md#github-actions-security-gate) snippet in the Poly README).

To inspect without installing anything:

```bash
npx -y @ritualdev-lab/poly doctor
npx -y @ritualdev-lab/poly list --json
```
