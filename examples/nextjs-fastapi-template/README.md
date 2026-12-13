# Next.js + FastAPI with Poly

A ready-to-clone starter: a TypeScript/Next.js web app (`apps/web`) and a FastAPI service (`services/api`) managed as one Poly workspace. Native manifests stay in charge (`package.json` + `uv.lock`, `pyproject.toml`); Poly adds one composite `poly.lock`, one `verify` task, and one audit/frozen-install gate.

## Try it from a fresh checkout

Requirements: Node.js 20+, Python 3.11+ (with `uv` or `pip`), and network access on the first sync (the audit also contacts OSV).

```bash
# 1. Install every member with its native manager and write poly.lock
npx -y @ritualdev-lab/poly sync

# 2. Verify the composite lock, then audit all dependencies (JSON report artifact)
npx -y @ritualdev-lab/poly lock --verify
npx -y @ritualdev-lab/poly audit --json --output poly-audit.json

# 3. Quarantine/firewall check on a package before adding it (metadata only)
npx -y @ritualdev-lab/poly firewall check npm:zod --agent

# 4. Frozen install + the shared verify task (web test + API /health check)
npx -y @ritualdev-lab/poly install --frozen
npx -y @ritualdev-lab/poly lock --verify
npx -y @ritualdev-lab/poly run verify
```

Commit `poly.lock`, `package-lock.json`, and `uv.lock` together. In CI, run `poly install --frozen`, `poly lock --verify`, and `poly audit --fail-on high` (see the copy-paste [`setup-poly`](../../README.md#github-actions-security-gate) snippet in the Poly README). The audit JSON is a point-in-time observation — retain it with the commit SHA/timestamp of the run; the committed lockfiles are the reproducible inputs.

To inspect without installing anything:

```bash
npx -y @ritualdev-lab/poly doctor
npx -y @ritualdev-lab/poly list --json
```

For the three-member variant (adds a Rust crate), see [`../polyglot-playground`](../polyglot-playground).
