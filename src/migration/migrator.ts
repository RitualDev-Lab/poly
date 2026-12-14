import fs from "node:fs";
import path from "node:path";
import type { Ecosystem } from "../types.js";
import { POLY_VERSION } from "../version.js";
import { resolveWorkspaceMembers } from "../workspace/config.js";
import { writeCompositeLockfile } from "../workspace/lockfile.js";

export interface MigrationPlanMember {
  path: string;
  ecosystem: Ecosystem;
  detectedTool: string;
  manifest: string;
  lockfile?: string;
  legacyCommands: string[];
  polyCommands: string[];
}

export interface MigrationReport {
  schemaVersion: string;
  toolVersion: string;
  generatedAt: string;
  workspaceDir: string;
  wroteFiles: string[];
  suggestedPolyToml: string;
  members: MigrationPlanMember[];
  summary: {
    totalMembers: number;
    ecosystems: Ecosystem[];
    legacyTools: string[];
  };
}

function inferToolAndMappings(
  ecosystem: Ecosystem,
  dir: string,
  manifest: string,
  lockfile?: string,
): { tool: string; legacy: string[]; poly: string[] } {
  if (ecosystem === "npm") {
    if (lockfile === "pnpm-lock.yaml" || fs.existsSync(path.join(dir, "pnpm-lock.yaml"))) {
      return {
        tool: "pnpm",
        legacy: ["pnpm install --frozen-lockfile", "pnpm audit", "pnpm outdated"],
        poly: ["poly install --frozen", "poly check --frozen", "poly outdated"],
      };
    }
    if (lockfile === "yarn.lock" || fs.existsSync(path.join(dir, "yarn.lock"))) {
      return {
        tool: "yarn",
        legacy: ["yarn install --frozen-lockfile", "yarn npm audit"],
        poly: ["poly install --frozen", "poly check --frozen"],
      };
    }
    return {
      tool: "npm",
      legacy: ["npm ci", "npm audit --audit-level=high", "npm outdated"],
      poly: ["poly install --frozen", "poly check --frozen", "poly outdated"],
    };
  }

  if (ecosystem === "pypi") {
    if (lockfile === "uv.lock" || fs.existsSync(path.join(dir, "uv.lock"))) {
      return {
        tool: "uv",
        legacy: ["uv sync --frozen", "uv pip list --outdated"],
        poly: ["poly install --frozen", "poly check --frozen", "poly outdated"],
      };
    }
    if (
      lockfile === "poetry.lock" ||
      fs.existsSync(path.join(dir, "poetry.lock")) ||
      (manifest === "pyproject.toml" &&
        fs.existsSync(path.join(dir, "pyproject.toml")) &&
        fs.readFileSync(path.join(dir, "pyproject.toml"), "utf-8").includes("[tool.poetry]"))
    ) {
      return {
        tool: "poetry",
        legacy: ["poetry install --check", "poetry update --dry-run"],
        poly: ["poly install --frozen", "poly check --frozen", "poly upgrade"],
      };
    }
    return {
      tool: "pip",
      legacy: ["pip install -r requirements.txt", "pip-audit"],
      poly: ["poly install --frozen", "poly check --frozen"],
    };
  }

  if (ecosystem === "cargo") {
    return {
      tool: "cargo",
      legacy: ["cargo fetch --locked", "cargo audit"],
      poly: ["poly install --frozen", "poly check --frozen"],
    };
  }

  if (ecosystem === "go") {
    return {
      tool: "go",
      legacy: ["go mod download", "govulncheck ./..."],
      poly: ["poly install --frozen", "poly check --frozen"],
    };
  }

  return {
    tool: String(ecosystem),
    legacy: [`${ecosystem} install`],
    poly: ["poly install --frozen", "poly check"],
  };
}

