import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  type CacheStorageAdapter,
  computeMemberSourceHash,
  computeTaskCacheKey,
  PolyCacheManager,
} from "../cache/index.js";
import { engineRegistry } from "../engines/registry.js";
import type { Ecosystem } from "../types.js";
import {
  type AffectedResult,
  buildWorkspaceDependencyGraph,
  resolveAffectedMembers,
} from "./affected.js";
import { loadWorkspaceConfig, type ResolvedMember, resolveWorkspaceMembers } from "./config.js";

export const DEV_COLORS = [
  "\x1b[1;36m", // Bright Cyan
  "\x1b[1;35m", // Bright Magenta
  "\x1b[1;33m", // Bright Yellow
  "\x1b[1;32m", // Bright Green
  "\x1b[1;34m", // Bright Blue
  "\x1b[1;38;5;208m", // Vibrant Orange
  "\x1b[1;38;5;213m", // Vibrant Pink
  "\x1b[1;38;5;153m", // Soft Sky Blue
];

export interface TaskRunResult {
  member: string;
  command: string;
  exitCode: number;
  cached?: boolean;
  cacheKey?: string;
  durationMs?: number;
  storageBackend?: "local" | "s3" | "r2" | "remote";
}

export interface ActiveDevProcess {
  label: string;
  command: string;
  pid?: number;
  child: ChildProcess;
}

export interface DevServiceTarget {
  label: string;
  cwd: string;
  command: string;
  args: string[];
  ecosystem: string;
}

export interface TaskRunOptions {
  filter?: string;
  silent?: boolean;
  affected?: boolean;
  base?: string;
  changedFiles?: string[];
  cache?: boolean;
  cacheAdapter?: CacheStorageAdapter;
  outputs?: string[];
}

export interface DevTargetOptions {
  filter?: string;
  affected?: boolean;
  base?: string;
  changedFiles?: string[];
}

export interface DevMatrixOptions extends DevTargetOptions {
  session?: DevMatrixSession;
  attachSignalHandler?: boolean;
}

/**
 * Gracefully terminates a process tree across Windows (taskkill) and POSIX (SIGTERM).
 */
export function terminateProcessTree(pid: number): Promise<void> {
  return new Promise((resolve) => {
    if (!Number.isInteger(pid) || pid <= 0) return resolve();
    if (process.platform === "win32") {
      const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        shell: false,
        windowsHide: true,
      });
      killer.on("close", () => resolve());
      killer.on("error", () => resolve());
    } else {
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        try {
          process.kill(pid, "SIGTERM");
        } catch {
          // Process already exited
        }
      }
      resolve();
    }
  });
}

/**
 * Finds a matching workspace member using flexible lookup (exact, basename, suffix, package name).
 */
export function findMatchingMember(
  members: ResolvedMember[],
  targetService: string,
): ResolvedMember | undefined {
  // 1. Exact relativeDir match (e.g. "apps/web")
  let match = members.find((m) => m.relativeDir === targetService);
  if (match) return match;

  // 2. Basename match (e.g. "web" matches "apps/web" or "packages/web")
  match = members.find((m) => path.basename(m.relativeDir) === targetService);
  if (match) return match;

  // 3. Suffix match (e.g. ends with "/web" or "\web")
  match = members.find(
    (m) =>
      m.relativeDir.endsWith(`/${targetService}`) || m.relativeDir.endsWith(`\\${targetService}`),
  );
  if (match) return match;

  // 4. Manifest package name match (e.g. package.json "name": "web")
  for (const m of members) {
    const manifestPath = path.join(m.absoluteDir, m.context.manifestFile);
    if (fs.existsSync(manifestPath)) {
      try {
        if (manifestPath.endsWith(".json")) {
          const json = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
          if (json.name === targetService) return m;
        }
      } catch {
        // Ignore
      }
    }
  }

  return undefined;
}

/**
 * Manages active processes in a running dev matrix session and handles graceful shutdown.
 */
export class DevMatrixSession {
  private activeProcesses: ActiveDevProcess[] = [];
  private isTerminated = false;
  private signalRegistered = false;

  registerProcess(proc: ActiveDevProcess) {
    this.activeProcesses.push(proc);
  }

  getActiveProcesses(): ActiveDevProcess[] {
    return [...this.activeProcesses];
  }

