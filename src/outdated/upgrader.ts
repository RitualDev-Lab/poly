import fs from "node:fs";
import path from "node:path";
import { mutateCartfile, mutatePackageSwift, mutatePodfile } from "../engines/mutators/apple.js";
import { mutateMixExs, mutateRebarConfig } from "../engines/mutators/elixir.js";
import {
  mutateGradleBuild,
  mutateGradleCatalog,
  mutateIvyXml,
  mutatePomXml,
  mutateSbtBuild,
} from "../engines/mutators/jvm.js";
import type { PackageSpec } from "../types.js";
import { resolveWorkspaceMembers } from "../workspace/config.js";
import { writeCompositeLockfile } from "../workspace/lockfile.js";
import { WorkspaceRunner } from "../workspace/runner.js";
import { scanOutdatedDependencies } from "./checker.js";
import type { OutdatedScanReport, UpgradeReport, UpgradeResult } from "./types.js";

/**
 * Patches a package version in a project manifest file.
 */
export function patchManifestVersion(
  manifestPath: string,
  pkgName: string,
  newVersion: string,
): boolean {
  if (!fs.existsSync(manifestPath)) return false;
  const content = fs.readFileSync(manifestPath, "utf-8");

  // 1. JSON (package.json, composer.json)
  if (manifestPath.endsWith(".json")) {
    try {
      const json = JSON.parse(content);
      let modified = false;
      const cleanVer = `^${newVersion.replace(/^[\^~><=v]+/, "")}`;

      for (const field of ["dependencies", "devDependencies", "require", "require-dev"] as const) {
        if (json[field]?.[pkgName]) {
          json[field][pkgName] = cleanVer;
          modified = true;
        }
      }

      if (modified) {
        fs.writeFileSync(manifestPath, `${JSON.stringify(json, null, 2)}\n`, "utf-8");
        return true;
      }
    } catch {
      return false;
    }
  }

  // 1b. .NET Project XML (*.csproj, *.fsproj, *.vbproj)
  if (/\.(cs|fs|vb)proj$/i.test(manifestPath)) {
    const cleanVer = newVersion.replace(/^[\^~><=v]+/, "");
    const escapedPkg = pkgName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = new RegExp(
      `(<PackageReference\\b[^>]*Include=["']${escapedPkg}["'][^>]*Version=["'])([^"']+)(["'][^>]*>)`,
      "i",
    );
    if (regex.test(content)) {
      const updated = content.replace(regex, `$1${cleanVer}$3`);
      fs.writeFileSync(manifestPath, updated, "utf-8");
      return true;
    }
  }

  // 1c. Dart / Flutter pubspec.yaml or Ruby Gemfile
  if (manifestPath.endsWith("pubspec.yaml")) {
    const cleanVer = `^${newVersion.replace(/^[\^~><=v]+/, "")}`;
    const escapedPkg = pkgName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = new RegExp(`^(\\s+${escapedPkg}\\s*:\\s*)([^\\s#]+)`, "m");
    if (regex.test(content)) {
      const updated = content.replace(regex, `$1${cleanVer}`);
      fs.writeFileSync(manifestPath, updated, "utf-8");
      return true;
    }
  }

  if (manifestPath.endsWith("Gemfile")) {
    const cleanVer = `~> ${newVersion.replace(/^[\^~><=v\s]+/, "")}`;
    const escapedPkg = pkgName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = new RegExp(`^(\\s*gem\\s+["']${escapedPkg}["']\\s*,\\s*["'])([^"']+)(["'])`, "m");
    if (regex.test(content)) {
      const updated = content.replace(regex, `$1${cleanVer}$3`);
      fs.writeFileSync(manifestPath, updated, "utf-8");
      return true;
    }
  }

  // 2. TOML (pyproject.toml, Cargo.toml)
  if (manifestPath.endsWith(".toml")) {
    const cleanVer = newVersion.replace(/^[\^~><=v]+/, "");
    // Replace "package = ..." or "package>=..." or dependencies = ["package>=..."]
    const regex1 = new RegExp(`("${pkgName})(?:[><=~^!]+[^"]*)?(")`, "g");
    const regex2 = new RegExp(`(${pkgName}\\s*=\\s*)"[^"]*"`, "g");

    let updated = content;
    if (regex1.test(content)) {
      updated = updated.replace(regex1, `$1>=${cleanVer}$2`);
    } else if (regex2.test(content)) {
      updated = updated.replace(regex2, `$1"${cleanVer}"`);
    }

    if (updated !== content) {
      fs.writeFileSync(manifestPath, updated, "utf-8");
      return true;
    }
  }

  // 3. requirements.txt or go.mod
  if (manifestPath.endsWith(".txt")) {
    const cleanVer = newVersion.replace(/^[\^~><=v]+/, "");
    const regex = new RegExp(`^${pkgName}==.*$`, "m");
    if (regex.test(content)) {
      const updated = content.replace(regex, `${pkgName}==${cleanVer}`);
      fs.writeFileSync(manifestPath, updated, "utf-8");
      return true;
    }
  }

  if (manifestPath.endsWith("go.mod")) {
    const cleanVer = `v${newVersion.replace(/^v/, "")}`;
    const regex = new RegExp(`(\\s+${pkgName}\\s+)v[^\\s]+`, "g");
    if (regex.test(content)) {
      const updated = content.replace(regex, `$1${cleanVer}`);
      fs.writeFileSync(manifestPath, updated, "utf-8");
      return true;
    }
  }

  // 4. Phase 4 Tier 2 manifests (JVM, Elixir/Erlang, Swift/Apple)
  const cleanVer = newVersion.replace(/^[\^~><=v\s]+/, "");
  const spec: PackageSpec = { raw: pkgName, name: pkgName, version: cleanVer };
  let mutated = content;

  if (manifestPath.endsWith("pom.xml")) {
    mutated = mutatePomXml(content, "add", spec);
  } else if (manifestPath.endsWith("ivy.xml")) {
    mutated = mutateIvyXml(content, "add", spec);
  } else if (manifestPath.endsWith("libs.versions.toml")) {
    mutated = mutateGradleCatalog(content, "add", spec);
  } else if (manifestPath.endsWith("build.gradle.kts") || manifestPath.endsWith("build.gradle")) {
    mutated = mutateGradleBuild(content, "add", spec, manifestPath.endsWith(".kts"));
  } else if (manifestPath.endsWith("build.sbt")) {
    mutated = mutateSbtBuild(content, "add", spec);
  } else if (manifestPath.endsWith("mix.exs")) {
    mutated = mutateMixExs(content, "add", spec);
  } else if (manifestPath.endsWith("rebar.config")) {
    mutated = mutateRebarConfig(content, "add", spec);
  } else if (manifestPath.endsWith("Package.swift")) {
    mutated = mutatePackageSwift(content, "add", spec);
  } else if (manifestPath.endsWith("Podfile")) {
    mutated = mutatePodfile(content, "add", spec);
  } else if (manifestPath.endsWith("Cartfile")) {
    mutated = mutateCartfile(content, "add", spec);
  }

  if (mutated !== content) {
    fs.writeFileSync(manifestPath, mutated, "utf-8");
    return true;
  }

  return false;
}

