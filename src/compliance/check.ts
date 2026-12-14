import fs from "node:fs";
import path from "node:path";
import { parsePackageSpec } from "../purl/parser.js";
import { SupplyChainFirewall } from "../security/firewall.js";
import type { Ecosystem } from "../types.js";
import { POLY_VERSION } from "../version.js";
import { resolveWorkspaceMembers } from "../workspace/config.js";
import { extractDirectDependencies } from "../workspace/crypto.js";
import { verifyCompositeLockfile } from "../workspace/lockfile.js";
import { CrossStackAuditor } from "./auditor.js";
import type { AuditReport, VulnerabilitySeverity } from "./types.js";

export interface UnifiedCheckOptions {
  failOn?: VulnerabilitySeverity;
  frozen?: boolean;
  offline?: boolean;
  allowUntested?: boolean;
  quarantineLimit?: number;
}

export interface LockfileMemberStatus {
  path: string;
  ecosystem: Ecosystem;
  manifest: string;
  nativeLockfile?: string;
  hasNativeLockfile: boolean;
}

export interface QuarantineCheckEntry {
  package: string;
  ecosystem: Ecosystem;
  version: string;
  blocked: boolean;
  rollbackOccurred: boolean;
  ageHours?: number;
  license?: string;
  reason?: string;
}

export interface UnifiedCheckReport {
  schemaVersion: string;
  toolVersion: string;
  generatedAt: string;
  workspaceDir: string;
  passed: boolean;
  ecosystemsDetected: Ecosystem[];
  members: LockfileMemberStatus[];
  audit: AuditReport;
  lockfile: {
    hasCompositeLockfile: boolean;
    frozenRequested: boolean;
    driftDetected: boolean;
    missingNativeLockfiles: number;
    issues: Array<{ memberPath: string; file: string; reason: string }>;
  };
  quarantine: {
    checkedCount: number;
    blockedCount: number;
    rollbackCount: number;
    skippedOffline: boolean;
    entries: QuarantineCheckEntry[];
  };
  durationMs: number;
}

function parseDirectDepToken(
  token: string,
  fallbackEcosystem: Ecosystem,
): { ecosystem: Ecosystem; name: string; version: string } | null {
  const ecoMatch = token.match(/^([a-z0-9_-]+):(.*)$/);
  const eco = (ecoMatch?.[1] as Ecosystem) || fallbackEcosystem;
  const body = ecoMatch ? ecoMatch[2] : token;
  const atIdx = body.lastIndexOf("@");
  if (atIdx > 0) {
    return {
      ecosystem: eco,
      name: body.slice(0, atIdx),
      version: body.slice(atIdx + 1),
    };
  }
  return {
    ecosystem: eco,
    name: body,
    version: "latest",
  };
}

/**
 * Executes the unified zero-config polyglot verification gate across
 * OSV vulnerabilities, composite/native lockfile parity, and 24h quarantine policy.
 */
