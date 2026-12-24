import fs from "node:fs";
import path from "node:path";
import { resolveWorkspaceMembers } from "../workspace/config.js";
import { writeCompositeLockfile } from "../workspace/lockfile.js";
import { CrossStackAuditor } from "./auditor.js";
import type { AuditFinding, VulnerabilitySeverity } from "./types.js";

export interface RemediatedPackage {
  packageName: string;
  ecosystem: string;
  manifestPath: string;
  previousVersion: string;
  fixedVersion: string;
  cveIds: string[];
  resolutionMethod?: "direct" | "override" | "resolution";
}

export interface SecurityFixReport {
  scannedPackages: number;
  totalVulnerabilities: number;
  fixedCount: number;
  unfixableCount: number;
  remediated: RemediatedPackage[];
  remainingVulnerabilities: AuditFinding[];
  durationMs: number;
}

export class SecurityAutoHealer {
  private auditor: CrossStackAuditor;

  constructor(auditor?: CrossStackAuditor) {
    this.auditor = auditor ?? new CrossStackAuditor();
  }

  /**
   * Scans and automatically fixes vulnerable dependencies across all ecosystems.
   */
  async fix(
    workspaceDir: string,
    options?: { dryRun?: boolean; minSeverity?: VulnerabilitySeverity },
  ): Promise<SecurityFixReport> {
    const start = performance.now();
    const auditReport = await this.auditor.audit(workspaceDir, {
      failOn: options?.minSeverity,
    });

    const fixableMap = new Map<string, { finding: AuditFinding; cveIds: string[] }>();
    const unfixable: AuditFinding[] = [];

    for (const f of auditReport.findings) {
      if (f.fixedVersion) {
        const key = `${f.ecosystem}:${f.packageName}`;
        const existing = fixableMap.get(key);
        if (existing) {
          existing.cveIds.push(f.id);
          // Compare versions semantically (numeric semver tuples rather than lexicographic strings)
          const existingFixed = existing.finding.fixedVersion ?? "";
          if (this.compareVersions(f.fixedVersion, existingFixed) > 0) {
            existing.finding = f;
          }
        } else {
          fixableMap.set(key, { finding: f, cveIds: [f.id] });
        }
      } else {
        unfixable.push(f);
      }
    }

    const remediated: RemediatedPackage[] = [];

    // Locate manifests across workspace members and root
    const members = resolveWorkspaceMembers(workspaceDir);
    const manifestLocations: Array<{ ecosystem: string; manifestFile: string }> = [];

    // Add root manifests
    for (const file of [
      "package.json",
      "pyproject.toml",
      "Cargo.toml",
      "requirements.txt",
      "go.mod",
    ]) {
      const full = path.join(workspaceDir, file);
      if (fs.existsSync(full)) {
        manifestLocations.push({ ecosystem: this.ecosystemForFile(file), manifestFile: full });
      }
    }

    // Add member manifests
    for (const m of members) {
      manifestLocations.push({
        ecosystem: m.context.ecosystem,
        manifestFile: path.join(m.absoluteDir, m.context.manifestFile),
      });
    }

    // Patch manifests
    for (const [, { finding, cveIds }] of fixableMap.entries()) {
      const fixedVer = finding.fixedVersion;
      if (!fixedVer) continue;
      let wasPatched = false;

      for (const loc of manifestLocations) {
        if (!fs.existsSync(loc.manifestFile)) continue;

        if (loc.ecosystem === "npm" && path.basename(loc.manifestFile) === "package.json") {
          const didPatch = this.patchPackageJson(
            loc.manifestFile,
            finding.packageName,
            `^${fixedVer}`,
            options?.dryRun,
          );
          if (didPatch) {
            wasPatched = true;
            remediated.push({
              packageName: finding.packageName,
              ecosystem: finding.ecosystem,
              manifestPath: loc.manifestFile,
              previousVersion: finding.installedVersion,
              fixedVersion: fixedVer,
              cveIds,
              resolutionMethod: "direct",
            });
            break;
          }
        } else if (
          loc.ecosystem === "pypi" &&
          path.basename(loc.manifestFile) === "pyproject.toml"
        ) {
          const didPatch = this.patchPyprojectToml(
            loc.manifestFile,
            finding.packageName,
            `>=${fixedVer}`,
            options?.dryRun,
          );
          if (didPatch) {
            wasPatched = true;
            remediated.push({
              packageName: finding.packageName,
              ecosystem: finding.ecosystem,
              manifestPath: loc.manifestFile,
              previousVersion: finding.installedVersion,
              fixedVersion: fixedVer,
              cveIds,
              resolutionMethod: "direct",
            });
            break;
          }
        } else if (loc.ecosystem === "cargo" && path.basename(loc.manifestFile) === "Cargo.toml") {
          const didPatch = this.patchCargoToml(
            loc.manifestFile,
            finding.packageName,
            fixedVer,
            options?.dryRun,
          );
          if (didPatch) {
            wasPatched = true;
            remediated.push({
              packageName: finding.packageName,
              ecosystem: finding.ecosystem,
              manifestPath: loc.manifestFile,
              previousVersion: finding.installedVersion,
              fixedVersion: fixedVer,
              cveIds,
              resolutionMethod: "direct",
            });
            break;
          }
        }
      }

      if (!wasPatched && finding.ecosystem === "npm") {
        const candidatePkgJsons = manifestLocations.filter(
          (l) => l.ecosystem === "npm" && path.basename(l.manifestFile) === "package.json",
        );
        const preferred =
          (finding.memberPath
            ? candidatePkgJsons.find(
                (l) =>
                  path.relative(workspaceDir, path.dirname(l.manifestFile)).replace(/\\/g, "/") ===
                  finding.memberPath.replace(/\\/g, "/"),
              )
            : undefined) ?? candidatePkgJsons[0];

        if (preferred && fs.existsSync(preferred.manifestFile)) {
          const overrideMethod = this.patchPackageJsonOverride(
            preferred.manifestFile,
            finding.packageName,
            `>=${fixedVer}`,
            options?.dryRun,
          );
          if (overrideMethod) {
            wasPatched = true;
            remediated.push({
              packageName: finding.packageName,
              ecosystem: finding.ecosystem,
              manifestPath: preferred.manifestFile,
              previousVersion: finding.installedVersion,
              fixedVersion: fixedVer,
              cveIds,
              resolutionMethod: overrideMethod,
            });
          }
        }
      }

      if (!wasPatched) {
        unfixable.push(finding);
      }
    }

    // Regenerate composite lockfile if files were updated and not dry run
    if (!options?.dryRun && remediated.length > 0) {
      writeCompositeLockfile(workspaceDir);
    }

    const durationMs = Math.round(performance.now() - start);

    return {
      scannedPackages: auditReport.scannedPackages,
      totalVulnerabilities: auditReport.findings.length,
      fixedCount: remediated.length,
      unfixableCount: unfixable.length,
      remediated,
      remainingVulnerabilities: unfixable,
      durationMs,
    };
  }

