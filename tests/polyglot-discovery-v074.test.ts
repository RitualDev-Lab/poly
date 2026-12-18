import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { LicenseAuditor } from "../src/compliance/licenses.js";
import { SbomGenerator } from "../src/compliance/sbom.js";
import { resolveWorkspaceMembers } from "../src/workspace/config.js";
import { extractDirectDependencies } from "../src/workspace/crypto.js";

test("resolveWorkspaceMembers discovers nested multi-ecosystem trees zero-config", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "poly-60eco-"));
  try {
    const fixtures: Array<[string, string, string]> = [
      ["apps/web-jsr", "jsr.json", '{"name":"@demo/app","version":"0.1.0","exports":"./mod.ts"}'],
      [
        "dotnet/api",
        "App.csproj",
        '<Project><ItemGroup><PackageReference Include="Serilog" Version="4.0.0" /></ItemGroup></Project>',
      ],
      ["functional/elixir", "mix.exs", 'defp deps, do: [{:phoenix, "~> 1.7.0"}]'],
      [
        "jvm/maven",
        "pom.xml",
        "<project><dependencies><dependency><groupId>com.google.guava</groupId><artifactId>guava</artifactId><version>33.2.1-jre</version></dependency></dependencies></project>",
      ],
      ["mobile/flutter", "pubspec.yaml", "name: demo\ndependencies:\n  http: ^1.2.1\n"],
      [
        "native/zig",
        "build.zig.zon",
        '.{ .name = .demo, .version = "0.1.0", .dependencies = .{} }',
      ],
      ["science/r", "DESCRIPTION", "Package: demo\nImports: dplyr (>= 1.1.4)\n"],
      ["web/php", "composer.json", '{"require":{"monolog/monolog":"^3.6"}}'],
      [
        "services/poetry",
        "pyproject.toml",
        '[tool.poetry]\nname = "api"\n[tool.poetry.dependencies]\npython = "^3.11"\npydantic = "^2.7.0"\n',
      ],
      [
        "crates/core",
        "Cargo.toml",
        '[package]\nname = "core"\n[dependencies]\ntokio = { version = "1.38", features = ["full"] }\nserde = "1.0"\n',
      ],
    ];

    for (const [dir, file, content] of fixtures) {
      const fullDir = path.join(tmpDir, dir);
      fs.mkdirSync(fullDir, { recursive: true });
      fs.writeFileSync(path.join(fullDir, file), content, "utf-8");
    }

    const members = resolveWorkspaceMembers(tmpDir);
    const ecosystems = new Set(members.map((m) => m.context.ecosystem));
    for (const expected of [
      "jsr",
      "nuget",
      "hex",
      "maven",
      "pub",
      "zig",
      "cran",
      "composer",
      "pypi",
      "cargo",
    ]) {
      assert.ok(
        ecosystems.has(expected as never),
        `Expected ecosystem '${expected}' to be discovered`,
      );
    }

    const cargoDeps = extractDirectDependencies(
      path.join(tmpDir, "crates/core/Cargo.toml"),
      "cargo",
    );
    assert.deepEqual(cargoDeps, ["cargo:serde@1.0", "cargo:tokio@1.38"]);

    const poetryDeps = extractDirectDependencies(
      path.join(tmpDir, "services/poetry/pyproject.toml"),
      "pypi",
    );
    assert.deepEqual(poetryDeps, ["pypi:pydantic@^2.7.0"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("LicenseAuditor and SbomGenerator work zero-config without poly.lock on disk", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "poly-nolock-sbom-"));
  try {
    const webDir = path.join(tmpDir, "apps", "web");
    const pyDir = path.join(tmpDir, "services", "api");
    fs.mkdirSync(webDir, { recursive: true });
    fs.mkdirSync(pyDir, { recursive: true });
    fs.writeFileSync(
      path.join(webDir, "package.json"),
      '{"name":"web","dependencies":{"zod":"3.23.0"}}',
    );
    fs.writeFileSync(path.join(pyDir, "requirements.txt"), "requests==2.32.3\n");

    const licenseReport = new LicenseAuditor().scan(tmpDir);
    assert.equal(licenseReport.totalPackages, 2);

    const cdx = JSON.parse(new SbomGenerator().generate(tmpDir, { format: "cyclonedx" }));
    assert.equal(cdx.components.length, 2);
    assert.equal(cdx.components[1].version, "2.32.3");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