export async function runUnifiedWorkspaceCheck(
  workspaceDir: string,
  options: UnifiedCheckOptions = {},
): Promise<UnifiedCheckReport> {
  const start = performance.now();
  const rootDir = path.resolve(workspaceDir);
  const failOn = options.failOn ?? "HIGH";
  const frozen = options.frozen ?? false;
  const offline = options.offline || process.env.POLY_AIR_GAPPED === "1";
  const allowUntested = options.allowUntested ?? false;
  const quarantineLimit = options.quarantineLimit ?? 25;

  const members = resolveWorkspaceMembers(rootDir);
  const ecosystemsDetected = Array.from(new Set(members.map((m) => m.context.ecosystem))).sort();

  const memberStatuses: LockfileMemberStatus[] = members.map((m) => {
    const fallbackPyLock =
      !m.context.lockfile &&
      m.context.ecosystem === "pypi" &&
      fs.existsSync(path.join(m.absoluteDir, "requirements.txt"))
        ? "requirements.txt"
        : undefined;
    const nativeLockfile = m.context.lockfile || fallbackPyLock;
    return {
      path: m.relativeDir,
      ecosystem: m.context.ecosystem,
      manifest: m.context.manifestFile,
      nativeLockfile,
      hasNativeLockfile: Boolean(nativeLockfile),
    };
  });

  // 1. Cross-stack OSV vulnerability audit (zero-config across Node/Python/Rust/Go)
  const auditor = new CrossStackAuditor();
  const audit = await auditor.audit(rootDir, { failOn });

  // 2. Lockfile & frozen parity check
  const polyLockPath = path.join(rootDir, "poly.lock");
  const hasCompositeLockfile = fs.existsSync(polyLockPath);
  const lockIssues: Array<{ memberPath: string; file: string; reason: string }> = [];
  let driftDetected = false;

  if (hasCompositeLockfile) {
    const drift = verifyCompositeLockfile(rootDir);
    if (drift.isDrifted) {
      driftDetected = true;
      for (const issue of drift.issues) {
        lockIssues.push({
          memberPath: issue.memberPath,
          file: issue.file,
          reason: issue.reason,
        });
      }
    }
  } else if (frozen) {
    driftDetected = true;
    lockIssues.push({
      memberPath: ".",
      file: "poly.lock",
      reason: "poly.lock is missing while --frozen mode was requested. Run 'poly lock' first.",
    });
  }

  const missingNative = memberStatuses.filter((m) => !m.hasNativeLockfile);
  if (frozen && missingNative.length > 0) {
    for (const m of missingNative) {
      driftDetected = true;
      lockIssues.push({
        memberPath: m.path,
        file: m.manifest,
        reason: `Member '${m.path}' (${m.ecosystem}) has no native lockfile committed for frozen install.`,
      });
    }
  }

  // 3. Pre-install 24h Quarantine & License Firewall check across direct manifest deps
  const directCandidates: Array<{ ecosystem: Ecosystem; name: string; version: string }> = [];
  const seenCandidates = new Set<string>();
  for (const m of members) {
    const manifestPath = path.join(m.absoluteDir, m.context.manifestFile);
    const deps = extractDirectDependencies(manifestPath, m.context.ecosystem);
    for (const rawDep of deps) {
      const parsed = parseDirectDepToken(rawDep, m.context.ecosystem);
      if (!parsed?.name) continue;
      if (parsed.version.startsWith("workspace:") || parsed.version.startsWith("file:")) continue;
      const key = `${parsed.ecosystem}:${parsed.name}`;
      if (!seenCandidates.has(key)) {
        seenCandidates.add(key);
        directCandidates.push(parsed);
      }
    }
  }

  const quarantineEntries: QuarantineCheckEntry[] = [];
  if (!offline && directCandidates.length > 0) {
    const firewall = new SupplyChainFirewall();
    const slice = directCandidates.slice(0, quarantineLimit);
    const concurrency = 6;
    let index = 0;

    const workers = Array.from({ length: Math.min(concurrency, slice.length) }, async () => {
      while (index < slice.length) {
        const current = slice[index++];
        if (!current) break;
        const cleanVer = current.version.replace(/^[~^>=<\s]+/, "").trim();
        const purlStr =
          cleanVer && cleanVer !== "latest" && !cleanVer.includes("*")
            ? `${current.ecosystem}:${current.name}@${cleanVer}`
            : `${current.ecosystem}:${current.name}`;
        try {
          const spec = parsePackageSpec(purlStr);
          const evalRes = await firewall.evaluate(spec, {
            allowUntested,
            cwd: rootDir,
            airGapped: offline,
          });
          quarantineEntries.push({
            package: evalRes.package,
            ecosystem: evalRes.ecosystem,
            version: evalRes.effectiveVersion,
            blocked: evalRes.blocked,
            rollbackOccurred: evalRes.rollbackOccurred,
            ageHours: evalRes.ageHours,
            license: evalRes.license,
            reason: evalRes.blockReason || evalRes.rollbackReason,
          });
        } catch (err) {
          quarantineEntries.push({
            package: current.name,
            ecosystem: current.ecosystem,
            version: cleanVer || "latest",
            blocked: false,
            rollbackOccurred: false,
            reason: `Skipped live check: ${(err as Error).message}`,
          });
        }
      }
    });

    await Promise.all(workers);
    quarantineEntries.sort((a, b) => a.package.localeCompare(b.package));
  }

  const blockedCount = quarantineEntries.filter((e) => e.blocked).length;
  const rollbackCount = quarantineEntries.filter((e) => e.rollbackOccurred).length;

  const passed = !audit.hasFailure && !driftDetected && blockedCount === 0;

  return {
    schemaVersion: "1.0.0",
    toolVersion: POLY_VERSION,
    generatedAt: new Date().toISOString(),
    workspaceDir: rootDir,
    passed,
    ecosystemsDetected,
    members: memberStatuses,
    audit,
    lockfile: {
      hasCompositeLockfile,
      frozenRequested: frozen,
      driftDetected,
      missingNativeLockfiles: missingNative.length,
      issues: lockIssues,
    },
    quarantine: {
      checkedCount: quarantineEntries.length,
      blockedCount,
      rollbackCount,
      skippedOffline: Boolean(offline),
      entries: quarantineEntries,
    },
    durationMs: Math.round(performance.now() - start),
  };
}

