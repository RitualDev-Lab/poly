import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parsePackageSpec } from "../purl/parser.js";
import { evaluateSandboxGate } from "../sandbox/index.js";
import type { SandboxScanResult } from "../sandbox/types.js";
import type { Ecosystem, PackageSpec } from "../types.js";
import { SupplyChainFirewall } from "./firewall.js";
import type { FirewallEvaluation, FirewallOptions } from "./types.js";

export interface ParsedInstallPackage {
  ecosystem: Ecosystem;
  rawPackage: string;
  spec: PackageSpec;
  segment: string;
}

export interface PackageProtectCheck {
  package: string;
  ecosystem: Ecosystem;
  allowed: boolean;
  blockedByQuarantine: boolean;
  blockedBySandbox: boolean;
  ageHours?: number;
  quarantineHours?: number;
  code?: string;
  reason?: string;
  remediation: string;
}

export interface InstallCommandEvaluation {
  intercepted: boolean;
  blocked: boolean;
  command: string;
  checks: PackageProtectCheck[];
  blockMessage?: string;
}

export interface PreToolUseHookResult {
  decision: "allow" | "block";
  exitCode: 0 | 2;
  message?: string;
  evaluation?: InstallCommandEvaluation;
}

export interface ProtectInstallOptions {
  cwd?: string;
  global?: boolean;
  claude?: boolean;
  cursor?: boolean;
  installShims?: boolean;
  dryRun?: boolean;
  hookCommand?: string;
}

export interface ProtectInstallResult {
  filesModified: string[];
  shimsCreated: string[];
  shimDir?: string;
  hookCommand: string;
  dryRun: boolean;
}

const FLAGS_WITH_VALUE = new Set([
  "-r",
  "--requirement",
  "-c",
  "--constraint",
  "-e",
  "--editable",
  "--registry",
  "-i",
  "--index-url",
  "--extra-index-url",
  "-t",
  "--target",
  "--prefix",
  "--workspace",
  "-w",
  "--features",
]);

/**
 * Extracts raw `npm`/`pnpm`/`yarn`/`bun`/`pip`/`uv`/`poetry`/`cargo`/`go` install package targets
 * from a shell command string.
 */
export function parsePackageInstallCommand(commandStr: string): ParsedInstallPackage[] {
  const results: ParsedInstallPackage[] = [];
  if (!commandStr?.trim()) return results;

  const segments = commandStr
    .split(/(?:&&|\|\||;|\n|\|)/)
    .map((s) => s.trim())
    .filter(Boolean);

  for (const segment of segments) {
    const tokens = segment.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g);
    if (!tokens || tokens.length === 0) continue;

    let idx = 0;
    // Strip leading env assignments (FOO=bar) and wrappers (npx, python -m)
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
      idx++;
    }
    if (tokens[idx] === "env" || tokens[idx] === "sudo") {
      idx++;
    }
    if (
      (tokens[idx] === "python" || tokens[idx] === "python3") &&
      tokens[idx + 1] === "-m" &&
      tokens[idx + 2]
    ) {
      idx += 2;
    }

    const bin = path.basename((tokens[idx] || "").toLowerCase()).replace(/\.(cmd|exe|bat)$/, "");
    const sub1 = (tokens[idx + 1] || "").toLowerCase();
    const sub2 = (tokens[idx + 2] || "").toLowerCase();

    let ecosystem: Ecosystem | null = null;
    let argStart = idx + 2;

    if (bin === "npm" && (sub1 === "install" || sub1 === "i" || sub1 === "add")) {
      ecosystem = "npm";
    } else if (
      (bin === "pnpm" || bin === "yarn" || bin === "bun") &&
      (sub1 === "add" || sub1 === "install" || sub1 === "i")
    ) {
      ecosystem = "npm";
    } else if ((bin === "pip" || bin === "pip3") && sub1 === "install") {
      ecosystem = "pypi";
    } else if (bin === "uv" && sub1 === "pip" && sub2 === "install") {
      ecosystem = "pypi";
      argStart = idx + 3;
    } else if ((bin === "uv" || bin === "poetry") && sub1 === "add") {
      ecosystem = "pypi";
    } else if (bin === "cargo" && (sub1 === "add" || sub1 === "install")) {
      ecosystem = "cargo";
    } else if (bin === "go" && sub1 === "get") {
      ecosystem = "go";
    }

    if (!ecosystem) continue;

    for (let i = argStart; i < tokens.length; i++) {
      const tok = tokens[i].replace(/^["']|["']$/g, "");
      if (!tok || tok === "--") continue;
      if (tok.startsWith("-")) {
        if (!tok.includes("=") && FLAGS_WITH_VALUE.has(tok)) {
          i++;
        }
        continue;
      }
      if (tok.startsWith("./") || tok.startsWith("/") || tok.startsWith(".\\") || tok === ".") {
        continue;
      }

      const qualified = tok.includes(":") ? tok : `${ecosystem}:${tok}`;
      const spec = parsePackageSpec(qualified);
      results.push({
        ecosystem,
        rawPackage: tok,
        spec,
        segment,
      });
    }
  }

  return results;
}