  setupGracefulShutdown(onShutdownComplete?: () => void) {
    if (this.signalRegistered) return;
    this.signalRegistered = true;

    const handler = async () => {
      if (this.isTerminated) return;
      this.isTerminated = true;
      console.log(
        "\n\x1b[1;33m⚡ [poly] Shutting down dev matrix... Terminating all services gracefully.\x1b[0m",
      );

      await this.terminateAll();
      console.log("\x1b[32m✔ All services stopped cleanly.\x1b[0m\n");
      if (onShutdownComplete) {
        onShutdownComplete();
      } else {
        process.exit(0);
      }
    };

    process.once("SIGINT", handler);
    process.once("SIGTERM", handler);
  }

  async terminateAll(): Promise<void> {
    const kills = this.activeProcesses.map(async (p) => {
      if (p.pid) {
        await terminateProcessTree(p.pid);
      }
    });
    await Promise.all(kills);
    this.activeProcesses = [];
  }
}

export class WorkspaceRunner {
  /**
   * Resolves service targets for cross-service parallel execution.
   */
  resolveDevTargets(workspaceDir: string, options?: DevTargetOptions): DevServiceTarget[] {
    const config = loadWorkspaceConfig(workspaceDir);
    let members = resolveWorkspaceMembers(workspaceDir);
    const targets: DevServiceTarget[] = [];

    if (options?.affected) {
      const affectedInfo = resolveAffectedMembers(workspaceDir, {
        baseRef: options.base,
        changedFiles: options.changedFiles,
        filter: options.filter,
      });
      members = affectedInfo.affectedMembers;
    }

    // 1. Check for configured dev task/script in poly.toml ([scripts.dev] or [tasks.dev])
    const devDef = config?.scripts?.dev || config?.tasks?.dev;

    if (typeof devDef === "string") {
      targets.push({ label: ".", cwd: workspaceDir, command: devDef, args: [], ecosystem: "npm" });
      return targets;
    }

    if (devDef && typeof devDef === "object" && devDef.parallel) {
      for (const target of devDef.parallel) {
        const [targetService, targetScript] = target.split(":");
        const member = findMatchingMember(members, targetService);
        const scriptName = targetScript || "dev";

        if (member) {
          if (options?.filter && !member.relativeDir.includes(options.filter)) {
            continue;
          }
          const [cmd, args] = this.resolveScriptCommand(
            member.context.ecosystem,
            scriptName,
            member.absoluteDir,
            member.context.manifestFile,
          );
          targets.push({
            label: targetService,
            cwd: member.absoluteDir,
            command: cmd,
            args,
            ecosystem: member.context.ecosystem,
          });
        }
      }
      return targets;
    }

    // 2. Fallback: Auto-detect runnable dev services across all members
    const filter = options?.filter;
    const matchingMembers = filter
      ? members.filter((m) => m.relativeDir.includes(filter))
      : members;

    for (const m of matchingMembers) {
      const label = path.basename(m.relativeDir);
      const [cmd, args] = this.resolveScriptCommand(
        m.context.ecosystem,
        "dev",
        m.absoluteDir,
        m.context.manifestFile,
      );
      targets.push({
        label,
        cwd: m.absoluteDir,
        command: cmd,
        args,
        ecosystem: m.context.ecosystem,
      });
    }

    return targets;
  }

