const service = "https://webmention.io";

export function webmentionEndpoint(env) {
  const endpoint = URL.parse(env.WEBMENTION_ENDPOINT ?? "");
  return endpoint?.origin === service && !endpoint.username && !endpoint.password
    && /^\/[^/]+\/webmention$/.test(endpoint.pathname) && !endpoint.search && !endpoint.hash
    ? endpoint.href : null;
}

function externalUrl(value) {
  if (typeof value !== "string" || value.length > 2048) return null;
  const url = URL.parse(value);
  return url && ["https:", "http:"].includes(url.protocol) && !url.username && !url.password
    ? url.href : null;
}

function excerpt(value, limit) {
  return typeof value === "string" ? value.trim().slice(0, limit) : "";
}

export function publicTextReplies(feed, target) {
  if (!Array.isArray(feed?.children)) return [];
  const replies = new Map();
  for (const entry of feed.children) {
    if (entry?.["wm-property"] !== "in-reply-to" || entry["wm-target"] !== target || entry["wm-private"]) continue;
    const url = externalUrl(entry.url) ?? externalUrl(entry["wm-source"]);
    const text = excerpt(entry.content?.text, 1000);
    if (!url || !text || replies.has(url)) continue;
    const date = entry.published ?? entry["wm-received"];
    const time = typeof date === "string" ? Date.parse(date) : NaN;
    replies.set(url, {
      url, text,
      author: excerpt(entry.author?.name, 100) || new URL(url).hostname,
      published: Number.isFinite(time) ? new Date(time).toISOString() : null,
    });
  }
  return [...replies.values()];
}

export async function fetchWebmentionReplies(target) {
  const url = new URL("/api/mentions.jf2", service);
  url.search = new URLSearchParams({
    target, "wm-property": "in-reply-to", "sort-by": "published", "per-page": "20",
  });
  const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(3000) });
  if (!response.ok) throw new Error("Webmention.io is unavailable");
  return publicTextReplies(await response.json(), target).reverse();
}
