import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Ecosystem } from "../types.js";
import { generateCompositeLockfile, readCompositeLockfile } from "../workspace/lockfile.js";
import type { LicenseCategory, LicenseComplianceReport, PackageLicenseInfo } from "./types.js";

const PERMISSIVE_LICENSES = new Set([
  "MIT",
  "APACHE-2.0",
  "BSD-2-CLAUSE",
  "BSD-3-CLAUSE",
  "ISC",
  "UNLICENSE",
  "CC0-1.0",
  "0BSD",
  "ZLIB",
  "BSL-1.0",
  "ARTISTIC-2.0",
  "PYTHON-2.0",
  "PSF-2.0",
]);

const WEAK_COPYLEFT_LICENSES = new Set([
  "LGPL-2.0",
  "LGPL-2.1",
  "LGPL-3.0",
  "MPL-2.0",
  "EPL-1.0",
  "EPL-2.0",
]);

const STRONG_COPYLEFT_LICENSES = new Set([
  "GPL-2.0",
  "GPL-3.0",
  "AGPL-3.0",
  "AGPL-1.0",
  "SSPL-1.0",
]);

const onlineLicenseCache = new Map<string, string>();

export function normalizeSpdxLicense(raw?: string): string {
  if (!raw) return "UNKNOWN";
  let cleaned = raw.trim();
  while (cleaned.length > 0 && (cleaned[0] === "'" || cleaned[0] === '"' || cleaned[0] === "(")) {
    cleaned = cleaned.slice(1);
  }
  while (
    cleaned.length > 0 &&
    (cleaned[cleaned.length - 1] === "'" ||
      cleaned[cleaned.length - 1] === '"' ||
      cleaned[cleaned.length - 1] === ")")
  ) {
    cleaned = cleaned.slice(0, -1);
  }
  cleaned = cleaned.trim();
  if (!cleaned || /^unknown$/i.test(cleaned) || /^none$/i.test(cleaned)) return "UNKNOWN";
  const upper = cleaned.toUpperCase();
  if (upper === "MIT LICENSE" || upper === "THE MIT LICENSE" || upper === "MIT/X11") return "MIT";
  if (
    upper === "APACHE 2.0" ||
    upper === "APACHE-2" ||
    upper === "APACHE LICENSE 2.0" ||
    upper === "APACHE LICENSE, VERSION 2.0" ||
    upper === "APACHE SOFTWARE LICENSE"
  ) {
    return "Apache-2.0";
  }
  if (
    upper === "BSD 3-CLAUSE" ||
    upper === "BSD-3-CLAUSE" ||
    upper === "BSD LICENSE" ||
    upper === "3-CLAUSE BSD"
  ) {
    return "BSD-3-Clause";
  }
  if (upper === "BSD 2-CLAUSE" || upper === "BSD-2-CLAUSE" || upper === "2-CLAUSE BSD") {
    return "BSD-2-Clause";
  }
  if (upper === "ISC LICENSE") return "ISC";
  if (upper === "PSF" || upper === "PYTHON SOFTWARE FOUNDATION LICENSE") return "PSF-2.0";
  if (upper === "MPL 2.0" || upper === "MOZILLA PUBLIC LICENSE 2.0") return "MPL-2.0";
  if (upper === "GPLV3" || upper === "GPL-3" || upper === "GPL 3.0") return "GPL-3.0";
  if (upper === "GPLV2" || upper === "GPL-2" || upper === "GPL 2.0") return "GPL-2.0";
  if (upper === "AGPLV3" || upper === "AGPL-3") return "AGPL-3.0";
  if (upper.startsWith("MIT ")) return "MIT";
  if (upper.startsWith("APACHE-2.0")) return "Apache-2.0";
  if (cleaned.length > 80) return "UNKNOWN";
  return cleaned;
}

export class LicenseAuditor {
  /**
   * Scans all dependencies synchronously using local manifests, node_modules, lockfiles, and caches.
   */
  scan(
    workspaceDir: string,
    options?: { deny?: string[]; warn?: string[] },
  ): LicenseComplianceReport {
    const lock = readCompositeLockfile(workspaceDir) ?? generateCompositeLockfile(workspaceDir);
    const packages: PackageLicenseInfo[] = [];

    if (lock) {
      for (const member of lock.members) {
        for (const depStr of member.directDependencies) {
          const parsed = this.parseDepString(depStr);
          if (!parsed) continue;
          const license = this.resolveLicense(
            workspaceDir,
            member.path,
            parsed.ecosystem,
            parsed.name,
          );
          packages.push({
            packageName: parsed.name,
            ecosystem: parsed.ecosystem,
            version: parsed.version,
            license,
            category: this.categorizeLicense(license),
            memberPath: member.path,
          });
        }
      }
    }

    return this.buildReport(packages, options);
  }

