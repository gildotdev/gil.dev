const encoder = new TextEncoder();
const emailInterval = 30 * 60_000;
const pushInterval = 5 * 60_000;
const alertLifetime = 24 * 60 * 60_000;
export const newVideoAlerts = "A new video is waiting in Holla Back.";

const encode = bytes => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const decode = value => Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), char => char.charCodeAt(0));

export const emailAlertsAvailable = env => Boolean(env.NOTIFICATION_EMAIL_KEY && env.SIGNIN_EMAIL);

async function addressKey(env) {
  return crypto.subtle.importKey("raw", decode(env.NOTIFICATION_EMAIL_KEY), "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function encryptAddress(env, profileId, email) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(profileId) },
    await addressKey(env), encoder.encode(email));
  return encode(iv) + "." + encode(new Uint8Array(data));
}

async function decryptAddress(env, profileId, box) {
  const [iv, data] = box.split(".").map(decode);
  const clear = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(profileId) },
    await addressKey(env), data);
  return new TextDecoder().decode(clear);
}

export function pushEndpoint(value) {
  if (typeof value !== "string" || value.length > 1600) return null;
  const url = URL.parse(value);
  if (!url || url.protocol !== "https:" || url.port || url.username || url.password || url.hash || url.pathname === "/") return null;
  const host = url.hostname;
  return host === "fcm.googleapis.com" || host === "android.googleapis.com"
    || host.endsWith(".push.services.mozilla.com") || host.endsWith(".push.apple.com")
    || host.endsWith(".notify.windows.com") ? url : null;
}

export function vapidPublicKey(env) {
  if (!env.VIDEO_VAPID_JWK) return null;
  const { x, y } = JSON.parse(env.VIDEO_VAPID_JWK);
  return encode(Uint8Array.of(4, ...decode(x), ...decode(y)));
}

async function sendPush(key, publicKey, endpoint, origin, now) {
  const url = pushEndpoint(endpoint);
  if (!url) return 410;
  const issued = Math.floor(now / 1000);
  const payload = { aud: url.origin, exp: issued + 3600, sub: origin };
  const unsigned = [ { typ: "JWT", alg: "ES256" }, payload ].map(value => encode(encoder.encode(JSON.stringify(value)))).join(".");
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, encoder.encode(unsigned));
  const response = await fetch(url, {
    method: "POST",
    headers: { Authorization: "vapid t=" + unsigned + "." + encode(new Uint8Array(signature)) + ", k=" + publicKey,
      TTL: "1800", Topic: "new-video", Urgency: "normal" },
    signal: AbortSignal.timeout(7500),
    redirect: "manual",
  });
  await response.body?.cancel();
  return response.status;
}

function newVideos(alias, unreadOnly = false) {
  return `SELECT c.room_id FROM members m JOIN clips c ON c.room_id = m.room_id
    WHERE m.profile_id = ${alias}.profile_id AND c.state = 'ready' AND c.author_id <> m.profile_id
      AND c.updated_at > MAX(${alias}.cursor, ?) AND c.updated_at <= ?
      ${unreadOnly ? "AND c.updated_at > m.video_seen_at" : ""}`;
}

export async function deliverVideoAlerts(env, timestamp = Date.now()) {
  const db = env.DB;
  const since = timestamp - alertLifetime;
  const day = Math.floor(timestamp / alertLifetime);
  const origin = env.ACCOUNT_ORIGIN;
  if (!origin) return;

  if (emailAlertsAvailable(env)) {
    const { results } = await db.prepare(`
      SELECT profile_id FROM video_email_subscriptions e WHERE attempted_at <= ? AND EXISTS (${newVideos("e")})
      ORDER BY attempted_at LIMIT 10
    `).bind(timestamp - emailInterval, since, timestamp).all();
    await Promise.allSettled(results.map(async ({ profile_id: id }) => {
      const email = await db.prepare(`
        UPDATE video_email_subscriptions AS e SET attempted_at = ? WHERE profile_id = ?
        AND attempted_at <= ? AND EXISTS (${newVideos("e")}) RETURNING address_box
      `).bind(timestamp, id, timestamp - emailInterval, since, timestamp).first();
      if (!email) return;
      const room = await db.prepare(`
        SELECT (${newVideos("e")} ORDER BY c.updated_at DESC, c.id DESC LIMIT 1) AS room_id
        FROM video_email_subscriptions e WHERE profile_id = ? AND attempted_at = ?
      `).bind(since, timestamp, id, timestamp).first("room_id");
      if (!room) return;
      const reserved = await db.prepare(`
        INSERT INTO video_email_budget(day, used) VALUES (?, 1)
        ON CONFLICT (day) DO UPDATE SET used = used + 1 WHERE used < 40 RETURNING used
      `).bind(day).first();
      if (!reserved) return;
      try {
        const to = await decryptAddress(env, id, email.address_box);
        const link = new URL("/", origin);
        link.hash = new URLSearchParams({ room }).toString();
        await env.SIGNIN_EMAIL.send({
          from: { email: "holla-back@notifications.gil.dev", name: "Holla Back" },
          to, subject: "New video in Holla Back",
          text: newVideoAlerts + "\n\nOpen Holla Back: " + link.href + "\n\nManage alerts from Account → Notifications.",
          html: '<p>' + newVideoAlerts + '</p><p><a href="' + link.href + '">Open Holla Back</a></p><p>Manage alerts from Account → Notifications.</p>',
        });
        await db.prepare("UPDATE video_email_subscriptions SET cursor = ? WHERE profile_id = ? AND attempted_at = ?")
          .bind(timestamp, id, timestamp).run();
      } catch (error) {
        console.warn("Video notification email failed", { code: error.code });
      }
    }));
  }

  const publicKey = vapidPublicKey(env);
  if (!publicKey) return;
  const key = await crypto.subtle.importKey("jwk", JSON.parse(env.VIDEO_VAPID_JWK),
    { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const { results } = await db.prepare(`
    SELECT endpoint FROM video_push_subscriptions p
    JOIN profile_sessions s ON s.session_hash = p.session_hash
    WHERE s.expires_at > ? AND attempted_at <= ? AND EXISTS (${newVideos("p", true)})
    ORDER BY attempted_at LIMIT 25
  `).bind(timestamp, timestamp - pushInterval, since, timestamp).all();
  await Promise.allSettled(results.map(async ({ endpoint }) => {
    const claimed = await db.prepare(`
      UPDATE video_push_subscriptions AS p SET attempted_at = ? WHERE endpoint = ? AND attempted_at <= ?
      AND EXISTS (SELECT 1 FROM profile_sessions s WHERE s.session_hash = p.session_hash AND s.expires_at > ?)
      AND EXISTS (${newVideos("p", true)}) RETURNING session_hash
    `).bind(timestamp, endpoint, timestamp - pushInterval, timestamp, since, timestamp).first();
    if (!claimed) return;
    try {
      const status = await sendPush(key, publicKey, endpoint, origin, timestamp);
      if (status === 404 || status === 410) {
        await db.prepare("DELETE FROM video_push_subscriptions WHERE endpoint = ? AND attempted_at = ?")
          .bind(endpoint, timestamp).run();
      } else if (status >= 200 && status < 300) {
        await db.prepare("UPDATE video_push_subscriptions SET cursor = ? WHERE endpoint = ? AND attempted_at = ?")
          .bind(timestamp, endpoint, timestamp).run();
      } else {
        console.warn("Video push failed", { status });
      }
    } catch (error) {
      console.warn("Video push failed", { name: error.name });
    }
  }));
}
