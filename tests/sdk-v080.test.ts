import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { LicenseAuditor, normalizeSpdxLicense } from "../src/compliance/licenses.js";
import { detectContexts, resolvePrimaryContext } from "../src/detector/tree-walker.js";
import { auditWorkspace, generateSbom, scanWorkspace } from "../src/sdk.js";

test("SDK v0.8.0: scanWorkspace, auditWorkspace, generateSbom cover lockfile-only & new descriptors", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "poly-sdk-v080-"));
  try {
    // 1. Lockfile-only yarn.lock
    const yarnDir = path.join(tmpDir, "apps", "web-yarn");
    fs.mkdirSync(yarnDir, { recursive: true });
    fs.writeFileSync(
      path.join(yarnDir, "yarn.lock"),
      `# yarn lockfile v1\n\nlodash@^4.17.21:\n  version "4.17.21"\n`,
    );

    // 2. Lockfile-only uv.lock
    const uvDir = path.join(tmpDir, "services", "py-uv");
    fs.mkdirSync(uvDir, { recursive: true });
    fs.writeFileSync(
      path.join(uvDir, "uv.lock"),
      `version = 1\n\n[[package]]\nname = "httpx"\nversion = "0.27.2"\n`,
    );

    // 3. GitHub Actions workflow
    const ghaDir = path.join(tmpDir, "infra", "gha", ".github", "workflows");
    fs.mkdirSync(ghaDir, { recursive: true });
    fs.writeFileSync(
      path.join(ghaDir, "ci.yml"),
      `name: CI\nsteps:\n  - uses: actions/checkout@v4\n  - uses: actions/setup-node@v4\n`,
    );

    // 4. Buf protobuf module
    const bufDir = path.join(tmpDir, "infra", "buf-proto");
    fs.mkdirSync(bufDir, { recursive: true });
    fs.writeFileSync(
      path.join(bufDir, "buf.yaml"),
      `version: v2\ndeps:\n  - buf.build/googleapis/googleapis\n`,
    );

    // 5. C clib manifest
    const clibDir = path.join(tmpDir, "native", "c-clib");
    fs.mkdirSync(clibDir, { recursive: true });
    fs.writeFileSync(
      path.join(clibDir, "clib.json"),
      JSON.stringify({ name: "c-clib", dependencies: { "clibs/buffer": "0.4.0" } }),
    );

    // 6. npm package with package-lock.json license + composer.lock license (offline)
    const lockLicDir = path.join(tmpDir, "apps", "lock-lic");
    fs.mkdirSync(lockLicDir, { recursive: true });
    fs.writeFileSync(
      path.join(lockLicDir, "package.json"),
      JSON.stringify({ dependencies: { picocolors: "^1.1.0" } }),
    );
    fs.writeFileSync(
      path.join(lockLicDir, "package-lock.json"),
      JSON.stringify({
        lockfileVersion: 3,
        packages: { "node_modules/picocolors": { version: "1.1.1", license: "ISC" } },
      }),
    );

    const phpDir = path.join(tmpDir, "web", "php-app");
    fs.mkdirSync(phpDir, { recursive: true });
    fs.writeFileSync(
      path.join(phpDir, "composer.json"),
      JSON.stringify({ require: { "monolog/monolog": "^3.0" } }),
    );
    fs.writeFileSync(
      path.join(phpDir, "composer.lock"),
      JSON.stringify({
        packages: [{ name: "monolog/monolog", version: "3.7.0", license: ["MIT"] }],
      }),
    );

    const scan = await scanWorkspace(tmpDir);
    assert.ok(scan.ecosystems.includes("github-actions"));
    assert.ok(scan.ecosystems.includes("buf"));
    assert.ok(scan.ecosystems.includes("clib"));
    assert.ok(scan.ecosystems.includes("npm"));
    assert.ok(scan.ecosystems.includes("pypi"));

    const allDeps = scan.members.flatMap((m) => m.dependencies);
    assert.ok(
      allDeps.some((d) => d.ecosystem === "npm" && d.name === "lodash" && d.version === "4.17.21"),
    );
    assert.ok(allDeps.some((d) => d.ecosystem === "pypi" && d.name === "httpx"));
    assert.ok(
      allDeps.some((d) => d.ecosystem === "github-actions" && d.name === "actions/checkout"),
    );
    assert.ok(
      allDeps.some((d) => d.ecosystem === "buf" && d.name === "buf.build/googleapis/googleapis"),
    );
    assert.ok(
      allDeps.some(
        (d) => d.ecosystem === "clib" && d.name === "clibs/buffer" && d.version === "0.4.0",
      ),
    );

    const auditRes = await auditWorkspace(tmpDir, { offline: true, includeLicenses: true });
    assert.equal(auditRes.hasFailure, false);
    assert.ok(auditRes.licenses);
    const pico = auditRes.licenses.packages.find((p) => p.packageName === "picocolors");
    const mono = auditRes.licenses.packages.find((p) => p.packageName === "monolog/monolog");
    assert.equal(pico?.license, "ISC");
    assert.equal(mono?.license, "MIT");

    const sbom = await generateSbom(tmpDir, { format: "cyclonedx", offline: true });
    assert.equal(sbom.format, "cyclonedx");
    const components = sbom.document.components as Array<{ name: string }>;
    assert.ok(components.some((c) => c.name === "actions/checkout"));
    assert.ok(components.some((c) => c.name === "clibs/buffer"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Detector: github-actions does not cause conflict with colocated runtime manifest", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "poly-gha-primary-"));
  try {
    fs.writeFileSync(path.join(tmpDir, "package.json"), "{}");
    fs.mkdirSync(path.join(tmpDir, ".github", "workflows"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, ".github", "workflows", "ci.yml"),
      "steps:\n  - uses: actions/checkout@v4\n",
    );

    const all = detectContexts(tmpDir);
    assert.ok(all.some((c) => c.ecosystem === "npm"));
    assert.ok(all.some((c) => c.ecosystem === "github-actions"));

    const { primary, conflicts } = resolvePrimaryContext(tmpDir);
    assert.equal(conflicts.length, 0);
    assert.equal(primary?.ecosystem, "npm");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Licenses: normalizeSpdxLicense normalizes verbose license labels", () => {
  assert.equal(normalizeSpdxLicense("MIT License"), "MIT");
  assert.equal(normalizeSpdxLicense("Apache Software License"), "Apache-2.0");
  assert.equal(normalizeSpdxLicense("3-Clause BSD"), "BSD-3-Clause");
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "poly-empty-lic-"));
  try {
    assert.equal(new LicenseAuditor().scan(emptyDir).totalPackages, 0);
  } finally {
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }
});

test("CLI: built sbom & license --json emit pure JSON on stdout (banners go to stderr)", () => {
  const distCli = path.resolve("dist/cli.js");
  if (!fs.existsSync(distCli)) return;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "poly-pipe-json-"));
  try {
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "pipe-test", dependencies: { zod: "^3.23.0" } }),
    );
    const sbomRun = spawnSync(
      process.execPath,
      [distCli, "sbom", "--format", "cyclonedx", "--offline"],
      { cwd: tmpDir, encoding: "utf-8" },
    );
    assert.equal(sbomRun.status, 0);
    const parsedSbom = JSON.parse(sbomRun.stdout);
    assert.equal(parsedSbom.bomFormat, "CycloneDX");
    assert.match(sbomRun.stderr, /Generating CYCLONEDX/);

    const licRun = spawnSync(process.execPath, [distCli, "license", "--json", "--offline"], {
      cwd: tmpDir,
      encoding: "utf-8",
    });
    assert.equal(licRun.status, 0);
    const parsedLic = JSON.parse(licRun.stdout);
    assert.equal(parsedLic.totalPackages, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