  /**
   * Scans dependencies and enriches unresolved packages from public registries (unless offline/air-gapped).
   */
  async scanAsync(
    workspaceDir: string,
    options?: { deny?: string[]; warn?: string[]; offline?: boolean },
  ): Promise<LicenseComplianceReport> {
    const base = this.scan(workspaceDir, options);
    const isOffline = options?.offline || process.env.POLY_AIR_GAPPED === "1";
    if (isOffline) return base;

    const unresolved = base.packages.filter((p) => p.license === "UNKNOWN");
    if (unresolved.length === 0) return base;

    const uniqueTargets = new Map<
      string,
      { ecosystem: Ecosystem; name: string; version: string }
    >();
    for (const pkg of unresolved) {
      const cleanVer = pkg.version.replace(/^[~^>=<\s]+/, "").trim();
      const key = `${pkg.ecosystem}:${pkg.packageName}@${cleanVer}`;
      if (!uniqueTargets.has(key)) {
        uniqueTargets.set(key, {
          ecosystem: pkg.ecosystem,
          name: pkg.packageName,
          version: cleanVer,
        });
      }
    }

    const targets = Array.from(uniqueTargets.entries());
    const concurrency = 6;
    const resolvedMap = new Map<string, string>();

    for (let i = 0; i < targets.length; i += concurrency) {
      const slice = targets.slice(i, i + concurrency);
      await Promise.all(
        slice.map(async ([key, target]) => {
          const lic = await this.resolveLicenseOnline(
            target.ecosystem,
            target.name,
            target.version,
          );
          if (lic !== "UNKNOWN") {
            resolvedMap.set(key, lic);
          }
        }),
      );
    }

    const enriched = base.packages.map((pkg) => {
      if (pkg.license !== "UNKNOWN") return pkg;
      const cleanVer = pkg.version.replace(/^[~^>=<\s]+/, "").trim();
      const hit = resolvedMap.get(`${pkg.ecosystem}:${pkg.packageName}@${cleanVer}`);
      if (!hit) return pkg;
      return {
        ...pkg,
        license: hit,
        category: this.categorizeLicense(hit),
      };
    });

    return this.buildReport(enriched, options);
  }

  private parseDepString(
    depStr: string,
  ): { ecosystem: Ecosystem; name: string; version: string } | undefined {
    const match = depStr.match(/^([a-z0-9_-]+):(.*)$/);
    if (!match) return undefined;
    const ecosystem = match[1] as Ecosystem;
    const rest = match[2];
    const atIdx = rest.lastIndexOf("@");
    let name = rest;
    let version = "latest";
    if (atIdx > 0) {
      name = rest.substring(0, atIdx);
      version = rest.substring(atIdx + 1) || "latest";
    } else {
      const opMatch = rest.match(/^([^=<>~!]+?)(?:===|==|>=|<=|~=|!=|=)(.+)$/);
      if (opMatch) {
        name = opMatch[1].trim();
        version = opMatch[2].trim() || "latest";
      }
    }
    return { ecosystem, name, version };
  }

  private buildReport(
    packages: PackageLicenseInfo[],
    options?: { deny?: string[]; warn?: string[] },
  ): LicenseComplianceReport {
    const denySet = new Set((options?.deny ?? ["AGPL-3.0", "GPL-3.0"]).map((l) => l.toUpperCase()));
    const warnSet = new Set((options?.warn ?? ["LGPL-3.0", "MPL-2.0"]).map((l) => l.toUpperCase()));

    const deniedPackages = packages.filter((p) => denySet.has(p.license.toUpperCase()));
    const warnPackages = packages.filter((p) => warnSet.has(p.license.toUpperCase()));

    return {
      totalPackages: packages.length,
      deniedCount: deniedPackages.length,
      warnCount: warnPackages.length,
      packages,
      deniedPackages,
      warnPackages,
      isCompliant: deniedPackages.length === 0,
    };
  }

