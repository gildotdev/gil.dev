import assert from "node:assert/strict";
import test from "node:test";

import { setMicroblogPageCacheHeaders } from "../src/lib/cache.ts";

test("caches Micro.blog pages at Workers Cache", () => {
  const headers = new Headers();

  setMicroblogPageCacheHeaders(headers);

  assert.equal(
    headers.get("Cache-Control"),
    "public, max-age=0, must-revalidate",
  );
  assert.equal(
    headers.get("Cloudflare-CDN-Cache-Control"),
    "public, s-maxage=3600, stale-if-error=86400",
  );
});
