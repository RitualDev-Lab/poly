import fs from "node:fs";
import path from "node:path";
import { syncCustomEnginesInDir } from "../engines/custom.js";
import { engineRegistry } from "../engines/registry.js";
import type { Ecosystem, ManifestContext } from "../types.js";

/**
 * Matches a single filename against an exact pattern or simple wildcard glob (e.g. *.csproj, *.rockspec, *.cabal).
 */
export function matchesManifestGlob(filename: string, pattern: string): boolean {
  if (!pattern.includes("*") && !pattern.includes("?")) {
    return filename === pattern;
  }
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i").test(filename);
}

function findMatchingManifest(
  dir: string,
  patterns: readonly string[],
  cachedEntries?: string[],
): { matched?: string; entries?: string[] } {
  let entries = cachedEntries;

  for (const pattern of patterns) {
    if (!pattern.includes("*") && !pattern.includes("?")) {
      if (fs.existsSync(path.join(dir, pattern))) {
        return { matched: pattern, entries };
      }
    } else if (pattern.includes("/")) {
      const slashIdx = pattern.lastIndexOf("/");
      const subDirRel = pattern.slice(0, slashIdx);
      const filePattern = pattern.slice(slashIdx + 1);
      const subDirPath = path.join(dir, subDirRel);
      if (fs.existsSync(subDirPath)) {
        try {
          const subEntries = fs.readdirSync(subDirPath).sort();
          const hit = subEntries.find((entry) => matchesManifestGlob(entry, filePattern));
          if (hit) {
            return { matched: `${subDirRel}/${hit}`, entries };
          }
        } catch {
          // Ignore unreadable subdirectory
        }
      }
    } else {
      if (!entries) {
        try {
          entries = fs.readdirSync(dir).sort();
        } catch {
          entries = [];
        }
      }
      const hit = entries.find((entry) => matchesManifestGlob(entry, pattern));
      if (hit) {
        return { matched: hit, entries };
      }
    }
  }

  return { matched: undefined, entries };
}

/**
 * Traverses upwards from the start directory up to the git root or system root,
 * collecting all project manifests via EngineRegistry and computing proximity scores.
 */
export function detectContexts(startDir: string): ManifestContext[] {
  let current = path.resolve(startDir);
  let distance = 0;
  const contexts: ManifestContext[] = [];
  const visitedEcosystems = new Set<Ecosystem>();

  while (true) {
    syncCustomEnginesInDir(current);
    let dirEntriesCache: string[] | undefined;
    const consumedFiles = new Set<string>();
    const pendingLockfileFallbacks: Array<{
      ecosystem: Ecosystem;
      lockfile: string;
    }> = [];

    for (const adapter of engineRegistry.getAdapters()) {
      if (visitedEcosystems.has(adapter.ecosystem)) {
        continue;
      }

      const { matched: matchedManifest, entries } = findMatchingManifest(
        current,
        adapter.manifests,
        dirEntriesCache,
      );
      dirEntriesCache = entries;

      if (matchedManifest) {
        consumedFiles.add(matchedManifest.toLowerCase());
        let foundLockfile: string | undefined;
        for (const lockfile of adapter.lockfiles) {
          if (fs.existsSync(path.join(current, lockfile))) {
            foundLockfile = lockfile;
            consumedFiles.add(lockfile.toLowerCase());
            break;
          }
        }

        contexts.push({
          directory: current,
          ecosystem: adapter.ecosystem,
          manifestFile: matchedManifest,
          lockfile: foundLockfile,
          distance,
        });

        visitedEcosystems.add(adapter.ecosystem);
      } else if (adapter.lockfiles.length > 0) {
        for (const lockfile of adapter.lockfiles) {
          if (fs.existsSync(path.join(current, lockfile))) {
            pendingLockfileFallbacks.push({ ecosystem: adapter.ecosystem, lockfile });
            break;
          }
        }
      }
    }

    if (pendingLockfileFallbacks.length > 0) {
      if (!dirEntriesCache) {
        try {
          dirEntriesCache = fs.readdirSync(current).sort();
        } catch {
          dirEntriesCache = [];
        }
      }
      for (const fallback of pendingLockfileFallbacks) {
        if (visitedEcosystems.has(fallback.ecosystem)) continue;
        if (consumedFiles.has(fallback.lockfile.toLowerCase())) continue;
        if (!dirEntriesCache.includes(fallback.lockfile)) continue;
        contexts.push({
          directory: current,
          ecosystem: fallback.ecosystem,
          manifestFile: fallback.lockfile,
          lockfile: fallback.lockfile,
          distance,
        });
        visitedEcosystems.add(fallback.ecosystem);
      }
    }

    // Stop if we hit a git boundary or root
    const gitDir = path.join(current, ".git");
    const parent = path.dirname(current);
    if (fs.existsSync(gitDir) || parent === current) {
      break;
    }

    current = parent;
    distance += 1;
  }

  // Sort by closest distance first
  contexts.sort((a, b) => a.distance - b.distance);
  return contexts;
}

/**
 * Resolves the primary ecosystem for a directory.
 * If multiple ecosystems exist at the exact same distance (e.g. CWD has both package.json & pyproject.toml),
 * returns all conflicting contexts for disambiguation.
 */
export function resolvePrimaryContext(startDir: string): {
  primary?: ManifestContext;
  conflicts: ManifestContext[];
} {
  const all = detectContexts(startDir);
  if (all.length === 0) {
    return { primary: undefined, conflicts: [] };
  }

  const minDistance = all[0].distance;
  const closest = all.filter((c) => c.distance === minDistance);

  // Auxiliary CI configs (.github/workflows/*.yml) should not block resolving a single runtime manifest.
  const nonCiClosest = closest.filter((c) => c.ecosystem !== "github-actions");
  const effectiveClosest = nonCiClosest.length > 0 ? nonCiClosest : closest;

  if (effectiveClosest.length === 1) {
    return { primary: effectiveClosest[0], conflicts: [] };
  }

  return { primary: undefined, conflicts: effectiveClosest };
}