  /**
   * Runs the Cross-Service Dev Matrix in parallel with streaming colored prefixes and graceful SIGINT cleanup.
   */
  async runDevMatrix(workspaceDir: string, options?: DevMatrixOptions): Promise<TaskRunResult[]> {
    // Hydrate lazy engine adapters first so resolveDevTargets uses the real
    // resolveScriptCommand implementations, not descriptor stubs.
    await Promise.all(
      [...new Set(resolveWorkspaceMembers(workspaceDir).map((m) => m.context.ecosystem))].map(
        (ecosystem) => engineRegistry.ensureLoaded(ecosystem),
      ),
    );
    const targets = this.resolveDevTargets(workspaceDir, options);

    if (targets.length === 0) {
      if (options?.affected) {
        console.log(
          "\x1b[1;33m⚡ [poly]\x1b[0m Affected execution: 0 workspace members impacted by git changes.",
        );
        return [];
      }
      throw new Error("No runnable services found in workspace for dev matrix.");
    }

    const session = options?.session || new DevMatrixSession();
    if (options?.attachSignalHandler !== false) {
      session.setupGracefulShutdown();
    }

    // Render Matrix Banner
    const maxLabelLen = Math.max(...targets.map((t) => t.label.length), 6);
    console.log(
      "\n\x1b[1;36m╭────────────────────────────────────────────────────────────╮\x1b[0m",
    );
    console.log("\x1b[1;36m│  ⚡ Poly Cross-Service Dev Matrix                           │\x1b[0m");
    console.log("\x1b[1;36m├────────────────────────────────────────────────────────────┤\x1b[0m");
    targets.forEach((t, idx) => {
      const color = DEV_COLORS[idx % DEV_COLORS.length];
      const padded = t.label.padEnd(maxLabelLen);
      console.log(
        `\x1b[1;36m│\x1b[0m  ${color}▶ [${padded}]\x1b[0m \x1b[90m(${t.ecosystem})\x1b[0m $ ${t.command} ${t.args.join(" ")}`,
      );
    });
    console.log(
      "\x1b[1;36m╰────────────────────────────────────────────────────────────╯\x1b[0m\n",
    );

    const promises = targets.map((target, idx) => {
      const color = DEV_COLORS[idx % DEV_COLORS.length];
      return this.executeStreaming(
        target.cwd,
        target.label,
        target.command,
        target.args,
        color,
        maxLabelLen,
        session,
      );
    });

    return Promise.all(promises);
  }

