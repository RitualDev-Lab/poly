import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { generateCompletionScript } from "../src/completion/generator.js";
import {
  CrossStackAuditor,
  formatUnifiedCheckMarkdown,
  runUnifiedWorkspaceCheck,
} from "../src/compliance/index.js";
import { buildMigrationReport, formatMigrationMarkdown } from "../src/migration/migrator.js";
import { resolveWorkspaceMembers, writeCompositeLockfile } from "../src/workspace/index.js";

test("Zero-config discovery detects mixed Node + Python in same dir and nested apps/services", () => {
  const sameDir = fs.mkdtempSync(path.join(os.tmpdir(), "poly-mixed-same-"));
  const nestedDir = fs.mkdtempSync(path.join(os.tmpdir(), "poly-mixed-nested-"));
  try {
    // 1. Same directory with both Node and Python manifests
    fs.writeFileSync(
      path.join(sameDir, "package.json"),
      JSON.stringify({ name: "mixed-root", dependencies: { zod: "3.24.2" } }),
    );
    fs.writeFileSync(
      path.join(sameDir, "pyproject.toml"),
      '[project]\nname = "mixed-py"\nversion = "0.1.0"\ndependencies = ["fastapi==0.115.6"]\n',
    );
    const sameMembers = resolveWorkspaceMembers(sameDir);
    const ecosystems = sameMembers.map((m) => m.context.ecosystem).sort();
    assert.deepEqual(ecosystems, ["npm", "pypi"]);

    // 2. Nested apps/web + services/api without poly.toml
    const webDir = path.join(nestedDir, "apps", "web");
    const apiDir = path.join(nestedDir, "services", "api");
    fs.mkdirSync(webDir, { recursive: true });
    fs.mkdirSync(apiDir, { recursive: true });
    fs.writeFileSync(
      path.join(webDir, "package.json"),
      JSON.stringify({ name: "web", dependencies: { next: "15.1.6" } }),
    );
    fs.writeFileSync(
      path.join(apiDir, "pyproject.toml"),
      '[project]\nname = "api"\nversion = "0.1.0"\ndependencies = ["uvicorn==0.34.0"]\n',
    );

    const nestedMembers = resolveWorkspaceMembers(nestedDir);
    assert.deepEqual(nestedMembers.map((m) => `${m.relativeDir}:${m.context.ecosystem}`).sort(), [
      "apps/web:npm",
      "services/api:pypi",
    ]);
  } finally {
    fs.rmSync(sameDir, { recursive: true, force: true });
    fs.rmSync(nestedDir, { recursive: true, force: true });
  }
});