export interface EvaluateInstallOptions extends FirewallOptions {
  allowScripts?: string[];
  firewallEvaluator?: (pkg: PackageSpec, opts?: FirewallOptions) => Promise<FirewallEvaluation>;
  sandboxEvaluator?: (pkg: PackageSpec) => Promise<SandboxScanResult>;
}

/**
 * Evaluates a raw shell install command against poly's 24h quarantine firewall and install-script sandbox.
 */
export async function evaluateInstallCommand(
  commandStr: string,
  options: EvaluateInstallOptions = {},
): Promise<InstallCommandEvaluation> {
  const parsedPkgs = parsePackageInstallCommand(commandStr);
  if (parsedPkgs.length === 0) {
    return {
      intercepted: false,
      blocked: false,
      command: commandStr,
      checks: [],
    };
  }

  const firewall = new SupplyChainFirewall();
  const checks: PackageProtectCheck[] = [];

  for (const item of parsedPkgs) {
    const fwEval = options.firewallEvaluator
      ? await options.firewallEvaluator(item.spec, options)
      : await firewall.evaluate(item.spec, {
          cwd: options.cwd,
          quarantineHours: options.quarantineHours ?? 24,
          quarantineAction: options.quarantineAction ?? "block",
          allowUntested: options.allowUntested,
          airGapped: options.airGapped,
          failClosed: options.failClosed,
        });

    const sandboxScan = options.sandboxEvaluator
      ? await options.sandboxEvaluator(item.spec)
      : await evaluateSandboxGate(item.spec, {
          enabled: true,
          allowScripts: options.allowScripts,
        });

    const blockedByQuarantine =
      Boolean(fwEval.quarantined) ||
      fwEval.blockCode === "QUARANTINE_VIOLATION" ||
      (fwEval.ageHours !== undefined &&
        fwEval.quarantineHours !== undefined &&
        fwEval.ageHours < fwEval.quarantineHours &&
        !options.allowUntested);
    const blockedByLicense = fwEval.blocked && !blockedByQuarantine;
    const blockedBySandbox = !sandboxScan.safe || sandboxScan.blocked;
    const allowed = !blockedByQuarantine && !blockedByLicense && !blockedBySandbox;

    let reason: string | undefined;
    let code: string | undefined;
    if (blockedByQuarantine) {
      code = "QUARANTINE_VIOLATION";
      const ageText = fwEval.ageHours !== undefined ? ` (${fwEval.ageHours.toFixed(1)}h old)` : "";
      reason =
        fwEval.blockReason ||
        fwEval.rollbackReason ||
        `Package '${fwEval.package}@${fwEval.effectiveVersion}'${ageText} is within the ${fwEval.quarantineHours ?? 24}h quarantine cooldown window.`;
    } else if (blockedBySandbox) {
      code = "UNSAFE_INSTALL_SCRIPT";
      reason =
        sandboxScan.details ||
        `Package '${item.spec.name}' contains risky install/lifecycle scripts.`;
    } else if (blockedByLicense) {
      code = fwEval.blockCode || "POLICY_BLOCK";
      reason = fwEval.blockReason || `Blocked by supply-chain policy (${fwEval.license}).`;
    }

    checks.push({
      package: item.rawPackage,
      ecosystem: item.ecosystem,
      allowed,
      blockedByQuarantine,
      blockedBySandbox,
      ageHours: fwEval.ageHours,
      quarantineHours: fwEval.quarantineHours,
      code,
      reason,
      remediation: `Use 'poly add ${item.ecosystem}:${item.rawPackage}' for quarantined, sandboxed installation.`,
    });
  }

  const failedChecks = checks.filter((c) => !c.allowed);
  const blocked = failedChecks.length > 0;
  const blockMessage = blocked
    ? `Blocked by poly protect: ${failedChecks.map((c) => `${c.package} [${c.code}]: ${c.reason}`).join(" | ")}. Remediation: ${failedChecks[0].remediation}`
    : undefined;

  return {
    intercepted: true,
    blocked,
    command: commandStr,
    checks,
    blockMessage,
  };
}

const SHELL_TOOL_NAMES = new Set([
  "bash",
  "run_command",
  "shell",
  "terminal",
  "execute_command",
  "run_terminal_cmd",
]);

/**
 * Evaluates a Claude Code / Cursor PreToolUse JSON payload (or raw shell command) and returns exitCode 2 if blocked.
 */
