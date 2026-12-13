import assert from "node:assert/strict";
import test from "node:test";
import { publicTextReplies, webmentionEndpoint } from "../../../libs/webmentions.mjs";

test("only advertises a valid Webmention.io receiver", () => {
  const endpoint = "https://webmention.io/holla.gil.dev/webmention";
  assert.equal(webmentionEndpoint({ WEBMENTION_ENDPOINT: endpoint }), endpoint);
  assert.equal(webmentionEndpoint({}), null);
  assert.equal(webmentionEndpoint({ WEBMENTION_ENDPOINT: endpoint + "?secret=x" }), null);
  assert.equal(webmentionEndpoint({ WEBMENTION_ENDPOINT: "https://example.com/holla.gil.dev/webmention" }), null);
});

test("displays plain-text public replies for the exact video only", () => {
  const target = "https://holla.gil.dev/watch/room/clip";
  const url = "https://example.com/reply";
  const reply = {
    "wm-target": target,
    "wm-property": "in-reply-to",
    "wm-source": "https://example.com/webmention-source",
    url,
    author: { name: " Example author " },
    content: { text: " <b>Plain text</b> ", html: "<em>Ignored HTML</em>" },
    published: "2026-12-13T00:00:00Z",
  };
  assert.deepEqual(publicTextReplies({ children: [
    null,
    { ...reply, "wm-private": true },
    { ...reply, "wm-target": target + "-other" },
    { ...reply, "wm-property": "mention-of" },
    { ...reply, url: "javascript:alert(1)", "wm-source": "data:text/html,unsafe" },
    { ...reply, content: { html: "<em>Ignored HTML only</em>" } },
    reply,
    { ...reply, content: { text: "Duplicate" } },
  ] }, target), [{
    url,
    text: "<b>Plain text</b>",
    author: "Example author",
    published: "2026-12-13T00:00:00.000Z",
  }]);
});