  private resolveLicense(
    workspaceDir: string,
    memberRelPath: string,
    ecosystem: Ecosystem,
    packageName: string,
  ): string {
    // 1. npm: member/hoisted node_modules and package-lock.json metadata
    if (ecosystem === "npm") {
      const nmCandidates = [
        path.join(workspaceDir, memberRelPath, "node_modules", packageName, "package.json"),
        path.join(workspaceDir, "node_modules", packageName, "package.json"),
      ];
      for (const nodeModulesPath of nmCandidates) {
        if (!fs.existsSync(nodeModulesPath)) continue;
        try {
          const json = JSON.parse(fs.readFileSync(nodeModulesPath, "utf-8")) as {
            license?: string | { type?: string };
            licenses?: Array<{ type?: string }>;
          };
          if (typeof json.license === "string") return normalizeSpdxLicense(json.license);
          if (json.license && typeof json.license === "object" && json.license.type) {
            return normalizeSpdxLicense(json.license.type);
          }
          if (Array.isArray(json.licenses) && json.licenses[0]?.type) {
            return normalizeSpdxLicense(json.licenses[0].type);
          }
        } catch {
          // Fall through
        }
      }

      for (const lockDir of [path.join(workspaceDir, memberRelPath), workspaceDir]) {
        const lockFile = path.join(lockDir, "package-lock.json");
        if (!fs.existsSync(lockFile)) continue;
        try {
          const lockJson = JSON.parse(fs.readFileSync(lockFile, "utf-8")) as {
            packages?: Record<string, { license?: string }>;
          };
          const entry = lockJson.packages?.[`node_modules/${packageName}`];
          if (entry?.license) return normalizeSpdxLicense(entry.license);
        } catch {
          // Fall through
        }
      }
    }

    // 2. composer: composer.lock embeds exact license arrays offline
    if (ecosystem === "composer") {
      for (const lockDir of [path.join(workspaceDir, memberRelPath), workspaceDir]) {
        const lockFile = path.join(lockDir, "composer.lock");
        if (!fs.existsSync(lockFile)) continue;
        try {
          const json = JSON.parse(fs.readFileSync(lockFile, "utf-8")) as {
            packages?: Array<{ name?: string; license?: string[] }>;
            "packages-dev"?: Array<{ name?: string; license?: string[] }>;
          };
          const all = [...(json.packages ?? []), ...(json["packages-dev"] ?? [])];
          const hit = all.find((p) => p.name?.toLowerCase() === packageName.toLowerCase());
          if (hit?.license?.[0]) return normalizeSpdxLicense(hit.license.join(" OR "));
        } catch {
          // Fall through
        }
      }
    }

    // 3. cargo: local $CARGO_HOME/registry/src cache
    if (ecosystem === "cargo") {
      const cargoHome = process.env.CARGO_HOME || path.join(os.homedir(), ".cargo");
      const srcRoot = path.join(cargoHome, "registry", "src");
      if (fs.existsSync(srcRoot)) {
        try {
          for (const regDir of fs.readdirSync(srcRoot)) {
            const regPath = path.join(srcRoot, regDir);
            const matchDir = fs
              .readdirSync(regPath)
              .find(
                (d) =>
                  d.startsWith(`${packageName}-`) &&
                  fs.existsSync(path.join(regPath, d, "Cargo.toml")),
              );
            if (matchDir) {
              const cargoToml = fs.readFileSync(
                path.join(regPath, matchDir, "Cargo.toml"),
                "utf-8",
              );
              const licMatch = cargoToml.match(/^license\s*=\s*"([^"]+)"/m);
              if (licMatch?.[1]) return normalizeSpdxLicense(licMatch[1]);
            }
          }
        } catch {
          // Fall through
        }
      }
    }