  /**
   * Runs an orchestrated script or command across workspace members with incremental task caching.
   */
  async runTask(
    workspaceDir: string,
    taskName: string,
    options?: TaskRunOptions,
  ): Promise<TaskRunResult[]> {
    const config = loadWorkspaceConfig(workspaceDir);
    const allMembers = resolveWorkspaceMembers(workspaceDir);
    // Hydrate lazy engine adapters so script resolution uses the real
    // implementations (e.g. PyPI [tool.poly.scripts]) instead of stubs
    // that fall back to `python -m <script>`.
    await Promise.all(
      [...new Set(allMembers.map((m) => m.context.ecosystem))].map((ecosystem) =>
        engineRegistry.ensureLoaded(ecosystem),
      ),
    );
    let members = allMembers;
    let affectedInfo: AffectedResult | undefined;

    if (options?.affected) {
      affectedInfo = resolveAffectedMembers(workspaceDir, {
        baseRef: options.base,
        changedFiles: options.changedFiles,
        filter: options.filter,
      });

      if (affectedInfo.affectedMembers.length === 0) {
        if (!options.silent) {
          console.log(
            "\x1b[1;33m⚡ [poly]\x1b[0m Affected execution: 0 workspace members impacted by git changes. Skipping tasks.",
          );
        }
        return [];
      }

      if (!options.silent) {
        const skippedCount = affectedInfo.allMembers.length - affectedInfo.affectedMembers.length;
        console.log(
          `\x1b[1;36m⚡ [poly]\x1b[0m Affected execution: Running '\x1b[1m${taskName}\x1b[0m' on \x1b[1;32m${affectedInfo.affectedMembers.length}\x1b[0m affected project(s) (${skippedCount} skipped):`,
        );
        for (const m of affectedInfo.affectedMembers) {
          const reasons = affectedInfo.affectedReasons.get(m.relativeDir) || [];
          console.log(
            `  \x1b[32m✔\x1b[0m \x1b[1m${m.relativeDir}\x1b[0m \x1b[90m(${reasons[0] || "Modified"})\x1b[0m`,
          );
        }
        console.log("");
      }

      members = affectedInfo.affectedMembers;
    }

    // Resolve normalized execution targets (configured parallel group or all matching members)
    const targets: Array<{
      member: ResolvedMember;
      label: string;
      effectiveTask: string;
      cmd: string;
      args: string[];
    }> = [];

    const taskDef = config?.scripts?.[taskName] || config?.tasks?.[taskName];
    if (typeof taskDef === "string") {
      const [cmd, args] = this.resolveScriptCommand(
        "npm",
        taskName,
        workspaceDir,
        "poly.toml",
        taskDef,
      );
      const result = await this.executeStreaming(
        workspaceDir,
        ".",
        cmd,
        args,
        DEV_COLORS[0],
        6,
        undefined,
        options?.silent,
      );
      return [{ ...result, cached: false }];
    }
    if (taskDef && typeof taskDef === "object" && taskDef.parallel) {
      for (const target of taskDef.parallel) {
        const [targetService, subCmd] = target.split(":");
        const member = findMatchingMember(members, targetService);
        if (!member) continue;
        if (options?.filter && !member.relativeDir.includes(options.filter)) continue;
        const effectiveTask = subCmd ?? taskName;
        const [cmd, args] = this.resolveScriptCommand(
          member.context.ecosystem,
          effectiveTask,
          member.absoluteDir,
          member.context.manifestFile,
        );
        targets.push({ member, label: targetService, effectiveTask, cmd, args });
      }
    } else {
      const filter = options?.filter;
      const matchingMembers = filter
        ? members.filter((m) => m.relativeDir.includes(filter))
        : members;

      if (matchingMembers.length === 0) {
        if (options?.affected) return [];
        throw new Error(`No workspace members matched filter '${options?.filter ?? ""}'.`);
      }

      for (const m of matchingMembers) {
        const [cmd, args] = this.resolveScriptCommand(
          m.context.ecosystem,
          taskName,
          m.absoluteDir,
          m.context.manifestFile,
        );
        targets.push({ member: m, label: m.relativeDir, effectiveTask: taskName, cmd, args });
      }
    }

    if (targets.length === 0) {
      return [];
    }

    const useCache = options?.cache !== false;
    const cacheManager = useCache
      ? new PolyCacheManager(options?.cacheAdapter, { autoRemote: !options?.cacheAdapter })
      : undefined;

    const depGraph = useCache ? buildWorkspaceDependencyGraph(workspaceDir, allMembers) : undefined;
    const childSubdirs = new Set(
      allMembers.filter((m) => m.relativeDir !== ".").map((m) => m.relativeDir),
    );
    const memberHashes = new Map<string, string>();
    if (useCache) {
      for (const m of allMembers) {
        memberHashes.set(
          m.relativeDir,
          computeMemberSourceHash(m.absoluteDir, {
            excludeSubdirs: m.relativeDir === "." ? childSubdirs : undefined,
          }),
        );
      }
    }

    const maxLabelLen = Math.max(...targets.map((t) => t.label.length), 6);

    const promises = targets.map(async (target, idx) => {
      const color = DEV_COLORS[idx % DEV_COLORS.length];
      const commandStr = `${target.cmd} ${target.args.join(" ")}`.trim();

      if (!cacheManager) {
        const res = await this.executeStreaming(
          target.member.absoluteDir,
          target.label,
          target.cmd,
          target.args,
          color,
          maxLabelLen,
          undefined,
          options?.silent,
        );
        return { ...res, cached: false };
      }

      const taskKey = computeTaskCacheKey({
        workspaceDir,
        memberRelativeDir: target.member.relativeDir,
        memberAbsoluteDir: target.member.absoluteDir,
        ecosystem: target.member.context.ecosystem,
        taskName: target.effectiveTask,
        command: commandStr,
        depGraph,
        memberHashes,
        excludeSubdirs: target.member.relativeDir === "." ? childSubdirs : undefined,
      });

      const restoreStart = performance.now();
      try {
        const cached = await cacheManager.restoreTaskOutputs({
          key: taskKey,
          memberDir: target.member.absoluteDir,
        });
        if (cached.hit && cached.meta) {
          const elapsed = Math.round(performance.now() - restoreStart);
          if (!options?.silent) {
            const prefix = `${color}[${target.label.padEnd(maxLabelLen)}]\x1b[0m `;
            console.log(
              `${prefix}\x1b[32m⚡ CACHE HIT\x1b[0m (${cached.result.storageBackend}, ${elapsed}ms)`,
            );
            this.replayOutputLines(prefix, cached.meta.stdout, false);
            this.replayOutputLines(prefix, cached.meta.stderr, true);
          }
          return {
            member: target.label,
            command: commandStr,
            exitCode: cached.meta.exitCode,
            cached: true,
            cacheKey: taskKey,
            durationMs: elapsed,
            storageBackend: cached.result.storageBackend,
          };
        }
      } catch {
        // Cache restore errors gracefully fall through to live execution
      }

      const execStart = performance.now();
      const captured = await this.executeStreaming(
        target.member.absoluteDir,
        target.label,
        target.cmd,
        target.args,
        color,
        maxLabelLen,
        undefined,
        options?.silent,
      );
      const execMs = Math.round(performance.now() - execStart);

      let savedBackend: TaskRunResult["storageBackend"] | undefined;
      if (captured.exitCode === 0) {
        try {
          const saveRes = await cacheManager.saveTaskOutputs({
            key: taskKey,
            memberDir: target.member.absoluteDir,
            memberLabel: target.label,
            taskName: target.effectiveTask,
            command: commandStr,
            exitCode: captured.exitCode,
            stdout: captured.stdout,
            stderr: captured.stderr,
            durationMs: execMs,
            customOutputs: options?.outputs,
          });
          if (saveRes.hit) {
            savedBackend = saveRes.storageBackend;
          }
        } catch {
          // Cache upload/save failures must not fail a successful build/task
        }
      }

      return {
        member: captured.member,
        command: captured.command,
        exitCode: captured.exitCode,
        cached: false,
        cacheKey: taskKey,
        durationMs: execMs,
        storageBackend: savedBackend,
      };
    });

    return Promise.all(promises);
  }

