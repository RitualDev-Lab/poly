import path from "node:path";
import { CrossStackAuditor } from "./compliance/auditor.js";
import { LicenseAuditor } from "./compliance/licenses.js";
import { SbomGenerator } from "./compliance/sbom.js";
import type {
  AuditReport,
  LicenseComplianceReport,
  SbomOptions,
  VulnerabilitySeverity,
} from "./compliance/types.js";
import { detectContexts } from "./detector/tree-walker.js";
import { engineRegistry } from "./engines/registry.js";
import type { Ecosystem, ManifestContext } from "./types.js";
import { resolveWorkspaceMembers } from "./workspace/config.js";
import { extractDirectDependencies } from "./workspace/extractors/core-backends.js";

export interface ScannedWorkspaceDep {
  ecosystem: Ecosystem;
  name: string;
  version: string;
  purl: string;
  memberPath: string;
}

export interface ScannedWorkspaceMember {
  path: string;
  ecosystem: Ecosystem;
  manifest: string;
  lockfile?: string;
  dependencies: ScannedWorkspaceDep[];
}

export interface WorkspaceScanResult {
  root: string;
  environments: ManifestContext[];
  ecosystems: Ecosystem[];
  members: ScannedWorkspaceMember[];
  totalMembers: number;
  totalDependencies: number;
}

export interface AuditWorkspaceOptions {
  failOn?: VulnerabilitySeverity;
  offline?: boolean;
  includeLicenses?: boolean;
  denyLicenses?: string[];
  warnLicenses?: string[];
}

export interface WorkspaceAuditResult extends AuditReport {
  licenses?: LicenseComplianceReport;
}

export interface GenerateSbomOptions extends Partial<SbomOptions> {
  offline?: boolean;
}

export interface GeneratedSbomResult {
  format: "cyclonedx" | "spdx";
  raw: string;
  document: Record<string, unknown>;
}

function parseDepEntry(
  depStr: string,
  memberPath: string,
  fallbackEco: Ecosystem,
): ScannedWorkspaceDep {
  const match = depStr.match(/^([a-z0-9_-]+):(.*)$/);
  const eco = (match ? match[1] : fallbackEco) as Ecosystem;
  const rest = match ? match[2] : depStr;
  let name = rest;
  let version = "latest";

  const atIdx = rest.lastIndexOf("@");
  if (atIdx > 0) {
    name = rest.slice(0, atIdx);
    version = rest.slice(atIdx + 1) || "latest";
  } else {
    const opMatch = rest.match(/^([^=<>~!]+?)(?:===|==|>=|<=|~=|!=|=)(.+)$/);
    if (opMatch) {
      name = opMatch[1].trim();
      version = opMatch[2].trim() || "latest";
    }
  }

  const purlType = engineRegistry.getSbomPurlType(eco);
  const cleanVer = version.replace(/^[~^>=<\s]+/, "").trim() || "latest";
  const purlName = purlType === "maven" ? name.replace(":", "/") : name;

  return {
    ecosystem: eco,
    name,
    version,
    purl: `pkg:${purlType}/${purlName}@${cleanVer}`,
    memberPath,
  };
}

/**
 * Recursively discovers polyglot workspace members, extracts direct dependencies
 * across all detected ecosystems, and normalizes them to PURLs.
 */
export async function scanWorkspace(
  workspaceDir: string = process.cwd(),
): Promise<WorkspaceScanResult> {
  const root = path.resolve(workspaceDir);
  const resolved = resolveWorkspaceMembers(root);
  const environments =
    resolved.length > 0
      ? resolved.map((m) => ({
          ...m.context,
          distance: m.relativeDir === "." ? 0 : m.relativeDir.split("/").length,
        }))
      : detectContexts(root);

  const members: ScannedWorkspaceMember[] = resolved.map((m) => {
    const manifestPath = path.join(m.absoluteDir, m.context.manifestFile);
    const rawDeps = extractDirectDependencies(manifestPath, m.context.ecosystem);
    return {
      path: m.relativeDir,
      ecosystem: m.context.ecosystem,
      manifest: m.context.manifestFile,
      lockfile: m.context.lockfile,
      dependencies: rawDeps.map((d) => parseDepEntry(d, m.relativeDir, m.context.ecosystem)),
    };
  });

  const ecosystems = Array.from(new Set(members.map((m) => m.ecosystem))).sort();
  const totalDependencies = members.reduce((sum, m) => sum + m.dependencies.length, 0);

  return {
    root,
    environments,
    ecosystems,
    members,
    totalMembers: members.length,
    totalDependencies,
  };
}

/**
 * Audits workspace dependencies across all discovered ecosystems via OSV.dev
 * and optionally includes SPDX license compliance analysis.
 */
export async function auditWorkspace(
  workspaceDir: string = process.cwd(),
  options: AuditWorkspaceOptions = {},
): Promise<WorkspaceAuditResult> {
  const root = path.resolve(workspaceDir);
  const auditor = new CrossStackAuditor(
    options.offline
      ? new (await import("./compliance/osv.js")).OsvClient({ airGapped: true })
      : undefined,
  );
  const auditReport = await auditor.audit(root, { failOn: options.failOn });

  if (!options.includeLicenses) {
    return auditReport;
  }

  const licenseAuditor = new LicenseAuditor();
  const licenses = await licenseAuditor.scanAsync(root, {
    deny: options.denyLicenses,
    warn: options.warnLicenses,
    offline: options.offline,
  });

  return {
    ...auditReport,
    licenses,
  };
}

/**
 * Generates a CycloneDX 1.5 or SPDX 2.3 SBOM document for the workspace with
 * local and optional online SPDX license resolution.
 */
export async function generateSbom(
  workspaceDir: string = process.cwd(),
  options: GenerateSbomOptions = {},
): Promise<GeneratedSbomResult> {
  const root = path.resolve(workspaceDir);
  const format = options.format ?? "cyclonedx";
  const generator = new SbomGenerator();
  const raw = await generator.generateAsync(root, {
    format,
    output: options.output,
    workspaceName: options.workspaceName,
    workspaceVersion: options.workspaceVersion,
    offline: options.offline,
  });

  return {
    format,
    raw,
    document: JSON.parse(raw) as Record<string, unknown>,
  };
}
