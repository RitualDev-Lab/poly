# `@ritualdev-lab/poly` Programmatic SDK & Subpath API

`@ritualdev-lab/poly` is a **zero-runtime-dependency** ESM library (Node.js `>=20`) that gives CLIs, build plugins, MCP servers, and security tools deterministic polyglot manifest detection, dependency parsing, OSV vulnerability scanning, license auditing, and CycloneDX/SPDX SBOM generation across 60+ ecosystems.

## Installation

```bash
npm install @ritualdev-lab/poly
```

## Subpath Imports

| Import Path                     | Purpose                                                                             |
| :------------------------------ | :---------------------------------------------------------------------------------- |
| `@ritualdev-lab/poly/sdk`       | High-level `scanWorkspace`, `auditWorkspace`, `generateSbom`                        |
| `@ritualdev-lab/poly/detect`    | `detectContexts`, `resolvePrimaryContext`, `matchesManifestGlob`                    |
| `@ritualdev-lab/poly/workspace` | `resolveWorkspaceMembers`, `extractDirectDependencies`, `generateCompositeLockfile` |
| `@ritualdev-lab/poly/purl`      | `parsePurl`, `formatPurl`                                                           |
| `@ritualdev-lab/poly/osv`       | `OsvClient` batch vulnerability queries + semver `fixedVersion` resolution          |
| `@ritualdev-lab/poly/sbom`      | `SbomGenerator` (CycloneDX 1.5 & SPDX 2.3)                                          |
| `@ritualdev-lab/poly/licenses`  | `LicenseAuditor` (local `node_modules`/lockfiles + online SPDX registry lookup)     |
| `@ritualdev-lab/poly/policy`    | `PolicyEvaluator` (CVE, license, and lockfile drift gates)                          |
| `@ritualdev-lab/poly/outdated`  | Multi-registry outdated version checks                                              |
| `@ritualdev-lab/poly/engines`   | `engineRegistry` metadata & lazy engine adapters                                    |

## Quick Start

### 1. Discover ecosystems & dependencies (`scanWorkspace`)

```ts
import { scanWorkspace } from "@ritualdev-lab/poly/sdk";

const scan = await scanWorkspace(process.cwd());
console.log(scan.ecosystems); // e.g. ["cargo", "go", "npm", "pypi"]
console.log(scan.totalDependencies);
for (const member of scan.members) {
  for (const dep of member.dependencies) {
    console.log(`${member.path}: ${dep.purl}`);
  }
}
```

### 2. Audit CVEs + licenses (`auditWorkspace`)

```ts
import { auditWorkspace } from "@ritualdev-lab/poly/sdk";

const report = await auditWorkspace(process.cwd(), {
  failOn: "HIGH",
  includeLicenses: true,
  denyLicenses: ["AGPL-3.0", "GPL-3.0"],
});

if (report.hasFailure || !report.licenses?.isCompliant) {
  console.error(
    "Findings:",
    report.totalFindings,
    "Denied licenses:",
    report.licenses?.deniedCount,
  );
  process.exitCode = 1;
}
```

### 3. Generate a CycloneDX / SPDX SBOM (`generateSbom`)

```ts
import { generateSbom } from "@ritualdev-lab/poly/sdk";

const { document, raw } = await generateSbom(process.cwd(), {
  format: "cyclonedx",
  offline: false,
});
```

### 4. Query OSV directly (`@ritualdev-lab/poly/osv`)

```ts
import { OsvClient } from "@ritualdev-lab/poly/osv";

const osv = new OsvClient();
const findings = await osv.queryPackages([
  { name: "axios", ecosystem: "npm", version: "1.7.0", memberPath: "." },
  { name: "requests", ecosystem: "pypi", version: "2.32.3", memberPath: "api" },
]);
```

## Pipe-Clean CLI JSON & SBOM Output

Machine-readable commands (`sbom`, `detect --json`, `list --json`, `audit --json`, `license --json`, `policy --json`, `outdated --json`) write **only valid JSON** to `stdout` and send status banners to `stderr`:

```bash
npx -y @ritualdev-lab/poly sbom --format cyclonedx | jq '.components | length'
npx -y @ritualdev-lab/poly license --json | jq '.isCompliant'
```