export interface BatchUpgradeOptions {
  packages?: string[];
  filter?: string;
  verify?: boolean;
  silent?: boolean;
  scanner?: (cwd: string, opts?: { filter?: string }) => Promise<OutdatedScanReport>;
  testRunner?: (cwd: string) => Promise<{ passed: boolean; exitCode: number; summary?: string }>;
}

/**
 * Batch-upgrades outdated dependencies across all workspace members, synchronizes poly.lock,
 * and optionally runs `poly test` (--verify) with automatic full rollback if tests fail.
 */
export async function executeBatchUpgrade(
  workspaceDir: string,
  options?: BatchUpgradeOptions,
): Promise<UpgradeReport> {
  const startTime = Date.now();
  const scan = options?.scanner
    ? await options.scanner(workspaceDir, { filter: options?.filter })
    : await scanOutdatedDependencies(workspaceDir, { filter: options?.filter });
  const members = resolveWorkspaceMembers(workspaceDir);
  const memberMap = new Map(members.map((m) => [m.relativeDir, m]));

  const targetPackages =
    options?.packages && options.packages.length > 0
      ? scan.packages.filter((p) => options?.packages?.includes(p.name))
      : scan.packages;

  const lockfilePath = path.join(workspaceDir, "poly.lock");
  const snapshots = new Map<string, { existed: boolean; content: string }>();

  const captureSnapshot = (filePath: string) => {
    if (snapshots.has(filePath)) return;
    if (fs.existsSync(filePath)) {
      snapshots.set(filePath, { existed: true, content: fs.readFileSync(filePath, "utf-8") });
    } else {
      snapshots.set(filePath, { existed: false, content: "" });
    }
  };

  if (options?.verify) {
    captureSnapshot(lockfilePath);
  }

  const results: UpgradeResult[] = [];

  for (const item of targetPackages) {
    const member = memberMap.get(item.memberPath);
    if (!member) continue;

    const manifestPath = path.join(member.absoluteDir, member.context.manifestFile);
    if (options?.verify) {
      captureSnapshot(manifestPath);
    }
    const patched = patchManifestVersion(manifestPath, item.name, item.latest);

    results.push({
      name: item.name,
      ecosystem: item.ecosystem,
      fromVersion: item.current,
      toVersion: item.latest,
      memberPath: item.memberPath,
      success: patched,
      error: patched ? undefined : "Failed to patch manifest format",
    });
  }

  const successCount = results.filter((r) => r.success).length;
  let lockfileUpdated = false;

  if (successCount > 0) {
    writeCompositeLockfile(workspaceDir);
    lockfileUpdated = true;
  }

  let verified: boolean | undefined;
  let rolledBack = false;
  let verificationError: string | undefined;
  const restoredFiles: string[] = [];

  if (options?.verify && successCount > 0) {
    let passed = false;
    try {
      if (options.testRunner) {
        const customRes = await options.testRunner(workspaceDir);
        passed = customRes.passed && customRes.exitCode === 0;
        if (!passed) {
          verificationError =
            customRes.summary || `Verification tests exited with code ${customRes.exitCode}`;
        }
      } else {
        const runner = new WorkspaceRunner();
        const taskResults = await runner.runTask(workspaceDir, "test", {
          filter: options.filter,
          silent: options.silent ?? true,
          cache: false,
        });
        const failedTasks = taskResults.filter((t) => t.exitCode !== 0);
        passed = failedTasks.length === 0;
        if (!passed) {
          verificationError = `Tests failed in ${failedTasks.map((f) => f.member).join(", ")}`;
        }
      }
    } catch (err) {
      passed = false;
      verificationError = err instanceof Error ? err.message : String(err);
    }

    verified = passed;
    if (!passed) {
      for (const [filePath, snap] of snapshots.entries()) {
        if (snap.existed) {
          fs.writeFileSync(filePath, snap.content, "utf-8");
        } else if (fs.existsSync(filePath)) {
          fs.unlinkSync(filePath);
        }
        restoredFiles.push(path.relative(workspaceDir, filePath) || path.basename(filePath));
      }
      rolledBack = true;
      lockfileUpdated = false;
    }
  }

  return {
    totalUpgraded: rolledBack ? 0 : successCount,
    results,
    durationMs: Date.now() - startTime,
    lockfileUpdated,
    ...(verified !== undefined ? { verified, rolledBack } : {}),
    ...(verificationError ? { verificationError } : {}),
    ...(restoredFiles.length > 0 ? { restoredFiles } : {}),
  };
}
