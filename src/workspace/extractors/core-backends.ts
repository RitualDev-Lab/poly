import fs from "node:fs";
import path from "node:path";
import {
  extractBetweenMarkers,
  findBalancedDelimiterEnd,
  stripLineComment,
} from "../../strings.js";
import type { Ecosystem } from "../../types.js";
import type { ParsedManifestDep } from "./common.js";
import { extractLongTailDependencies, extractPhase7Dependencies } from "./languages-extended.js";
import {
  extractPhase6Dependencies,
  extractPhase8Dependencies,
  extractPhase9Dependencies,
  extractPhase10Dependencies,
} from "./platforms-infra.js";

/**
 * Extracts dependency name/version pairs for Phase 2 backend & mobile ecosystems
 * (NuGet/Paket, Composer, RubyGems/Bundler, Dart/Flutter Pub).
 */
export function extractBackendMobileDependencies(
  manifestPath: string,
  content: string,
  ecosystem: Ecosystem,
): ParsedManifestDep[] {
  const deps: ParsedManifestDep[] = [];
  const fileName = path.basename(manifestPath);

  if (ecosystem === "nuget") {
    if (/\.(cs|fs|vb)proj$/i.test(fileName)) {
      const refTags = content.match(/<PackageReference\b[^>]*>/gi) ?? [];
      for (const tag of refTags) {
        const inc = tag.match(/\bInclude=["']([^"']+)["']/i)?.[1];
        const ver = tag.match(/\bVersion=["']([^"']+)["']/i)?.[1];
        if (inc) {
          deps.push({ name: inc.trim(), version: (ver || "latest").trim(), ecosystem: "nuget" });
        }
      }
    } else if (fileName === "paket.dependencies") {
      for (const line of content.split("\n")) {
        const parts = line.trim().split(/\s+/);
        if (parts[0]?.toLowerCase() === "nuget" && parts[1]) {
          deps.push({
            name: parts[1].trim(),
            version: parts.slice(2).join(" ") || "latest",
            ecosystem: "nuget",
          });
        }
      }
    }
  } else if (ecosystem === "composer" && fileName === "composer.json") {
    try {
      const json = JSON.parse(content) as {
        require?: Record<string, string>;
        "require-dev"?: Record<string, string>;
      };
      for (const section of [json.require, json["require-dev"]]) {
        if (!section) continue;
        for (const [name, ver] of Object.entries(section)) {
          if (name === "php" || name === "composer-plugin-api" || /^(ext|lib)-/i.test(name)) {
            continue;
          }
          deps.push({ name, version: String(ver), ecosystem: "composer" });
        }
      }
    } catch {
      // Ignore malformed JSON
    }
  } else if (ecosystem === "gem") {
    for (const line of content.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const gemMatch =
        fileName === "Gemfile"
          ? trimmed.match(/^gem[ \t]+["']([^"']+)["'](?:[ \t]*,[ \t]*["']([^"']+)["'])?/)
          : trimmed.match(
              /\.add_(?:runtime_|development_)?dependency(?:[ \t]*\([ \t]*|[ \t]+)["']([^"']+)["'](?:[ \t]*,[ \t]*["']([^"']+)["'])?/,
            );
      if (gemMatch) {
        deps.push({
          name: gemMatch[1],
          version: (gemMatch[2] || "latest").trim(),
          ecosystem: "gem",
        });
      }
    }
  } else if (ecosystem === "pub" && fileName === "pubspec.yaml") {
    let inDeps = false;
    for (const rawLine of content.split("\n")) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const indent = rawLine.search(/\S|$/);
      if (indent === 0) {
        inDeps = trimmed === "dependencies:" || trimmed === "dev_dependencies:";
        continue;
      }
      if (!inDeps || indent !== 2) continue;
      if (trimmed.startsWith("flutter:") || trimmed.startsWith("sdk:")) continue;
      const depMatch = trimmed.match(/^([a-zA-Z0-9_]+)\s*:\s*([^\s#]+)?/);
      if (depMatch && depMatch[1] !== "flutter" && depMatch[1] !== "flutter_test") {
        const ver = depMatch[2]?.replace(/["']/g, "") || "any";
        deps.push({ name: depMatch[1], version: ver, ecosystem: "pub" });
      }
    }
  }

  return deps;
}

/**
 * Extracts top-level direct dependencies from native manifest files.
 */
export function extractDirectDependencies(manifestPath: string, ecosystem: Ecosystem): string[] {
  if (!fs.existsSync(manifestPath)) {
    return [];
  }

  const content = fs.readFileSync(manifestPath, "utf-8");
  const deps: string[] = [];

  switch (ecosystem) {
    case "npm": {
      const fileName = path.basename(manifestPath);
      if (fileName === "yarn.lock") {
        // Parse Yarn v1 ("lodash@^4.17.21:\n  version \"4.17.21\"") or Berry ("lodash@npm:^4.17.21:\n  version: 4.17.21")
        const seen = new Set<string>();
        let currentPkg: string | undefined;
        for (const rawLine of content.split(/\r?\n/)) {
          const trimmed = rawLine.trim();
          if (!trimmed || trimmed.startsWith("#") || trimmed === "__metadata:") {
            continue;
          }
          if (!rawLine.startsWith(" ") && trimmed.endsWith(":")) {
            const firstSpec = trimmed
              .split(",")[0]
              .trim()
              .replace(/^["']|["']?:$/g, "");
            const atIdx = firstSpec.lastIndexOf("@");
            currentPkg = atIdx > 0 ? firstSpec.slice(0, atIdx).replace(/@npm$/, "") : undefined;
            continue;
          }
          if (currentPkg) {
            const verMatch = trimmed.match(/^version(?:\s*:\s*|\s+)["']?([^"'\s]+)["']?$/);
            if (verMatch?.[1]) {
              const entry = `npm:${currentPkg}@${verMatch[1]}`;
              if (!seen.has(entry)) {
                seen.add(entry);
                deps.push(entry);
              }
              currentPkg = undefined;
            }
          }
        }
        break;
      }

      if (fileName === "package-lock.json") {
        try {
          const json = JSON.parse(content) as {
            packages?: Record<string, { name?: string; version?: string }>;
            dependencies?: Record<string, { version?: string }>;
          };
          const seen = new Set<string>();
          if (json.packages && typeof json.packages === "object") {
            for (const [pkgKey, info] of Object.entries(json.packages)) {
              if (!pkgKey || !info?.version) continue;
              const marker = "node_modules/";
              const idx = pkgKey.lastIndexOf(marker);
              const inferredName =
                info.name || (idx >= 0 ? pkgKey.slice(idx + marker.length) : pkgKey);
              if (inferredName && !seen.has(inferredName)) {
                seen.add(inferredName);
                deps.push(`npm:${inferredName}@${info.version}`);
              }
            }
          } else if (json.dependencies && typeof json.dependencies === "object") {
            for (const [name, info] of Object.entries(json.dependencies)) {
              if (info?.version) deps.push(`npm:${name}@${info.version}`);
            }
          }
        } catch {
          // Ignore malformed package-lock.json
        }
        break;
      }

      try {
        const json = JSON.parse(content);
        if (json.dependencies) {
          for (const [name, ver] of Object.entries(json.dependencies)) {
            deps.push(`npm:${name}@${ver}`);
          }
        }
        if (json.devDependencies) {
          for (const [name, ver] of Object.entries(json.devDependencies)) {
            deps.push(`npm:${name}@${ver}`);
          }
        }
      } catch {
        // Ignore JSON parse errors in malformed manifests
      }
      break;
    }

    case "jsr": {
      // Parse deno.json / deno.jsonc imports map (jsr:@std/path@^1.0.0, npm:zod@^3.22.0)
      try {
        const cleanJson = content.replace(/^\s*\/\/.*$/gm, "");
        const parsed = JSON.parse(cleanJson) as { imports?: Record<string, string> };
        for (const target of Object.values(parsed.imports ?? {})) {
          if (
            typeof target === "string" &&
            (target.startsWith("jsr:") || target.startsWith("npm:"))
          ) {
            deps.push(target);
          }
        }
      } catch {
        // Ignore malformed deno.json/jsonc
      }
      break;
    }

    case "pypi": {
      const fileName = path.basename(manifestPath);
      const lines = content.split("\n");

      if (fileName === "uv.lock") {
        let currentName: string | undefined;
        let currentVer: string | undefined;
        const flush = () => {
          if (currentName && currentVer) {
            deps.push(`pypi:${currentName}==${currentVer}`);
          }
          currentName = undefined;
          currentVer = undefined;
        };
        for (const rawLine of lines) {
          const trimmed = rawLine.trim();
          if (trimmed === "[[package]]") {
            flush();
            continue;
          }
          const nameMatch = trimmed.match(/^name\s*=\s*["']([^"']+)["']/);
          if (nameMatch?.[1]) {
            currentName = nameMatch[1];
            continue;
          }
          const verMatch = trimmed.match(/^version\s*=\s*["']([^"']+)["']/);
          if (verMatch?.[1]) {
            currentVer = verMatch[1];
          }
        }
        flush();
        break;
      }

      if (fileName === "Pipfile") {
        let inPackages = false;
        for (const line of lines) {
          const trimmed = line.trim();
          if (trimmed === "[packages]" || trimmed === "[dev-packages]") {
            inPackages = true;
            continue;
          }
          if (trimmed.startsWith("[")) {
            inPackages = false;
            continue;
          }
          if (inPackages && trimmed && !trimmed.startsWith("#")) {
            const eqIdx = trimmed.indexOf("=");
            if (eqIdx !== -1) {
              const name = trimmed.substring(0, eqIdx).trim().replace(/["']/g, "");
              const rawVer = trimmed
                .substring(eqIdx + 1)
                .trim()
                .replace(/["']/g, "");
              if (name) {
                deps.push(rawVer && rawVer !== "*" ? `pypi:${name}${rawVer}` : `pypi:${name}`);
              }
            }
          }
        }
        break;
      }

      // Parse dependencies = [ "fastapi>=0.110.0", ... ], [tool.poetry.*dependencies], or requirements.txt
      let inDepsSection = false;
      let inPoetryDeps = false;

      for (const rawLine of lines) {
        const trimmed = rawLine.split("#")[0].trim();
        if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
          inDepsSection = false;
          inPoetryDeps =
            /^\[tool\.poetry(?:\.group\.[A-Za-z0-9_-]+)?\.(?:dev-)?dependencies\]$/.test(trimmed);
          continue;
        }
        if (/^(?:dependencies|optional-dependencies\.[A-Za-z0-9_-]+)\s*=\s*\[/.test(trimmed)) {
          inDepsSection = true;
          const inlineMatch = trimmed.match(/=\s*\[(.*)\]/);
          if (inlineMatch) {
            inDepsSection = false;
            for (const item of inlineMatch[1].matchAll(/["']([^"']+)["']/g)) {
              if (item[1].trim()) deps.push(`pypi:${item[1].trim()}`);
            }
          }
          continue;
        }
        if (inDepsSection) {
          if (trimmed.startsWith("]")) {
            inDepsSection = false;
            continue;
          }
          const clean = trimmed.replace(/[",]/g, "").trim();
          if (clean) {
            deps.push(`pypi:${clean}`);
          }
        } else if (inPoetryDeps && trimmed) {
          const eqIdx = trimmed.indexOf("=");
          if (eqIdx !== -1) {
            const name = trimmed.substring(0, eqIdx).trim().replace(/["']/g, "");
            if (name && name.toLowerCase() !== "python") {
              const rawVal = trimmed.substring(eqIdx + 1).trim();
              const objVer = rawVal.match(/version\s*=\s*["']([^"']+)["']/)?.[1];
              const ver = objVer ?? rawVal.replace(/["']/g, "");
              deps.push(ver && ver !== "*" ? `pypi:${name}@${ver}` : `pypi:${name}`);
            }
          }
        } else if (fileName === "requirements.txt" && trimmed) {
          deps.push(`pypi:${trimmed}`);
        }
      }
      break;
    }

    case "conda": {
      // Parse environment.yml dependencies: (- numpy=1.26.4, nested pip: items)
      const lines = content.split("\n");
      let inDeps = false;
      let inPip = false;

      for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;

        if (trimmed === "dependencies:") {
          inDeps = true;
          inPip = false;
          continue;
        }
        if (
          inDeps &&
          !rawLine.startsWith(" ") &&
          !rawLine.startsWith("-") &&
          trimmed.endsWith(":")
        ) {
          inDeps = false;
          inPip = false;
          continue;
        }
        if (!inDeps) continue;

        if (trimmed === "- pip:" || trimmed === "pip:") {
          inPip = true;
          continue;
        }
        if (trimmed.startsWith("- ")) {
          const item = trimmed.slice(2).trim().replace(/["']/g, "");
          if (!item) continue;
          const indent = rawLine.search(/\S|$/);
          if (inPip && indent >= 4) {
            deps.push(`pypi:${item}`);
          } else {
            inPip = false;
            deps.push(`conda:${item}`);
          }
        }
      }
      break;
    }

    case "cargo": {
      // Parse [dependencies], [dev-dependencies], [build-dependencies], [workspace.dependencies] in Cargo.toml
      const lines = content.split("\n");
      let inDeps = false;

      for (const line of lines) {
        const trimmed = line.split("#")[0].trim();
        if (!trimmed) continue;
        if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
          inDeps =
            trimmed === "[dependencies]" ||
            trimmed === "[dev-dependencies]" ||
            trimmed === "[build-dependencies]" ||
            trimmed === "[workspace.dependencies]";
          continue;
        }
        if (inDeps) {
          const eqIdx = trimmed.indexOf("=");
          if (eqIdx !== -1) {
            const name = trimmed.substring(0, eqIdx).trim().replace(/["']/g, "");
            const rawVal = trimmed.substring(eqIdx + 1).trim();
            if (!name) continue;
            if (rawVal.startsWith("{")) {
              const ver = rawVal.match(/\bversion\s*=\s*["']([^"']+)["']/)?.[1];
              deps.push(ver ? `cargo:${name}@${ver}` : `cargo:${name}@latest`);
            } else {
              const val = rawVal.replace(/["']/g, "").trim();
              deps.push(`cargo:${name}@${val || "latest"}`);
            }
          }
        }
      }
      break;
    }

    case "go": {
      // Parse require (...) block in go.mod
      const lines = content.split("\n");
      let inRequire = false;

      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith("require (")) {
          inRequire = true;
          continue;
        }
        if (inRequire) {
          if (trimmed.startsWith(")")) {
            inRequire = false;
            continue;
          }
          const parts = trimmed.split(/\s+/);
          if (parts.length >= 2) {
            deps.push(`go:${parts[0]}@${parts[1]}`);
          }
        } else if (trimmed.startsWith("require ") && !trimmed.includes("(")) {
          const parts = trimmed.substring(8).trim().split(/\s+/);
          if (parts.length >= 2) {
            deps.push(`go:${parts[0]}@${parts[1]}`);
          }
        }
      }
      break;
    }

    case "nuget":
    case "composer":
    case "gem":
    case "pub": {
      for (const item of extractBackendMobileDependencies(manifestPath, content, ecosystem)) {
        deps.push(`${item.ecosystem}:${item.name}@${item.version}`);
      }
      break;
    }
    case "conan":
    case "vcpkg":
    case "meson":
    case "clib":
    case "julia": {
      for (const item of extractCppJuliaDependencies(manifestPath, content, ecosystem)) {
        deps.push(`${item.ecosystem}:${item.name}@${item.version}`);
      }
      break;
    }
    case "maven":
    case "gradle":
    case "sbt":
    case "hex":
    case "gleam":
    case "rebar3":
    case "swift":
    case "cocoapods":
    case "carthage": {
      for (const item of extractTier2ManifestDependencies(manifestPath, content, ecosystem)) {
        deps.push(`${item.ecosystem}:${item.name}@${item.version}`);
      }
      break;
    }
    case "hackage":
    case "cran":
    case "cpan":
    case "luarocks": {
      for (const item of extractLongTailDependencies(manifestPath, content, ecosystem)) {
        deps.push(`${item.ecosystem}:${item.name}@${item.version}`);
      }
      break;
    }
    case "vscode":
    case "openvsx":
    case "mcp":
    case "bioconductor":
    case "stackage":
    case "expo": {
      for (const item of extractPhase6Dependencies(manifestPath, content, ecosystem)) {
        deps.push(`${item.ecosystem}:${item.name}@${item.version}`);
      }
      break;
    }
    case "nimble":
    case "opam":
    case "dub":
    case "shards":
    case "haxelib":
    case "fpm":
    case "zig":
    case "clojars":
    case "elm":
    case "pursuit": {
      for (const item of extractPhase7Dependencies(manifestPath, content, ecosystem)) {
        deps.push(`${item.ecosystem}:${item.name}@${item.version}`);
      }
      break;
    }
    case "docker":
    case "terraform":
    case "helm":
    case "ansible":
    case "github-actions":
    case "buf":
    case "openupm":
    case "godot": {
      for (const item of extractPhase8Dependencies(manifestPath, content, ecosystem)) {
        deps.push(`${item.ecosystem}:${item.name}@${item.version}`);
      }
      break;
    }
    case "bcr":
    case "nix":
    case "guix": {
      for (const item of extractPhase9Dependencies(manifestPath, content, ecosystem)) {
        deps.push(`${item.ecosystem}:${item.name}@${item.version}`);
      }
      break;
    }
    case "homebrew":
    case "macports":
    case "scoop":
    case "winget":
    case "chocolatey":
    case "apt":
    case "dnf":
    case "pacman":
    case "apk": {
      for (const item of extractPhase10Dependencies(manifestPath, content, ecosystem)) {
        deps.push(`${item.ecosystem}:${item.name}@${item.version}`);
      }
      break;
    }
  }

  return deps.sort();
}

function parseGradleCatalogContent(catalogContent: string, deps: ParsedManifestDep[]): void {
  const versions = new Map<string, string>();
  let section = "";
  const rawLibraries: string[] = [];

  for (const rawLine of catalogContent.split(/\r?\n/)) {
    const line = stripLineComment(rawLine, "#").trim();
    if (!line) continue;
    const sec = line.match(/^\[([^\]]+)\]$/);
    if (sec) {
      section = sec[1]?.trim() ?? "";
      continue;
    }
    if (section === "versions") {
      const kv = line.match(/^([a-zA-Z0-9_.-]+)\s*=\s*["']([^"']+)["']/);
      if (kv?.[1] && kv[2]) versions.set(kv[1], kv[2].trim());
    } else if (section === "libraries") {
      rawLibraries.push(line);
    }
  }

  for (const line of rawLibraries) {
    const moduleMatch = line.match(/\bmodule\s*=\s*["']([^"':]+):([^"']+)["']/);
    const groupMatch = line.match(/\bgroup\s*=\s*["']([^"']+)["']/);
    const nameMatch = line.match(/\bname\s*=\s*["']([^"']+)["']/);
    const groupId = moduleMatch?.[1] ?? groupMatch?.[1];
    const artifactId = moduleMatch?.[2] ?? nameMatch?.[1];
    if (!groupId || !artifactId) continue;

    const refMatch = line.match(/\bversion\.ref\s*=\s*["']([^"']+)["']/);
    const directVerMatch = line.match(/\bversion\s*=\s*["']([^"']+)["']/);
    const version = (refMatch?.[1] ? versions.get(refMatch[1]) : directVerMatch?.[1]) ?? "latest";
    deps.push({ ecosystem: "gradle", name: `${groupId}:${artifactId}`, version });
  }
}

/**
 * Extracts dependency name/version pairs for Phase 4 Tier 2 ecosystems
 * (Maven/Ivy, Gradle/Version Catalog, sbt, Mix/Hex, Rebar3, SPM, CocoaPods, Carthage).
 */
export function extractTier2ManifestDependencies(
  manifestPath: string,
  content: string,
  ecosystem: Ecosystem,
): ParsedManifestDep[] {
  const deps: ParsedManifestDep[] = [];
  const fileName = path.basename(manifestPath);

  if (ecosystem === "maven") {
    if (fileName === "ivy.xml") {
      for (const m of content.matchAll(/<dependency\b([^>]*)>/gi)) {
        const attrs = m[1] ?? "";
        const org = attrs.match(/\borg=["']([^"']+)["']/i)?.[1];
        const name = attrs.match(/\bname=["']([^"']+)["']/i)?.[1];
        const rev = attrs.match(/\brev=["']([^"']+)["']/i)?.[1];
        if (org && name) {
          deps.push({
            ecosystem: "maven",
            name: `${org.trim()}:${name.trim()}`,
            version: (rev || "latest").trim(),
          });
        }
      }
      return deps;
    }
    for (const inner of extractBetweenMarkers(content, "<dependency>", "</dependency>", true)) {
      const g = inner.match(/<groupId>\s*([^<\s]+)\s*<\/groupId>/i)?.[1];
      const a = inner.match(/<artifactId>\s*([^<\s]+)\s*<\/artifactId>/i)?.[1];
      const v = inner.match(/<version>\s*([^<\s]+)\s*<\/version>/i)?.[1];
      if (g && a) {
        deps.push({ ecosystem: "maven", name: `${g}:${a}`, version: v || "latest" });
      }
    }
    return deps;
  }

  if (ecosystem === "gradle") {
    if (fileName === "libs.versions.toml") {
      parseGradleCatalogContent(content, deps);
      return deps;
    }
    for (const m of content.matchAll(
      /\b(?:implementation|api|testImplementation|compileOnly|runtimeOnly)(?:[ \t]*\([ \t]*|[ \t]+)["']([^"':\s]+):([^"':\s]+)(?::([^"'\s]+))?["']/g,
    )) {
      if (m[1] && m[2]) {
        deps.push({
          ecosystem: "gradle",
          name: `${m[1]}:${m[2]}`,
          version: m[3] || "latest",
        });
      }
    }
    const siblingCatalog = path.join(path.dirname(manifestPath), "gradle", "libs.versions.toml");
    if (fs.existsSync(siblingCatalog)) {
      parseGradleCatalogContent(fs.readFileSync(siblingCatalog, "utf-8"), deps);
    }
    return deps;
  }

  if (ecosystem === "sbt") {
    for (const m of content.matchAll(
      /["']([^"']+)["']\s*%{1,2}\s*["']([^"']+)["']\s*%\s*["']([^"']+)["']/g,
    )) {
      if (m[1] && m[2]) {
        deps.push({ ecosystem: "sbt", name: `${m[1]}:${m[2]}`, version: m[3] || "latest" });
      }
    }
    return deps;
  }

  if (ecosystem === "hex") {
    for (const m of content.matchAll(/\{:([a-zA-Z0-9_]+),\s*["']([^"']+)["']/g)) {
      if (m[1]) {
        deps.push({
          ecosystem: "hex",
          name: m[1],
          version: m[2]?.replace(/^[~>=<\s]+/, "").trim() || "latest",
        });
      }
    }
    return deps;
  }

  if (ecosystem === "gleam") {
    let inDependencies = false;
    for (const raw of content.split(/\r?\n/)) {
      const line = raw.trim();
      if (line.startsWith("[")) {
        inDependencies = /^\[\s*(?:dependencies|dev[-_]dependencies)\s*\]\s*(?:#.*)?$/.test(line);
        continue;
      }
      if (!inDependencies) continue;
      // Registry requirements are strings. Local and Git dependencies use tables.
      const match = line.match(
        /^(?:"([\w]+)"|'([\w]+)'|([\w]+))\s*=\s*(?:"([^"]+)"|'([^']+)')\s*(?:#.*)?$/,
      );
      const name = match?.[1] ?? match?.[2] ?? match?.[3];
      const version = match?.[4] ?? match?.[5];
      if (name && version) deps.push({ ecosystem: "gleam", name, version });
    }
    return deps;
  }

  if (ecosystem === "rebar3") {
    const hdr = content.match(/\{deps\s*,\s*\[/);
    let body = content;
    if (hdr && hdr.index !== undefined) {
      const openIdx = hdr.index + hdr[0].length - 1;
      const closeIdx = findBalancedDelimiterEnd(content, openIdx, "[", "]");
      if (closeIdx !== -1) {
        body = content.slice(openIdx + 1, closeIdx);
      }
    }
    for (const m of body.matchAll(/\{([a-zA-Z0-9_]+),\s*["']([^"']+)["']\}/g)) {
      if (m[1]) {
        deps.push({ ecosystem: "rebar3", name: m[1], version: m[2]?.trim() || "latest" });
      }
    }
    return deps;
  }

  if (ecosystem === "swift") {
    for (const m of content.matchAll(
      /\.package\(\s*url:\s*["']([^"']+)["'](?:\s*,\s*(?:from|exact)\s*:\s*["']([^"']+)["'])?/g,
    )) {
      if (m[1]) {
        const canonical = m[1].replace(/^https?:\/\//i, "").replace(/\.git$/i, "");
        deps.push({
          ecosystem: "swift",
          name: canonical,
          version: m[2]?.trim() || "latest",
        });
      }
    }
    return deps;
  }

  if (ecosystem === "cocoapods") {
    for (const rawLine of content.split(/\r?\n/)) {
      const m = rawLine.trim().match(/^pod\s+["']([^"']+)["'](?:\s*,\s*["']([^"']+)["'])?/);
      if (m?.[1]) {
        deps.push({
          ecosystem: "cocoapods",
          name: m[1],
          version: m[2]?.replace(/^[~>=<\s]+/, "").trim() || "latest",
        });
      }
    }
    return deps;
  }

  if (ecosystem === "carthage") {
    for (const rawLine of content.split(/\r?\n/)) {
      const m = rawLine
        .trim()
        .match(/^(?:github|git|binary)\s+["']([^"']+)["'](?:\s+(?:~>|==|>=)\s*([^\s#]+))?/);
      if (m?.[1]) {
        deps.push({
          ecosystem: "carthage",
          name: m[1],
          version: m[2]?.trim() || "latest",
        });
      }
    }
    return deps;
  }

  return deps;
}

function extractCppJuliaDependencies(
  manifestPath: string,
  content: string,
  ecosystem: string,
): Array<{ ecosystem: string; name: string; version: string }> {
  const results: Array<{ ecosystem: string; name: string; version: string }> = [];
  const lowerPath = manifestPath.toLowerCase();

  if (ecosystem === "conan") {
    if (lowerPath.endsWith(".txt")) {
      let inRequires = false;
      for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#")) continue;
        if (line.startsWith("[")) {
          inRequires = line === "[requires]" || line === "[tool_requires]";
          continue;
        }
        if (inRequires) {
          const ref = line.split("@")[0]?.trim() ?? "";
          const slashIdx = ref.indexOf("/");
          if (slashIdx > 0) {
            const name = ref.slice(0, slashIdx).trim();
            const version = ref.slice(slashIdx + 1).trim() || "*";
            if (name) results.push({ ecosystem, name, version });
          }
        }
      }
    } else if (lowerPath.endsWith(".py")) {
      const matches = content.matchAll(/["']([A-Za-z0-9_.+-]+)\/([^"'@\s]+)(?:@[^"']*)?["']/g);
      for (const m of matches) {
        if (m[1] && m[2]) {
          results.push({ ecosystem, name: m[1], version: m[2] });
        }
      }
    }
    return results;
  }

  if (ecosystem === "vcpkg") {
    try {
      const parsed = JSON.parse(content) as {
        dependencies?: Array<string | { name?: string; "version>="?: string }>;
      };
      for (const dep of parsed.dependencies ?? []) {
        if (typeof dep === "string") {
          if (dep.trim()) results.push({ ecosystem, name: dep.trim(), version: "*" });
        } else if (
          dep &&
          typeof dep === "object" &&
          typeof dep.name === "string" &&
          dep.name.trim()
        ) {
          results.push({
            ecosystem,
            name: dep.name.trim(),
            version: dep["version>="]?.trim() || "*",
          });
        }
      }
    } catch {
      // Ignore malformed vcpkg.json during lockfile hashing
    }
    return results;
  }

  if (ecosystem === "clib") {
    try {
      const parsed = JSON.parse(content) as {
        dependencies?: Record<string, string>;
        development?: Record<string, string>;
      };
      for (const section of [parsed.dependencies, parsed.development]) {
        if (!section) continue;
        for (const [name, ver] of Object.entries(section)) {
          if (name.trim()) {
            results.push({ ecosystem, name: name.trim(), version: String(ver || "*").trim() });
          }
        }
      }
    } catch {
      // Ignore malformed clib.json
    }
    return results;
  }

  if (ecosystem === "meson") {
    const seen = new Set<string>();
    const matches = content.matchAll(/\b(?:dependency|subproject)\(\s*["']([^"']+)["']/g);
    for (const m of matches) {
      const name = m[1]?.trim();
      if (name && !seen.has(name)) {
        seen.add(name);
        results.push({ ecosystem, name, version: "*" });
      }
    }
    return results;
  }

  // Julia Project.toml: parse [deps] UUID entries and optional [compat] version constraints
  const compatVersions = new Map<string, string>();
  let section = "";
  const depNames: string[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const secMatch = line.match(/^\[([^\]]+)\]$/);
    if (secMatch) {
      section = secMatch[1]?.trim() ?? "";
      continue;
    }
    if (section === "deps") {
      const kv = line.match(/^([A-Za-z0-9_]+)\s*=\s*"([^"]+)"/);
      if (kv?.[1]) depNames.push(kv[1]);
    } else if (section === "compat") {
      const kv = line.match(/^([A-Za-z0-9_]+)\s*=\s*"([^"]+)"/);
      if (kv?.[1] && kv[2]) compatVersions.set(kv[1], kv[2].trim());
    }
  }
  for (const name of depNames) {
    results.push({ ecosystem, name, version: compatVersions.get(name) ?? "*" });
  }
  return results;
}
