# Migrating an Existing Repository to Poly

Poly is an orchestration and verification layer **above** your native package managers — it does not replace `npm`/`pnpm`, `uv`/`poetry`, or `cargo`, and it never rewrites their lockfiles. Migration is additive: add a root `poly.toml`, generate `poly.lock`, and gate CI on it. Removing Poly later means deleting `poly.toml`/`poly.lock`; every native manifest and lockfile keeps working.

## 1. Inventory (no changes yet)

```bash
npx -y @ritualdev-lab/poly doctor        # which native runtimes are installed?
npx -y @ritualdev-lab/poly list --json   # discovered workspace members + direct deps
```

`doctor` reports missing toolchains (e.g. no `uv`, no `cargo`) before you depend on them.

## 2. Declare the workspace

Create a root `poly.toml` pointing at the directories that already contain native manifests. Keep one member per native root:

```toml
name = "my-repo"
version = "0.1.0"

[workspace]
members = ["apps/web", "services/api"]

[scripts]
# Optional: standardize only the commands you want every contributor to run.
verify = { parallel = ["web:test", "api:test"] }
test = { parallel = ["web:test", "api:test"] }
build = { parallel = ["web:build", "api:test"] }
```

For Python members that need a non-default test/dev command, add it next to the project metadata — Poly's PyPI script runner reads `[tool.poly.scripts]` (preferring the member's `.venv` interpreter when `uv sync` created one):

```toml
[tool.poly.scripts]
test = "python -m pytest"
dev = "uvicorn app:app --reload"
```

For Rust members, the equivalent is `[package.metadata.poly]` in `Cargo.toml` (`test = "cargo test"`, `check = "cargo check"`). See [`../examples/polyglot-playground`](../examples/polyglot-playground) for a complete Node + Python + Rust workspace, or start from [`../examples/nextjs-fastapi-template`](../examples/nextjs-fastapi-template) / [`../examples/typescript-rust-template`](../examples/typescript-rust-template).

## 3. Generate the composite lock and check the supply chain

```bash
npx -y @ritualdev-lab/poly sync                                  # native install per member + writes poly.lock
npx -y @ritualdev-lab/poly lock --verify                         # poly.lock matches manifests/native locks?
npx -y @ritualdev-lab/poly audit --json --output poly-audit.json # OSV audit report artifact
npx -y @ritualdev-lab/poly firewall check npm:zod --agent       # quarantine/license check BEFORE adding a package
```

Commit `poly.lock` **together with** each native lockfile (`package-lock.json`/`pnpm-lock.yaml`, `uv.lock`/`poetry.lock`, `Cargo.lock`). The audit JSON is a point-in-time observation — share it with the commit SHA and date of the run; the lockfiles are the reproducible inputs a teammate or CI can re-verify with `poly lock --verify`.

## 4. Run tasks through Poly (incrementally)

```bash
npx -y @ritualdev-lab/poly run verify     # the [scripts] task from step 2
npx -y @ritualdev-lab/poly run test --filter api
npx -y @ritualdev-lab/poly dev            # parallel dev matrix
```

Migrate one workflow at a time; existing `npm test` / `uv run pytest` / `cargo test` invocations keep working unchanged.

## 5. Gate CI on the frozen lock

Copy-paste (see also [`setup-poly`](https://github.com/RitualDev-Lab/setup-poly)):

```yaml
steps:
  - uses: actions/checkout@v4
  - uses: RitualDev-Lab/setup-poly@v1
    with:
      version: "latest"
      cache: "true"
      cache-dependency-path: "poly.lock"

  - run: poly install --frozen
  - run: poly lock --verify
  - run: poly audit --fail-on high --format sarif --output poly-security.sarif
```

`poly install --frozen` fails on lockfile drift instead of silently re-resolving, and `poly lock --verify` re-checks the composite lock hashes — together they make the committed `poly.lock` + native lockfiles the reproducible dependency inputs for every CI run.

## Rollback

Delete `poly.toml` and `poly.lock`. No native manifest, lockfile, or workflow step was modified by the steps above, so the repository returns to its pre-migration state exactly.