export async function handlePreToolUseHookPayload(
  rawPayload: string,
  options: EvaluateInstallOptions = {},
): Promise<PreToolUseHookResult> {
  let commandText = "";
  const trimmed = rawPayload.trim();

  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as {
        tool_name?: string;
        toolName?: string;
        tool_input?: { command?: string; CommandLine?: string; cmd?: string };
        command?: string;
      };
      const toolName = (parsed.tool_name || parsed.toolName || "").toLowerCase();
      if (toolName && !SHELL_TOOL_NAMES.has(toolName)) {
        return { decision: "allow", exitCode: 0 };
      }
      commandText =
        parsed.tool_input?.command ||
        parsed.tool_input?.CommandLine ||
        parsed.tool_input?.cmd ||
        parsed.command ||
        "";
    } catch {
      commandText = trimmed;
    }
  } else {
    commandText = trimmed;
  }

  if (!commandText) {
    return { decision: "allow", exitCode: 0 };
  }

  const evaluation = await evaluateInstallCommand(commandText, options);
  if (evaluation.blocked) {
    return {
      decision: "block",
      exitCode: 2,
      message: evaluation.blockMessage,
      evaluation,
    };
  }

  return {
    decision: "allow",
    exitCode: 0,
    evaluation,
  };
}

function readJsonOrEmpty(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf-8"));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * Installs Claude Code & Cursor PreToolUse hooks and optional shell shims enforcing poly's 24h quarantine gate.
 */
export function installPolyProtection(options: ProtectInstallOptions = {}): ProtectInstallResult {
  const cwd = options.cwd || process.cwd();
  const baseDir = options.global ? os.homedir() : cwd;
  const installClaude = options.claude ?? true;
  const installCursor = options.cursor ?? true;
  const hookCommand = options.hookCommand || "npx -y @ritualdev-lab/poly protect --check-hook";
  const dryRun = Boolean(options.dryRun);

  const filesModified: string[] = [];
  const shimsCreated: string[] = [];

  if (installClaude) {
    const claudeSettingsPath = path.join(baseDir, ".claude", "settings.json");
    const settings = readJsonOrEmpty(claudeSettingsPath);
    const hooks = (
      settings.hooks && typeof settings.hooks === "object" ? settings.hooks : {}
    ) as Record<string, unknown[]>;
    const preToolUse = Array.isArray(hooks.PreToolUse) ? [...hooks.PreToolUse] : [];

    const alreadyConfigured = preToolUse.some((entry: unknown) =>
      JSON.stringify(entry).includes("poly protect"),
    );
    if (!alreadyConfigured) {
      preToolUse.push({
        matcher: "Bash",
        hooks: [{ type: "command", command: hookCommand }],
      });
    }
    hooks.PreToolUse = preToolUse;
    settings.hooks = hooks;

    filesModified.push(claudeSettingsPath);
    if (!dryRun) {
      fs.mkdirSync(path.dirname(claudeSettingsPath), { recursive: true });
      fs.writeFileSync(claudeSettingsPath, `${JSON.stringify(settings, null, 2)}\n`, "utf-8");
    }
  }

  if (installCursor) {
    const cursorHooksPath = path.join(baseDir, ".cursor", "hooks.json");
    const cursorCfg = readJsonOrEmpty(cursorHooksPath);
    const version = typeof cursorCfg.version === "number" ? cursorCfg.version : 1;
    const hooksObj = (
      cursorCfg.hooks && typeof cursorCfg.hooks === "object" ? cursorCfg.hooks : {}
    ) as Record<string, unknown[]>;
    const beforeShell = Array.isArray(hooksObj.beforeShellExecution)
      ? [...hooksObj.beforeShellExecution]
      : [];

    if (!beforeShell.some((entry: unknown) => JSON.stringify(entry).includes("poly protect"))) {
      beforeShell.push({ command: hookCommand });
    }
    hooksObj.beforeShellExecution = beforeShell;

    const nextCursor = { ...cursorCfg, version, hooks: hooksObj };
    filesModified.push(cursorHooksPath);
    if (!dryRun) {
      fs.mkdirSync(path.dirname(cursorHooksPath), { recursive: true });
      fs.writeFileSync(cursorHooksPath, `${JSON.stringify(nextCursor, null, 2)}\n`, "utf-8");
    }
  }

  let shimDir: string | undefined;
  if (options.installShims) {
    shimDir = path.join(baseDir, ".poly", "shims");
    const shimmedTools = ["npm", "pip", "cargo"];
    if (!dryRun) {
      fs.mkdirSync(shimDir, { recursive: true });
    }
    for (const tool of shimmedTools) {
      const shPath = path.join(shimDir, tool);
      const cmdPath = path.join(shimDir, `${tool}.cmd`);
      const shBody = `#!/usr/bin/env sh\nnpx -y @ritualdev-lab/poly protect --check-hook --command "${tool} $*" || exit 2\n`;
      const cmdBody = `@echo off\r\nnpx -y @ritualdev-lab/poly protect --check-hook --command "${tool} %*" || exit /b 2\r\n`;
      shimsCreated.push(shPath, cmdPath);
      if (!dryRun) {
        fs.writeFileSync(shPath, shBody, { mode: 0o755, encoding: "utf-8" });
        fs.writeFileSync(cmdPath, cmdBody, "utf-8");
      }
    }
  }

  return {
    filesModified,
    shimsCreated,
    shimDir,
    hookCommand,
    dryRun,
  };
}