  private replayOutputLines(prefix: string, content: string, isErr: boolean): void {
    if (!content) return;
    for (const line of content.split("\n")) {
      if (!line.trim()) continue;
      if (isErr) {
        console.error(`${prefix}\x1b[31m${line}\x1b[0m`);
      } else {
        console.log(`${prefix}${line}`);
      }
    }
  }

  private executeStreaming(
    cwd: string,
    label: string,
    cmd: string,
    args: string[],
    color: string,
    maxLabelLen = 6,
    session?: DevMatrixSession,
    silent = false,
  ): Promise<TaskRunResult & { stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      // On Windows, spawn with shell:true joins cmd+args into a cmd.exe line
      // without quoting (DEP0190), which splits arguments containing spaces
      // (e.g. interpreter paths and `python -c` runners). Quote defensively.
      const quoteWinArg = (value: string): string =>
        process.platform === "win32" && /[\s"&|<>^%]/.test(value)
          ? `"${value.replace(/"/g, '\\"')}"`
          : value;
      const child = spawn(quoteWinArg(cmd), args.map(quoteWinArg), {
        cwd,
        shell: process.platform === "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });

      if (session) {
        session.registerProcess({
          label,
          command: `${cmd} ${args.join(" ")}`,
          pid: child.pid,
          child,
        });
      }

      const paddedLabel = label.padEnd(maxLabelLen);
      const prefix = `${color}[${paddedLabel}]\x1b[0m `;
      let stdoutBuf = "";
      let stderrBuf = "";

      child.stdout.on("data", (chunk) => {
        const text = chunk.toString();
        stdoutBuf += text;
        if (!silent) {
          for (const line of text.split("\n")) {
            if (line.trim()) {
              console.log(`${prefix}${line}`);
            }
          }
        }
      });

      child.stderr.on("data", (chunk) => {
        const text = chunk.toString();
        stderrBuf += text;
        if (!silent) {
          for (const line of text.split("\n")) {
            if (line.trim()) {
              console.error(`${prefix}\x1b[31m${line}\x1b[0m`);
            }
          }
        }
      });

      child.on("close", (code) => {
        resolve({
          member: label,
          command: `${cmd} ${args.join(" ")}`,
          exitCode: code ?? 0,
          stdout: stdoutBuf,
          stderr: stderrBuf,
        });
      });

      child.on("error", (err) => {
        stderrBuf += err.message;
        if (!silent) {
          console.error(`${prefix}\x1b[31mFailed to start process: ${err.message}\x1b[0m`);
        }
        resolve({
          member: label,
          command: `${cmd} ${args.join(" ")}`,
          exitCode: 1,
          stdout: stdoutBuf,
          stderr: stderrBuf,
        });
      });
    });
  }

  private resolveScriptCommand(
    ecosystem: string,
    script: string,
    cwd: string,
    manifest: string,
    workspaceTask?: unknown,
  ): [string, string[]] {
    if (typeof workspaceTask === "string") {
      return process.platform === "win32"
        ? ["cmd", ["/d", "/s", "/c", workspaceTask]]
        : ["sh", ["-c", workspaceTask]];
    }
    const adapter = engineRegistry.getAdapter(ecosystem);
    if (adapter?.resolveScriptCommand) {
      return adapter.resolveScriptCommand(script, {
        cwd,
        manifest,
        ecosystem: ecosystem as Ecosystem,
      });
    }
    return [script, []];
  }
}
