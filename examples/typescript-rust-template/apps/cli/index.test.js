import assert from "node:assert/strict";
import test from "node:test";
import { greeting } from "./index.js";

test("CLI entrypoint returns its greeting", () => {
  assert.equal(greeting(), "hello from TypeScript");
});