export function formatUnifiedCheckMarkdown(report: UnifiedCheckReport): string {
  const statusBadge = report.passed ? "PASS" : "FAIL";
  const lines = [
    `# Poly Verification Report (${statusBadge})`,
    "",
    `- **Generated By:** \`poly v${report.toolVersion}\``,
    `- **Generated At:** \`${report.generatedAt}\``,
    `- **Ecosystems Detected:** ${report.ecosystemsDetected.length > 0 ? report.ecosystemsDetected.map((e) => `\`${e}\``).join(", ") : "None"}`,
    `- **Workspace Members:** ${report.members.length}`,
    `- **Duration:** ${report.durationMs}ms`,
    "",
    "## Gate Summary",
    "",
    "| Check | Result | Details |",
    "| :--- | :--- | :--- |",
    `| Vulnerability Audit (OSV) | ${report.audit.hasFailure ? "FAIL" : "PASS"} | Scanned ${report.audit.scannedPackages} packages, ${report.audit.totalFindings} finding(s) |`,
    `| Frozen / Lockfile Parity | ${report.lockfile.driftDetected ? "FAIL" : "PASS"} | poly.lock=${report.lockfile.hasCompositeLockfile ? "present" : "missing"}, missing native lockfiles=${report.lockfile.missingNativeLockfiles} |`,
    `| 24h Quarantine & License Gate | ${report.quarantine.blockedCount > 0 ? "FAIL" : "PASS"} | Checked ${report.quarantine.checkedCount} direct dep(s), blocked=${report.quarantine.blockedCount}, offline=${report.quarantine.skippedOffline} |`,
    "",
  ];

  if (report.members.length > 0) {
    lines.push(
      "## Workspace Members",
      "",
      "| Path | Ecosystem | Manifest | Native Lockfile |",
      "| :--- | :--- | :--- | :--- |",
    );
    for (const m of report.members) {
      lines.push(
        `| \`${m.path}\` | \`${m.ecosystem}\` | \`${m.manifest}\` | ${m.nativeLockfile ? `\`${m.nativeLockfile}\`` : "_missing_"} |`,
      );
    }
    lines.push("");
  }

  if (report.audit.findings.length > 0) {
    lines.push("## Vulnerability Findings", "");
    for (const f of report.audit.findings) {
      lines.push(
        `- **[${f.severity}]** \`${f.packageName}@${f.installedVersion}\` (${f.ecosystem}, \`${f.memberPath}\`): ${f.summary}${f.fixedVersion ? ` — Fixed in \`${f.fixedVersion}\`` : ""}`,
      );
    }
    lines.push("");
  }

  if (report.lockfile.issues.length > 0) {
    lines.push("## Lockfile Issues", "");
    for (const issue of report.lockfile.issues) {
      lines.push(`- \`[${issue.memberPath}] ${issue.file}\`: ${issue.reason}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}
