const ONE_HOUR_SECONDS = 60 * 60;
const ONE_DAY_SECONDS = 24 * ONE_HOUR_SECONDS;

/** Keep browser caches revalidating while Workers Cache shares public post pages. */
export function setMicroblogPageCacheHeaders(headers: Headers): void {
  headers.set("Cache-Control", "public, max-age=0, must-revalidate");
  headers.set(
    "Cloudflare-CDN-Cache-Control",
    `public, s-maxage=${ONE_HOUR_SECONDS}, stale-if-error=${ONE_DAY_SECONDS}`,
  );
}
