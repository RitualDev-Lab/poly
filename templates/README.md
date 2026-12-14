# Poly Monorepo Templates

Ready-to-clone full-stack templates pre-wired with `poly.toml`, composite `poly.lock`, and GitHub Actions CI via [`RitualDev-Lab/setup-poly`](https://github.com/RitualDev-Lab/setup-poly).

| Template                               | Stack                                 | Highlighted Workflow                                               |
| :------------------------------------- | :------------------------------------ | :----------------------------------------------------------------- |
| [`nextjs-fastapi`](./nextjs-fastapi)   | Next.js (Node.js) + FastAPI (Python)  | `npx @ritualdev-lab/poly check --frozen --output poly-report.json` |
| [`typescript-rust`](./typescript-rust) | TypeScript (Node.js) + Rust (`cargo`) | Zero-drift `poly.lock` + OSV CVE + 24h quarantine gate             |

## Quick Start

```bash
# Clone the poly repository and copy a template
git clone https://github.com/RitualDev-Lab/poly.git /tmp/poly-repo
cp -r /tmp/poly-repo/templates/nextjs-fastapi my-app
cd my-app

# Run the zero-config verification gate (OSV audit + lockfile parity + 24h quarantine)
npx @ritualdev-lab/poly check --frozen --output poly-report.json
```