export function buildMigrationReport(
  workspaceDir: string,
  options: { write?: boolean; force?: boolean } = {},
): MigrationReport {
  const rootDir = path.resolve(workspaceDir);
  const members = resolveWorkspaceMembers(rootDir);
  const planMembers: MigrationPlanMember[] = members.map((m) => {
    const inferred = inferToolAndMappings(
      m.context.ecosystem,
      m.absoluteDir,
      m.context.manifestFile,
      m.context.lockfile,
    );
    return {
      path: m.relativeDir,
      ecosystem: m.context.ecosystem,
      detectedTool: inferred.tool,
      manifest: m.context.manifestFile,
      lockfile: m.context.lockfile,
      legacyCommands: inferred.legacy,
      polyCommands: inferred.poly,
    };
  });

  const uniqueMemberPaths = Array.from(new Set(planMembers.map((m) => m.path))).sort();
  const hasNode = planMembers.some((m) => m.ecosystem === "npm");
  const hasPython = planMembers.some((m) => m.ecosystem === "pypi");
  const nodeTool = planMembers.find((m) => m.ecosystem === "npm")?.detectedTool;
  const pyTool = planMembers.find((m) => m.ecosystem === "pypi")?.detectedTool;

  const tomlLines = [
    `name = "${path.basename(rootDir)}"`,
    `version = "0.1.0"`,
    "",
    "[workspace]",
    `members = [${uniqueMemberPaths.map((p) => `"${p}"`).join(", ")}]`,
    "",
    "[engines]",
  ];
  if (hasNode && nodeTool) tomlLines.push(`node = "${nodeTool}"`);
  if (hasPython && pyTool) tomlLines.push(`python = "${pyTool}"`);
  tomlLines.push(
    "concurrency = 4",
    "",
    "[security]",
    "quarantine_hours = 24",
    'quarantine_action = "rollback"',
    "",
  );
  const suggestedPolyToml = tomlLines.join("\n");

  const wroteFiles: string[] = [];
  if (options.write) {
    const polyTomlPath = path.join(rootDir, "poly.toml");
    if (!fs.existsSync(polyTomlPath) || options.force) {
      fs.writeFileSync(polyTomlPath, suggestedPolyToml, "utf-8");
      wroteFiles.push("poly.toml");
    }
    writeCompositeLockfile(rootDir);
    wroteFiles.push("poly.lock");
  }

  return {
    schemaVersion: "1.0.0",
    toolVersion: POLY_VERSION,
    generatedAt: new Date().toISOString(),
    workspaceDir: rootDir,
    wroteFiles,
    suggestedPolyToml,
    members: planMembers,
    summary: {
      totalMembers: planMembers.length,
      ecosystems: Array.from(new Set(planMembers.map((m) => m.ecosystem))).sort(),
      legacyTools: Array.from(new Set(planMembers.map((m) => m.detectedTool))).sort(),
    },
  };
}

export function formatMigrationMarkdown(report: MigrationReport): string {
  const lines = [
    "# Poly Migration Report",
    "",
    `- **Generated By:** \`poly v${report.toolVersion}\``,
    `- **Generated At:** \`${report.generatedAt}\``,
    `- **Detected Ecosystems:** ${report.summary.ecosystems.map((e) => `\`${e}\``).join(", ") || "None"}`,
    `- **Detected Package Managers:** ${report.summary.legacyTools.map((t) => `\`${t}\``).join(", ") || "None"}`,
    "",
    "## Workspace Mapping",
    "",
    "| Member | Ecosystem | Current Tool | Lockfile | Legacy Commands | Poly Equivalent |",
    "| :--- | :--- | :--- | :--- | :--- | :--- |",
    ...report.members.map(
      (m) =>
        `| \`${m.path}\` | \`${m.ecosystem}\` | \`${m.detectedTool}\` | ${m.lockfile ? `\`${m.lockfile}\`` : "_none_"} | ${m.legacyCommands.map((c) => `\`${c}\``).join(", ")} | ${m.polyCommands.map((c) => `\`${c}\``).join(", ")} |`,
    ),
    "",
    "## Suggested `poly.toml`",
    "",
    "```toml",
    report.suggestedPolyToml.trimEnd(),
    "```",
    "",
    "## Next Verification Step",
    "",
    "```bash",
    "poly check --frozen --output poly-report.json",
    "```",
    "",
  ];
  return lines.join("\n");
}