test("CrossStackAuditor parses pyproject.toml, poetry.lock, and yarn.lock", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "poly-auditor-ext-"));
  try {
    fs.writeFileSync(
      path.join(tmpDir, "pyproject.toml"),
      '[project]\nname = "svc"\nversion = "0.1.0"\ndependencies = [\n  "fastapi>=0.115.6",\n]\n[tool.poetry.dependencies]\npython = "^3.11"\nhttpx = "^0.28.1"\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, "poetry.lock"),
      '[[package]]\nname = "starlette"\nversion = "0.41.3"\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, "yarn.lock"),
      '"@scope/mod@^1.0.0", "zod@^3.24.2":\n  version "3.24.2"\n',
    );

    const auditor = new CrossStackAuditor();
    const deps = auditor.collectDependencies(tmpDir);
    const names = deps.map((d) => `${d.ecosystem}:${d.name}@${d.version}`);

    assert.ok(names.includes("pypi:fastapi@0.115.6"));
    assert.ok(names.includes("pypi:httpx@0.28.1"));
    assert.ok(names.includes("pypi:starlette@0.41.3"));
    assert.ok(names.includes("npm:zod@3.24.2"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("poly check validates mixed Node + Python repo zero-config and enforces --frozen drift", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "poly-check-e2e-"));
  try {
    const webDir = path.join(tmpDir, "apps", "web");
    const apiDir = path.join(tmpDir, "services", "api");
    fs.mkdirSync(webDir, { recursive: true });
    fs.mkdirSync(apiDir, { recursive: true });

    fs.writeFileSync(
      path.join(webDir, "package.json"),
      JSON.stringify({ name: "web", dependencies: { zod: "3.24.2" } }),
    );
    fs.writeFileSync(path.join(webDir, "package-lock.json"), '{"lockfileVersion":3}');
    fs.writeFileSync(
      path.join(apiDir, "pyproject.toml"),
      '[project]\nname = "api"\nversion = "0.1.0"\ndependencies = ["fastapi==0.115.6"]\n',
    );
    fs.writeFileSync(path.join(apiDir, "requirements.txt"), "fastapi==0.115.6\n");

    const prevAirGapped = process.env.POLY_AIR_GAPPED;
    process.env.POLY_AIR_GAPPED = "1";
    try {
      // Zero-config offline check passes before poly.lock exists
      const zeroConfigReport = await runUnifiedWorkspaceCheck(tmpDir, { offline: true });
      assert.equal(zeroConfigReport.passed, true);
      assert.deepEqual(zeroConfigReport.ecosystemsDetected, ["npm", "pypi"]);
      assert.ok(zeroConfigReport.audit.scannedPackages >= 2);
      const md = formatUnifiedCheckMarkdown(zeroConfigReport);
      assert.ok(md.includes("# Poly Verification Report (PASS)"));

      // --frozen fails when poly.lock does not exist yet
      const frozenMissing = await runUnifiedWorkspaceCheck(tmpDir, {
        offline: true,
        frozen: true,
      });
      assert.equal(frozenMissing.passed, false);
      assert.equal(frozenMissing.lockfile.driftDetected, true);

      // Generate composite poly.lock -> --frozen passes
      writeCompositeLockfile(tmpDir);
      const frozenPass = await runUnifiedWorkspaceCheck(tmpDir, { offline: true, frozen: true });
      assert.equal(frozenPass.passed, true);
      assert.equal(frozenPass.lockfile.driftDetected, false);
    } finally {
      if (prevAirGapped === undefined) {
        delete process.env.POLY_AIR_GAPPED;
      } else {
        process.env.POLY_AIR_GAPPED = prevAirGapped;
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("poly migrate --write emits poly.toml, poly.lock, and shareable migration report", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "poly-migrate-"));
  try {
    const webDir = path.join(tmpDir, "apps", "web");
    const apiDir = path.join(tmpDir, "services", "api");
    fs.mkdirSync(webDir, { recursive: true });
    fs.mkdirSync(apiDir, { recursive: true });

    fs.writeFileSync(
      path.join(webDir, "package.json"),
      JSON.stringify({ name: "web", dependencies: { next: "15.1.6" } }),
    );
    fs.writeFileSync(path.join(webDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    fs.writeFileSync(
      path.join(apiDir, "pyproject.toml"),
      '[project]\nname = "api"\nversion = "0.1.0"\ndependencies = ["fastapi==0.115.6"]\n',
    );
    fs.writeFileSync(path.join(apiDir, "uv.lock"), "version = 1\n");

    const report = buildMigrationReport(tmpDir, { write: true });
    assert.deepEqual(report.summary.legacyTools, ["pnpm", "uv"]);
    assert.ok(fs.existsSync(path.join(tmpDir, "poly.toml")));
    assert.ok(fs.existsSync(path.join(tmpDir, "poly.lock")));
    assert.ok(report.suggestedPolyToml.includes('python = "uv"'));
    assert.ok(report.suggestedPolyToml.includes('node = "pnpm"'));

    const md = formatMigrationMarkdown(report);
    assert.ok(md.includes("# Poly Migration Report"));
    assert.ok(md.includes("poly check --frozen --output poly-report.json"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Completions include check, migrate, and full ecosystem which list in Bash", () => {
  const bash = generateCompletionScript("bash");
  assert.ok(bash.includes("check"));
  assert.ok(bash.includes("migrate"));
  assert.ok(bash.includes("bioconductor"));
  assert.ok(generateCompletionScript("zsh").includes("--filter"));
  assert.ok(generateCompletionScript("fish").includes("complete -c poly -l filter"));
  assert.ok(generateCompletionScript("powershell").includes('"--filter"'));
});