  private patchPackageJson(
    filePath: string,
    packageName: string,
    newRange: string,
    dryRun?: boolean,
  ): boolean {
    try {
      const content = fs.readFileSync(filePath, "utf-8");
      const pkg = JSON.parse(content);
      let modified = false;

      if (pkg.dependencies?.[packageName]) {
        pkg.dependencies[packageName] = newRange;
        modified = true;
      }
      if (pkg.devDependencies?.[packageName]) {
        pkg.devDependencies[packageName] = newRange;
        modified = true;
      }

      if (modified && !dryRun) {
        fs.writeFileSync(filePath, `${JSON.stringify(pkg, null, 2)}\n`, "utf-8");
      }
      return modified;
    } catch {
      return false;
    }
  }

  private patchPackageJsonOverride(
    filePath: string,
    packageName: string,
    minRange: string,
    dryRun?: boolean,
  ): "override" | "resolution" | null {
    try {
      const content = fs.readFileSync(filePath, "utf-8");
      const pkg = JSON.parse(content) as {
        overrides?: Record<string, string>;
        resolutions?: Record<string, string>;
        pnpm?: { overrides?: Record<string, string> };
      };
      const dir = path.dirname(filePath);
      const hasYarnLock = fs.existsSync(path.join(dir, "yarn.lock"));
      const hasPnpmLock = fs.existsSync(path.join(dir, "pnpm-lock.yaml"));

      pkg.overrides = pkg.overrides && typeof pkg.overrides === "object" ? pkg.overrides : {};
      pkg.overrides[packageName] = minRange;

      let method: "override" | "resolution" = "override";
      if (hasYarnLock || (pkg.resolutions && typeof pkg.resolutions === "object")) {
        pkg.resolutions =
          pkg.resolutions && typeof pkg.resolutions === "object" ? pkg.resolutions : {};
        pkg.resolutions[packageName] = minRange;
        method = "resolution";
      }

      if (hasPnpmLock || (pkg.pnpm && typeof pkg.pnpm === "object")) {
        pkg.pnpm = pkg.pnpm && typeof pkg.pnpm === "object" ? pkg.pnpm : {};
        pkg.pnpm.overrides =
          pkg.pnpm.overrides && typeof pkg.pnpm.overrides === "object" ? pkg.pnpm.overrides : {};
        pkg.pnpm.overrides[packageName] = minRange;
      }

      if (!dryRun) {
        fs.writeFileSync(filePath, `${JSON.stringify(pkg, null, 2)}\n`, "utf-8");
      }
      return method;
    } catch {
      return null;
    }
  }

