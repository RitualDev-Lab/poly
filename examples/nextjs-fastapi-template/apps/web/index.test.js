import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

test("Next.js template page documents both workspace services", () => {
  const page = fs.readFileSync(new URL("./pages/index.tsx", import.meta.url), "utf8");
  assert.match(page, /Next\.js \+ FastAPI Template/);
  assert.match(page, /TypeScript web app \+ Python API/);
});
