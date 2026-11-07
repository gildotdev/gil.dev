import assert from "node:assert/strict";
import test from "node:test";

import { isPublicMicropubItem } from "../src/lib/micropubLoader.ts";

function item(postStatus, content = "A public post") {
  return {
    properties: {
      "post-status": [postStatus],
      content: [content],
    },
  };
}

test("published Micro.blog items with content are public", () => {
  assert.equal(isPublicMicropubItem(item("published")), true);
});

test("draft and scheduled Micro.blog items are not public", () => {
  assert.equal(isPublicMicropubItem(item("draft")), false);
  assert.equal(isPublicMicropubItem(item("scheduled")), false);
});

test("items without an explicit published status are not public", () => {
  assert.equal(
    isPublicMicropubItem({ properties: { content: ["Unclear status"] } }),
    false,
  );
});

test("empty source records are not public", () => {
  assert.equal(isPublicMicropubItem(item("published", "")), false);
  assert.equal(isPublicMicropubItem(item("published", "   ")), false);
});

test("scalar Micropub properties are accepted defensively", () => {
  assert.equal(
    isPublicMicropubItem({
      properties: {
        "post-status": "published",
        content: "A public post",
      },
    }),
    true,
  );
});
