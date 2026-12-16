import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { buildSync } from "esbuild";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addFile, openGitHub } from "../src/github.ts";

// Bundle the same extensionless TS imports used by the Obsidian build.
function loadModule(name) {
  const module = { exports: {} };
  const result = buildSync({
    entryPoints: [
      fileURLToPath(new URL("../src/" + name + ".ts", import.meta.url)),
    ],
    bundle: true,
    platform: "node",
    format: "cjs",
    write: false,
  });
  new Function("module", "require", result.outputFiles[0].text)(
    module,
    createRequire(import.meta.url),
  );
  return module.exports;
}
const { preparePublication, writeLocal } = loadModule("publisher");
const { syncFromRepo } = loadModule("syncer");
const settings = {
  destination: "github",
  repository: "example/site",
  branch: "main",
  targetRepoPath: "",
  notesTargetSubpath: "notes",
  imageTargetSubpath: "assets",
  ignoredFolders: ["Private"],
  publishFolder: "Public",
};
const image = Buffer.from([0, 240, 13, 10, 255]);
const head = "a".repeat(40);
function fixture(data, rejectWrite = false) {
  const writes = [];
  const tree = Object.entries(data).map(([path, bytes]) => ({
    path,
    type: "blob",
    mode: "100644",
    sha: createHash("sha1")
      .update("blob " + bytes.length + "\0")
      .update(bytes)
      .digest("hex"),
  }));
  async function api(path, body) {
    if (path === "repos/example/site/git/ref/heads/main")
      return { object: { sha: head } };
    if (path === "repos/example/site/git/trees/" + head + "?recursive=1")
      return { tree, truncated: false };
    if (path === "graphql") {
      writes.push(body.variables.input);
      if (rejectWrite) throw Error("head changed");
      return {
        data: {
          createCommitOnBranch: {
            commit: {
              oid: "abc",
              url: "https://github.com/example/site/commit/abc",
            },
          },
        },
      };
    }
    const file = tree.find((entry) => path.endsWith("/git/blobs/" + entry.sha));
    assert.ok(file);
    return { encoding: "base64", content: data[file.path].toString("base64") };
  }
  return { writes, connect: () => openGitHub(settings, api) };
}
test("one guarded commit contains changed notes and binary attachments only", async () => {
  const { writes, connect } = fixture({ "notes/old.md": Buffer.from("same") });
  const remote = await connect();
  const files = new Map([["notes/old.md", Buffer.from("same")]]);
  assert.equal(await remote.commit(files, "no changes"), undefined);
  files.set("notes/new.md", Buffer.from("Hello"));
  files.set("assets/photo.png", image);
  assert.equal((await remote.commit(files, "docs: publish Hello")).oid, "abc");
  assert.equal(writes.length, 1);
  assert.equal(writes[0].expectedHeadOid, head);
  assert.deepEqual(writes[0].branch, {
    repositoryNameWithOwner: "example/site",
    branchName: "main",
  });
  assert.deepEqual(writes[0].fileChanges, {
    additions: [
      {
        path: "notes/new.md",
        contents: Buffer.from("Hello").toString("base64"),
      },
      { path: "assets/photo.png", contents: image.toString("base64") },
    ],
  });
});
test("a stale branch is never retried against a new head", async () => {
  const { connect, writes } = fixture({}, true);
  await assert.rejects(
    (await connect()).commit(new Map([["notes/a.md", image]]), "test"),
    /head changed/,
  );
  assert.equal(writes.length, 1);
});
test("rejects path traversal, collisions and incomplete snapshots", async () => {
  const files = new Map();
  for (const path of [
    "../x",
    "/x",
    "assets/../x",
    "a\\b",
    ".github/workflows/x",
  ]) {
    assert.throws(() => addFile(files, path, image));
  }
  addFile(files, "a", image);
  assert.throws(() => addFile(files, "a", Buffer.from("different")));
  await assert.rejects(
    openGitHub(settings, async () => ({
      object: { sha: head },
      truncated: true,
    })),
    /Incomplete/,
  );
});
test("recursive GitHub batch matches local output, respects ignored folders and handles cycles", async (t) => {
  const notes = ["Public/Start.md", "Linked.md", "Private/Secret.md"].map(
    (path) => ({ path, name: path.split("/").pop() }),
  );
  const photo = { path: "photo.png", name: "photo.png" };
  const app = {
    metadataCache: {
      getFileCache: () => null,
      getFirstLinkpathDest: () => photo,
    },
    vault: {
      getMarkdownFiles: () => notes,
      getFiles: () => [...notes, photo],
      adapter: { stat: () => ({ ctime: 1, mtime: 1 }) },
      read: async (f) =>
        f === notes[0]
          ? "---\ntopics:\n  - AI\n---\n[[Linked]] [[Secret]] ![[photo.png]]"
          : "[[Start]]",
      readBinary: async () => image,
    },
  };
  const { files, notes: published } = await preparePublication(
    app,
    settings,
    notes[0],
  );
  assert.equal(published.size, 2);
  assert.deepEqual([...files.keys()].sort(), [
    "assets/photo.png",
    "notes/linked.md",
    "notes/start.md",
  ]);
  assert.match(files.get("notes/start.md").toString(), /"ai"/);
  assert.deepEqual((await preparePublication(app, settings)).files, files);
  const root = mkdtempSync(join(tmpdir(), "gil-test-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  writeLocal(root, files);
  for (const [path, bytes] of files)
    assert.deepEqual(readFileSync(join(root, path)), bytes);
  photo.path = "Private/photo.png";
  await assert.rejects(
    preparePublication(app, settings, notes[0]),
    /ignored folder/,
  );
});
test("sync imports images and skips notes with newer local edits", async () => {
  const note = Buffer.from(
    "---\nupdated: 2025-01-01\n---\n![alt](../assets/photo.png)",
  );
  const { connect, writes } = fixture({
    "notes/a.md": note,
    "notes/b.md": note,
    "assets/photo.png": image,
  });
  const saved = new Map();
  const vault = {
    getConfig: () => "",
    getAbstractFileByPath: (p) =>
      p === "Public/b.md" ? { stat: { mtime: Date.now() } } : null,
    read: async () => "---\nupdated: 2020-01-01\n---\nlocal",
    createFolder: async () => {},
    createBinary: async (p, b) => saved.set(p, Buffer.from(b)),
    create: async (p, text) => saved.set(p, text),
  };
  const result = await syncFromRepo({ vault }, settings, undefined, connect);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.skipped, ["b.md"]);
  assert.match(saved.get("Public/a.md"), /!\[\[photo.png\]\]/);
  assert.deepEqual(saved.get("photo.png"), image);
  assert.deepEqual(writes, []);
});
