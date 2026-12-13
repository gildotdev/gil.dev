const videoCard = {
  image: "/media/holla-share-video.jpg",
  alt: "A Holla Back card that reads A video for you, with a play button.",
};

const playerWidth = 640;
const playerHeight = 360;

export async function videoSharePage(assets, request, canonical, preview) {
  const asset = await assets.fetch(new URL("/", request.url));
  if (!asset.ok) return asset;
  const title = preview ? "A video in " + preview.name + " · Holla Back" : "A video for you · Holla Back";
  const description = preview
    ? preview.caption.trim() || "Open Holla Back to watch this video in its room."
    : "Someone shared a video with you. Open it in Holla Back.";
  const hasPoster = Boolean(preview?.has_poster);
  const image = hasPoster ? canonical.href + "/poster.jpg" : new URL(videoCard.image, canonical).href;
  const imageAlt = hasPoster ? "A frame from the video." : videoCard.alt;
  const metadata = new Map([
    ["description", description],
    ["og:title", title],
    ["og:description", description],
    ["og:url", canonical.href],
    ["og:image", image],
    ["og:image:alt", imageAlt],
    ["twitter:card", preview ? "player" : "summary_large_image"],
    ["twitter:title", title],
    ["twitter:description", description],
    ["twitter:image", image],
    ["twitter:image:alt", imageAlt],
  ]);
  const playerTags = preview ? [
    ['property', 'og:video', canonical.href + '/embed'],
    ['property', 'og:video:secure_url', canonical.href + '/embed'],
    ['property', 'og:video:type', 'text/html'],
    ['property', 'og:video:width', playerWidth],
    ['property', 'og:video:height', playerHeight],
    ['name', 'twitter:player', canonical.href + '/embed'],
    ['name', 'twitter:player:width', playerWidth],
    ['name', 'twitter:player:height', playerHeight],
  ].map(([attribute, key, value]) => `<meta ${attribute}="${key}" content="${value}">`).join("") : "";
  const page = new HTMLRewriter()
    .on("head", { element(tag) { if (playerTags) tag.append(playerTags, { html: true }); } })
    .on("title", { element(tag) { tag.setInnerContent(title); } })
    .on('link[rel="canonical"]', { element(tag) { tag.setAttribute("href", canonical.href); } })
    .on("meta", {
      element(tag) {
        const key = tag.getAttribute("property") || tag.getAttribute("name");
        if (hasPoster && (key === "og:image:width" || key === "og:image:height")) tag.remove();
        const value = metadata.get(key);
        if (value) tag.setAttribute("content", value);
      },
    }).transform(asset);
  const headers = new Headers(page.headers);
  headers.set("Cache-Control", "no-store");
  headers.set("X-Robots-Tag", "noindex, follow");
  headers.delete("ETag");
  headers.delete("Last-Modified");
  headers.delete("Content-Length");
  if (request.method === "HEAD") await page.body?.cancel();
  return new Response(request.method === "HEAD" ? null : page.body, { headers });
}

export function videoEmbedPage(request, canonical, media, hasPoster) {
  const poster = hasPoster ? canonical.pathname + "/poster.jpg" : videoCard.image;
  const link = `<a href="${canonical.pathname}" target="_blank" rel="noopener">Open in Holla Back</a>`;
  const body = media
    ? `<video controls playsinline preload="none" src="${media}" poster="${poster}" aria-label="Holla Back video"></video>${link}`
    : `<div class="preview"><img src="${poster}" alt=""><div>${link}</div></div>`;
  return new Response(request.method === "HEAD" ? null : `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Holla Back video</title><link rel="stylesheet" href="/embed.css"></head><body>${body}</body></html>`, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "private, no-store",
      "Cloudflare-CDN-Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; style-src 'self'; img-src 'self'; media-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self' https:",
      "Referrer-Policy": "same-origin",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex, nofollow",
    },
  });
}
