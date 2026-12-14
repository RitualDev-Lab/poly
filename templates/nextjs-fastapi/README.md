# Next.js + FastAPI Polyglot Template

Minimal Next.js + FastAPI monorepo managed with a single `poly.toml`, composite `poly.lock`, and GitHub Actions CI gate (`RitualDev-Lab/setup-poly@v1`).

## Run the "Aha" Workflow in 10 Seconds

```bash
npx @ritualdev-lab/poly check --frozen --output poly-report.json
```

Outputs a shareable `poly-report.json` summarizing OSV vulnerabilities, `poly.lock` / native lockfile parity, and 24h release quarantine checks across both `apps/web` (`npm`) and `services/api` (`pypi`).