  private escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  private compareVersions(a: string, b: string): number {
    const normalize = (v: string) =>
      v
        .replace(/^v/i, "")
        .split(/[+-]/)[0]
        .split(".")
        .map((part) => {
          const num = Number.parseInt(part, 10);
          return Number.isNaN(num) ? 0 : num;
        });

    const partsA = normalize(a);
    const partsB = normalize(b);
    const len = Math.max(partsA.length, partsB.length);
    for (let i = 0; i < len; i++) {
      const numA = partsA[i] ?? 0;
      const numB = partsB[i] ?? 0;
      if (numA !== numB) return numA > numB ? 1 : -1;
    }
    return a.localeCompare(b);
  }

  private patchPyprojectToml(
    filePath: string,
    packageName: string,
    newSpec: string,
    dryRun?: boolean,
  ): boolean {
    try {
      const content = fs.readFileSync(filePath, "utf-8");
      const escaped = this.escapeRegExp(packageName);
      const regex = new RegExp(
        `(["'])${escaped}(?:\\[[^\\]]+\\])?(?:\\s*(?:===|==|>=|<=|~=|!=|>|<)[^"']*)?\\1`,
        "g",
      );

      if (regex.test(content)) {
        const updated = content.replace(regex, `"${packageName}${newSpec}"`);
        if (!dryRun) {
          fs.writeFileSync(filePath, updated, "utf-8");
        }
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  private patchCargoToml(
    filePath: string,
    packageName: string,
    newVersion: string,
    dryRun?: boolean,
  ): boolean {
    try {
      const content = fs.readFileSync(filePath, "utf-8");
      const escaped = this.escapeRegExp(packageName);
      const simpleRegex = new RegExp(`(^\\s*${escaped}\\s*=\\s*)"[^"]+"`, "gm");
      const objRegex = new RegExp(`(^\\s*${escaped}\\s*=\\s*{[^}]*version\\s*=\\s*)"[^"]+"`, "gm");

      let updated = content;
      let matched = false;

      if (objRegex.test(content)) {
        updated = content.replace(objRegex, `$1"${newVersion}"`);
        matched = true;
      } else if (simpleRegex.test(content)) {
        updated = content.replace(simpleRegex, `$1"${newVersion}"`);
        matched = true;
      }

      if (matched && !dryRun) {
        fs.writeFileSync(filePath, updated, "utf-8");
      }
      return matched;
    } catch {
      return false;
    }
  }

  private ecosystemForFile(filename: string): string {
    if (filename === "package.json") return "npm";
    if (filename === "pyproject.toml" || filename === "requirements.txt") return "pypi";
    if (filename === "Cargo.toml") return "cargo";
    if (filename === "go.mod") return "go";
    return "unknown";
  }
}