    return "UNKNOWN";
  }

  private async resolveLicenseOnline(
    ecosystem: Ecosystem,
    packageName: string,
    version: string,
  ): Promise<string> {
    const cacheKey = `${ecosystem}:${packageName}@${version}`;
    const cached = onlineLicenseCache.get(cacheKey);
    if (cached) return cached;

    let resolved = "UNKNOWN";
    try {
      if (ecosystem === "npm") {
        const encoded = encodeURIComponent(packageName).replace(/^%40/i, "@");
        const res = await fetch(`https://registry.npmjs.org/${encoded}/latest`, {
          headers: { Accept: "application/vnd.npm.install-v1+json, application/json" },
          signal: AbortSignal.timeout(3000),
        });
        if (res.ok) {
          const data = (await res.json()) as { license?: string | { type?: string } };
          const raw = typeof data.license === "string" ? data.license : data.license?.type;
          resolved = normalizeSpdxLicense(raw);
        }
      } else if (ecosystem === "pypi") {
        const res = await fetch(`https://pypi.org/pypi/${encodeURIComponent(packageName)}/json`, {
          signal: AbortSignal.timeout(3000),
        });
        if (res.ok) {
          const data = (await res.json()) as {
            info?: { license_expression?: string; license?: string; classifiers?: string[] };
          };
          let raw = data.info?.license_expression || data.info?.license;
          if (!raw || raw.length > 60) {
            const cls = data.info?.classifiers?.find((c) =>
              c.startsWith("License :: OSI Approved :: "),
            );
            raw = cls ? cls.split("::").pop()?.trim() : raw;
          }
          resolved = normalizeSpdxLicense(raw);
        }
      } else if (ecosystem === "cargo") {
        const res = await fetch(
          `https://crates.io/api/v1/crates/${encodeURIComponent(packageName)}`,
          {
            headers: { "User-Agent": "poly-cli/0.8.0 (https://poly.ritualdev.in)" },
            signal: AbortSignal.timeout(3000),
          },
        );
        if (res.ok) {
          const data = (await res.json()) as { versions?: Array<{ license?: string }> };
          resolved = normalizeSpdxLicense(data.versions?.[0]?.license);
        }
      } else if (ecosystem === "gem") {
        const res = await fetch(
          `https://rubygems.org/api/v1/gems/${encodeURIComponent(packageName)}.json`,
          {
            signal: AbortSignal.timeout(3000),
          },
        );
        if (res.ok) {
          const data = (await res.json()) as { licenses?: string[] };
          resolved = normalizeSpdxLicense(data.licenses?.join(" OR "));
        }
      } else if (ecosystem === "hex") {
        const res = await fetch(`https://hex.pm/api/packages/${encodeURIComponent(packageName)}`, {
          signal: AbortSignal.timeout(3000),
        });
        if (res.ok) {
          const data = (await res.json()) as { meta?: { licenses?: string[] } };
          resolved = normalizeSpdxLicense(data.meta?.licenses?.join(" OR "));
        }
      } else if (ecosystem === "composer") {
        const res = await fetch(`https://repo.packagist.org/p2/${packageName}.json`, {
          signal: AbortSignal.timeout(3000),
        });
        if (res.ok) {
          const data = (await res.json()) as {
            packages?: Record<string, Array<{ license?: string[] }>>;
          };
          const first = data.packages?.[packageName]?.[0];
          resolved = normalizeSpdxLicense(first?.license?.join(" OR "));
        }
      } else if (ecosystem === "go" || ecosystem === "maven" || ecosystem === "nuget") {
        const systemMap: Record<string, string> = { go: "go", maven: "maven", nuget: "nuget" };
        const sys = systemMap[ecosystem];
        const cleanVer = version && version !== "latest" && version !== "*" ? version : "";
        if (sys && cleanVer) {
          const url = `https://api.deps.dev/v3alpha/systems/${sys}/packages/${encodeURIComponent(packageName)}/versions/${encodeURIComponent(cleanVer)}`;
          const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
          if (res.ok) {
            const data = (await res.json()) as { licenses?: string[] };
            resolved = normalizeSpdxLicense(data.licenses?.join(" OR "));
          }
        }
      }
    } catch {
      resolved = "UNKNOWN";
    }

    onlineLicenseCache.set(cacheKey, resolved);
    return resolved;
  }

  private categorizeLicense(license: string): LicenseCategory {
    const upper = license.toUpperCase();
    if (PERMISSIVE_LICENSES.has(upper)) return "Permissive";
    if (WEAK_COPYLEFT_LICENSES.has(upper)) return "WeakCopyleft";
    if (STRONG_COPYLEFT_LICENSES.has(upper)) return "Copyleft";
    if (upper === "PROPRIETARY") return "Proprietary";
    // Handle compound SPDX expressions like "MIT OR Apache-2.0"
    if (upper.includes(" OR ") || upper.includes(" / ")) {
      const parts = upper.split(/\s+(?:OR|\/)\s+/).map((p) => p.replace(/[()]/g, "").trim());
      if (parts.some((p) => PERMISSIVE_LICENSES.has(p))) return "Permissive";
      if (parts.some((p) => WEAK_COPYLEFT_LICENSES.has(p))) return "WeakCopyleft";
      if (parts.some((p) => STRONG_COPYLEFT_LICENSES.has(p))) return "Copyleft";
    }
    return "Unknown";
  }
}
