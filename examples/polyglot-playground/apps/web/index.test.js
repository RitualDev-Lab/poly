import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

test("Next.js playground page documents all workspace services", () => {
  const page = fs.readFileSync(new URL("./pages/index.tsx", import.meta.url), "utf8");
  assert.match(page, /Polyglot Playground/);
  assert.match(page, /Next\.js frontend \+ FastAPI service \+ Rust crate/);
});
