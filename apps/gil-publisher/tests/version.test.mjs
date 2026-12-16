import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

function readJson(path) {
  return JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
}

test("Gil Publisher and Obsidian agree with the plugin release version", () => {
  const versions = readJson("../../../.release-please-manifest.json");
  const version = versions["apps/gil-publisher"];
  assert.ok(version);
  assert.equal(readJson("../package.json").version, version);
  assert.equal(readJson("../manifest.json").version, version);
});
