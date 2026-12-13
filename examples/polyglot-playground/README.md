# Polyglot Playground: Next.js + FastAPI + Rust

A small mixed-language workspace for **Node.js/TypeScript, Python, and Rust**. It keeps dependency-manager commands in each member so you can focus on the cross-stack workflow.

## Fresh checkout: lock, audit, quarantine, frozen verification

Requirements: Node.js 20+ and the native tools for any install/build you run (`npm`, Python, and Rust/Cargo for all three members). The checks below do not install workspace dependencies. The firewall query contacts the package registry; the audit contacts OSV.

```bash
# From this directory; no global Poly install needed.
npx -y @ritualdev-lab/poly sync
npx -y @ritualdev-lab/poly lock --verify
npx -y @ritualdev-lab/poly audit --json --output poly-audit.json
npx -y @ritualdev-lab/poly firewall check npm:zod --agent
npx -y @ritualdev-lab/poly install --frozen
npx -y @ritualdev-lab/poly lock --verify
```

`sync` discovers the Node, Python, and Rust members and invokes their native managers. Commit the resulting `poly.lock` and native lockfiles (`package-lock.json`, `uv.lock`, and `Cargo.lock`) before relying on frozen installs in CI. The audit command writes a machine-readable JSON report; `poly audit --format sarif --output poly-audit.sarif` can be used to emit SARIF for code-scanning ingestion. The composite lock records manifest/native-lock hashes for drift detection. `firewall check` is a metadata-only package-age/license check; it does not add or install the package. The workspace `verify` task runs real Node assertions, checks the FastAPI health route, and runs a Rust unit test; the separate `web:build` task runs the actual Next.js production build when dependencies have been installed.

To save a repeatable verification artifact after regenerating current workspace locks, run the audit command above and retain `poly-audit.json` with the run's commit SHA and timestamp. The committed lockfiles are the reproducible dependency inputs; the audit JSON is a time-specific observation and should not be treated as a timeless result. No generated report is committed in this starter.

To inspect the workspace without installing dependencies:

```bash
npx -y @ritualdev-lab/poly doctor
npx -y @ritualdev-lab/poly list --json
```

## Run the sample tasks

```bash
npx -y @ritualdev-lab/poly run verify
npx -y @ritualdev-lab/poly run dev --filter web
```

The API and Rust examples intentionally remain minimal. Extend their member scripts to match your own service commands.

## Optional Go gateway

Poly discovers `services/gateway` as a fourth workspace member. To try it in
an environment with Go 1.22 or later, start it in a separate terminal:

```bash
cd services/gateway
go run .
```

Run `curl http://127.0.0.1:8081/health` to check the gateway. It returns
`{"status":"ok"}`. Set `PORT` to use a different loopback port. The default
playground tasks still run with the original three runtimes.
