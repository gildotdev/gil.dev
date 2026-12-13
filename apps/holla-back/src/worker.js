import { accountProfile, accountsEnabled, oauthMetadata, startAccountLogin, verifyAccountLogin } from "./accounts.js";
import { canonicalEmail, emailEnabled, emailIdentity, emailLinkLifetime, emailProfile, sendEmailLink } from "./email-accounts.js";
import { readPhoto, syncBlueskyProfile } from "./profiles.js";
import { deliverVideoAlerts, emailAlertsAvailable, encryptAddress, pushEndpoint, vapidPublicKey } from "./notifications.js";
import { videoEmbedPage, videoSharePage } from "./social.js";
import { fetchWebmentionReplies, webmentionEndpoint } from "../../../libs/webmentions.mjs";
export { RoomUpdates } from "./room-updates.js";

const MAX_CLIP_BYTES = 25_000_000;
const MAX_POSTER_BYTES = 32_000;
const INVITE_LIFETIME = 7 * 24 * 60 * 60 * 1000;
const UPLOAD_WINDOW = 10 * 60 * 1000;
const CLEANUP_AGE = 24 * 60 * 60 * 1000;
const ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const TOKEN = /^[a-f0-9]{64}$/;
const encoder = new TextEncoder();

function publishRoomUpdate(ctx, env, room) {
  if (!ctx || !env.ROOM_UPDATES) return;
  const publish = () => env.ROOM_UPDATES.getByName(room).publish(room);
  ctx.waitUntil(publish().catch(publish).catch(error => {
    console.warn("Room update could not be sent", { name: error.name });
  }));
}

class HttpError extends Error {
  constructor(status, message, headers = {}) {
    super(message);
    this.status = status;
    this.headers = headers;
  }
}

function json(data, status = 200, headers = {}) {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("Cache-Control", "no-store");
  responseHeaders.set("X-Content-Type-Options", "nosniff");
  return Response.json(data, { status, headers: responseHeaders });
}

function randomToken() {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, "0")).join("");
}

async function digest(value) {
  return crypto.subtle.digest("SHA-256", encoder.encode(value));
}

async function hash(value) {
  return Array.from(new Uint8Array(await digest(value)), byte => byte.toString(16).padStart(2, "0")).join("");
}

function text(value, max) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

async function readData(request) {
  const size = Number(request.headers.get("Content-Length"));
  if (!Number.isInteger(size) || size < 2 || size > 4096) throw new HttpError(400, "Invalid form data.");
  const data = await request.json().catch(() => null);
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new HttpError(400, "Invalid form data.");
  return data;
}

function sessionCookieName(url) {
  return url.protocol === "https:" ? "__Host-holla" : "holla_local";
}

function cookieValue(request, name) {
  const prefix = name + "=";
  return request.headers.get("Cookie")?.split(/;\s*/).find(item => item.startsWith(prefix))?.slice(prefix.length);
}

function privateCookie(url, name, value, maxAge) {
  const secure = url.protocol === "https:" ? "; Secure" : "";
  return name + "=" + value + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=" + maxAge + secure;
}

function oauthCookieName(url) {
  return url.protocol === "https:" ? "__Host-holla-oauth" : "holla_oauth_local";
}

async function profileFor(db, request, url) {
  const token = cookieValue(request, sessionCookieName(url));
  if (!TOKEN.test(token ?? "")) return null;
  const sessionHash = await hash(token);
  return db.prepare(`
    SELECT p.id, COALESCE(p.custom_name, p.atproto_name, p.name) AS name, p.atproto_handle,
      (p.atproto_did IS NOT NULL OR p.email_hash IS NOT NULL) AS linked,
      p.email_hash IS NOT NULL AS has_email, p.atproto_did IS NOT NULL AS has_atproto,
      EXISTS (SELECT 1 FROM profile_photos WHERE profile_id = p.id) AS has_photo
    FROM profiles p WHERE p.id = COALESCE(
      (SELECT profile_id FROM profile_sessions WHERE session_hash = ? AND expires_at > ?),
      (SELECT id FROM profiles WHERE session_hash = ?)
    )
    LIMIT 1
  `).bind(sessionHash, Date.now(), sessionHash).first();
}

async function startAccount(request, env, url, profile) {
  const data = await readData(request);
  const handle = text(data.handle, 253).toLowerCase().replace(/^@/, "");
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(handle)) {
    throw new HttpError(400, "Enter your AT Protocol handle, such as name.bsky.social.");
  }
  const link = data.link === true;
  if (link && !profile) throw new HttpError(401, "Open the browser profile you want to link.");
  const token = randomToken();
  try {
    const authorization = await startAccountLogin(env, await hash(token), handle, profile?.id ?? null, link);
    return json({ authorization }, 200, { "Set-Cookie": privateCookie(url, oauthCookieName(url), token, 600) });
  } catch (error) {
    console.error("AT Protocol authorization start failed", { name: error.name });
    throw new HttpError(502, "Couldn’t start sign-in. Check your handle. This release supports Bluesky-hosted accounts.");
  }
}

async function finishAccount(request, env, url, profile) {
  const names = { account: sessionCookieName(url), attempt: oauthCookieName(url) };
  const headers = new Headers({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  headers.append("Set-Cookie", privateCookie(url, names.attempt, "", 0));
  const token = cookieValue(request, names.attempt);
  let status = "failed";
  try {
    if (!TOKEN.test(token ?? "")) throw new Error("Missing browser verification.");
    const verified = await verifyAccountLogin(env, await hash(token), url.searchParams);
    const profileId = await accountProfile(env.DB, verified, profile);
    headers.append("Set-Cookie", await issueAccountSession(request, env.DB, url, profileId, verified.link));
    await syncBlueskyProfile(env.DB, profileId, verified.did, true).catch(error => {
      console.warn("Bluesky profile sync failed", { name: error.name });
    });
    status = "success";
  } catch (error) {
    console.error("AT Protocol authorization callback failed", { name: error.name });
  }
  headers.set("Location", "/?account=" + status);
  return new Response(null, { status: 303, headers });
}

async function updateProfile(request, db, profile, syncing) {
  if (!profile) throw new HttpError(401, "Open your profile first.");
  if (syncing) {
    const did = await db.prepare("SELECT atproto_did FROM profiles WHERE id = ?").bind(profile.id).first("atproto_did");
    if (!did) throw new HttpError(409, "Link Bluesky before importing your profile.");
    try {
      await syncBlueskyProfile(db, profile.id, did);
    } catch (error) {
      console.warn("Bluesky profile sync failed", { name: error.name, code: error.cause?.code });
      throw new HttpError(502, "Couldn’t sync your Bluesky profile. Try again later.");
    }
  } else {
    const { name } = await readData(request);
    const displayName = text(name, 64);
    if (!displayName) throw new HttpError(400, "Enter a display name.");
    if (displayName !== profile.name) {
      await db.prepare("UPDATE profiles SET custom_name = ? WHERE id = ?").bind(displayName, profile.id).run();
    }
  }
  return json({});
}

async function profilePhoto(request, db, viewer, id, room) {
  if (!viewer) throw new HttpError(401, "Open your profile first.");
  if (request.method === "PUT" && !room) {
    const jpeg = await readPhoto(request);
    if (!jpeg) throw new HttpError(400, "Choose a JPEG photo up to 32 KB.");
    await db.prepare(`
      INSERT INTO profile_photos (profile_id, image, media_type, source) VALUES (?, ?, 'image/jpeg', 'upload')
      ON CONFLICT (profile_id) DO UPDATE SET image = excluded.image, media_type = excluded.media_type, source = excluded.source
    `).bind(id, jpeg).run();
    return new Response(null, { status: 204 });
  }
  if (request.method === "DELETE" && !room) {
    await db.prepare("DELETE FROM profile_photos WHERE profile_id = ?").bind(id).run();
    return new Response(null, { status: 204 });
  }
  if (request.method !== "GET") throw new HttpError(404, "Page not found.");
  const photo = await db.prepare(`
    SELECT image, media_type FROM profile_photos WHERE profile_id = ? AND
      (? IS NULL OR EXISTS (SELECT 1 FROM clips WHERE room_id = ? AND author_id = ? AND state = 'ready'))
  `).bind(id, room ?? null, room ?? null, id).first();
  if (!photo) throw new HttpError(404, "Photo not found.");
  return new Response(new Uint8Array(photo.image), { headers: { ...mediaHeaders, "Content-Type": photo.media_type } });
}

async function showRoomIcon(request, db, room, profile) {
  const jpeg = await db.prepare(`
    SELECT i.jpeg FROM room_icons i JOIN rooms r ON r.id = i.room_id WHERE r.id = ?
      AND (r.is_public = 1 OR EXISTS (
        SELECT 1 FROM members WHERE room_id = r.id AND profile_id = ?
      ))
  `).bind(room, profile?.id ?? null).first("jpeg");
  if (!jpeg) throw new HttpError(404, "Room icon not found.");
  return new Response(request.method === "HEAD" ? null : new Uint8Array(jpeg), {
    headers: { ...mediaHeaders, "Content-Type": "image/jpeg" },
  });
}

async function changeRoomIcon(request, db, room, profile, member) {
  if (member.owner_id !== profile.id) throw new HttpError(403, "Only the room owner can change its icon.");
  if (request.method === "PUT") {
    const jpeg = await readPhoto(request);
    if (!jpeg) throw new HttpError(400, "Choose a JPEG image up to 32 KB.");
    await db.prepare(`
      INSERT INTO room_icons (room_id, jpeg) VALUES (?, ?)
      ON CONFLICT (room_id) DO UPDATE SET jpeg = excluded.jpeg
    `).bind(room, jpeg).run();
  } else {
    await db.prepare("DELETE FROM room_icons WHERE room_id = ?").bind(room).run();
  }
  return new Response(null, { status: 204 });
}

async function issueAccountSession(request, db, url, profileId, linked) {
  const name = sessionCookieName(url);
  const session = randomToken();
  const lifetime = 30 * 86400;
  const statements = [
    db.prepare("INSERT INTO profile_sessions (session_hash, profile_id, expires_at) VALUES (?, ?, ?)")
      .bind(await hash(session), profileId, Date.now() + lifetime * 1000),
  ];
  const previous = cookieValue(request, name);
  if (TOKEN.test(previous ?? "")) {
    const previousHash = await hash(previous);
    if (linked) {
      statements.push(db.prepare("UPDATE profiles SET session_hash = ? WHERE id = ? AND session_hash = ?")
        .bind("retired:" + crypto.randomUUID(), profileId, previousHash));
    }
    statements.push(db.prepare("UPDATE video_push_subscriptions SET session_hash = ? WHERE session_hash = ? AND profile_id = ?")
      .bind(await hash(session), previousHash, profileId));
    statements.push(db.prepare("DELETE FROM video_push_subscriptions WHERE session_hash = ?").bind(previousHash));
  }
  await db.batch(statements);
  return privateCookie(url, name, session, lifetime);
}

function emailCookieName(url) {
  return url.protocol === "https:" ? "__Host-holla-email" : "holla_email_local";
}

async function startEmail(request, env, url, profile, notification = false) {
  const data = await readData(request);
  const email = canonicalEmail(data.email);
  if (!email) throw new HttpError(400, "Enter a valid email address.");
  const link = notification || data.link === true;
  if (notification && !profile?.linked) throw new HttpError(403, "Sign in to manage notifications.");
  if (!notification && link && (!profile || profile.has_email)) throw new HttpError(403, "Open the profile you want to link.");
  const emailHash = await emailIdentity(env.EMAIL_IDENTITY_KEY, email);
  const notificationBox = notification ? await encryptAddress(env, profile.id, email) : null;
  if (notification && profile.has_email) {
    const signInHash = await env.DB.prepare("SELECT email_hash FROM profiles WHERE id = ?").bind(profile.id).first("email_hash");
    if (emailHash === signInHash) {
      await env.DB.prepare(`
        INSERT INTO video_email_subscriptions (profile_id, address_box, cursor) VALUES (?, ?, ?)
        ON CONFLICT (profile_id) DO UPDATE SET address_box = excluded.address_box, cursor = excluded.cursor
      `).bind(profile.id, notificationBox, Date.now()).run();
      return json({ notifications: true });
    }
  }
  const token = randomToken();
  const browser = randomToken();
  const now = Date.now();
  const inviteHash = typeof data.invite === "string" && TOKEN.test(data.invite) ? await hash(data.invite) : null;
  const publicRoom = typeof data.room === "string" && ID.test(data.room) ? data.room : null;
  const videoTarget = !notification && typeof data.videoTarget?.room === "string" && ID.test(data.videoTarget.room)
    && typeof data.videoTarget?.video === "string" && ID.test(data.videoTarget.video) ? data.videoTarget : null;
  try {
    await env.DB.prepare(`
      INSERT INTO email_signin_attempts
      (token_hash, email_hash, display_name, profile_id, browser_hash, invite_hash, public_room, requested_at, expires_at, notification_box, video_room, video_clip)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(await hash(token), emailHash, text(data.name, 32) || "Member",
      link ? profile.id : null, await hash(browser), inviteHash, publicRoom, now, now + emailLinkLifetime,
      notificationBox, videoTarget?.room ?? null, videoTarget?.video ?? null).run();
  } catch (error) {
    if (error.message.includes("email_signin_rate_limit")) {
      throw new HttpError(429, "Too many email requests. Try again later.");
    }
    throw error;
  }
  try {
    await sendEmailLink(env, email, token, link, notification);
  } catch (error) {
    console.error("Sign-in email delivery failed", { code: error.code });
    throw new HttpError(503, "Email delivery is unavailable right now. Try again later.");
  }
  return json({}, 202, { "Set-Cookie": privateCookie(url, emailCookieName(url), browser, 900) });
}

async function finishEmail(request, env, url, profile) {
  const { token, email: input } = await readData(request);
  if (typeof token !== "string" || !TOKEN.test(token)) throw new HttpError(400, "That email link is invalid.");
  const browser = cookieValue(request, emailCookieName(url));
  const browserHash = TOKEN.test(browser ?? "") ? await hash(browser) : null;
  const email = canonicalEmail(input);
  const emailHash = email ? await emailIdentity(env.EMAIL_IDENTITY_KEY, email) : null;
  const tokenHash = await hash(token);
  const now = Date.now();
  const attempt = await env.DB.prepare(`
    UPDATE email_signin_attempts SET used = 1
    WHERE token_hash = ? AND expires_at > ? AND used = 0
    AND (
      (profile_id IS NULL AND (browser_hash = ? OR email_hash = ?))
      OR (profile_id = ? AND browser_hash = ?)
    )
    RETURNING email_hash, display_name, profile_id, invite_hash, public_room, notification_box, video_room, video_clip
  `).bind(tokenHash, now, browserHash, emailHash, profile?.id ?? null, browserHash).first();
  if (!attempt) {
    const pending = await env.DB.prepare(`
      SELECT 1 FROM email_signin_attempts WHERE token_hash = ? AND expires_at > ? AND used = 0 AND profile_id IS NULL
    `).bind(tokenHash, now).first();
    if (pending) throw new HttpError(428, "Enter the email address that received this link.");
    throw new HttpError(400, "This email link expired, was used already, or needs to be opened in the original browser.");
  }

  const headers = new Headers();
  headers.append("Set-Cookie", privateCookie(url, emailCookieName(url), "", 0));
  if (attempt.notification_box) {
    if (!emailAlertsAvailable(env)) throw new HttpError(503, "Email notifications are unavailable right now.");
    const saved = await env.DB.prepare(`
      INSERT INTO video_email_subscriptions (profile_id, address_box, cursor)
      SELECT profile_id, notification_box, ? FROM email_signin_attempts
      WHERE token_hash = ? AND notification_box IS NOT NULL
      ON CONFLICT (profile_id) DO UPDATE SET address_box = excluded.address_box, cursor = excluded.cursor
    `).bind(now, tokenHash).run();
    if (!saved.meta.changes) throw new HttpError(400, "This verification is no longer available.");
    return json({ notifications: true }, 200, headers);
  }
  const profileId = await emailProfile(env.DB, attempt, profile);
  if (!profileId) throw new HttpError(409, "This email can’t be linked to this profile. Sign in with it separately.");
  const joined = await joinAfterEmail(env.DB, attempt, profileId);
  headers.append("Set-Cookie", await issueAccountSession(request, env.DB, url, profileId, Boolean(attempt.profile_id)));
  const unavailable = Boolean((attempt.invite_hash || attempt.public_room) && !joined);
  const videoTarget = attempt.video_clip && !unavailable ? { room: attempt.video_room, video: attempt.video_clip } : undefined;
  return json({ roomId: joined, unavailable, videoTarget }, 200, headers);
}

async function endAccountSession(request, db, url) {
  const name = sessionCookieName(url);
  const token = cookieValue(request, name);
  if (TOKEN.test(token ?? "")) {
    const sessionHash = await hash(token);
    await db.batch([
      db.prepare("DELETE FROM profile_sessions WHERE session_hash = ?").bind(sessionHash),
      db.prepare("UPDATE profiles SET session_hash = ? WHERE session_hash = ? AND (atproto_did IS NOT NULL OR email_hash IS NOT NULL)")
        .bind("retired:" + crypto.randomUUID(), sessionHash),
    ]);
  }
  return json({}, 200, { "Set-Cookie": privateCookie(url, name, "", 0) });
}

async function notificationSettings(request, env, url, profile, ip) {
  if (!profile?.linked) throw new HttpError(401, "Sign in to manage notifications.");
  const db = env.DB;
  const sessionHash = await hash(cookieValue(request, sessionCookieName(url)));
  const emailAvailable = emailAlertsAvailable(env) && emailEnabled(env, url);
  const pushKey = vapidPublicKey(env);
  const method = request.method;
  const path = url.pathname;
  if (path === "/api/notifications" && method === "GET") {
    const [email, push] = await Promise.all([
      db.prepare("SELECT 1 FROM video_email_subscriptions WHERE profile_id = ?").bind(profile.id).first(),
      db.prepare("SELECT 1 FROM video_push_subscriptions WHERE session_hash = ?").bind(sessionHash).first(),
    ]);
    return json({ emailAvailable, emailEnabled: Boolean(email), pushKey, pushEnabled: Boolean(push) });
  }
  if (path === "/api/notifications/email" && method === "POST" && emailAvailable) {
    await enforceRateLimit(env.EMAIL_SIGNIN_LIMIT, "start:" + ip, "Too many email requests. Try again in a minute.");
    return startEmail(request, env, url, profile, true);
  }
  if (path === "/api/notifications/email" && method === "DELETE") {
    await db.batch([
      db.prepare("DELETE FROM video_email_subscriptions WHERE profile_id = ?").bind(profile.id),
      db.prepare("UPDATE email_signin_attempts SET used = 1, notification_box = NULL WHERE profile_id = ? AND notification_box IS NOT NULL")
        .bind(profile.id),
    ]);
    return json({});
  }
  if (path === "/api/notifications/push" && method === "POST" && pushKey) {
    const data = await readData(request);
    const endpoint = pushEndpoint(data.endpoint);
    if (!endpoint) throw new HttpError(400, "This browser’s notification service is unsupported.");
    const now = Date.now();
    const result = await db.prepare(`
      INSERT INTO video_push_subscriptions (endpoint, profile_id, session_hash, cursor)
      SELECT ?, ?, ?, ? WHERE EXISTS (
        SELECT 1 FROM profile_sessions WHERE session_hash = ? AND profile_id = ? AND expires_at > ?
      ) AND (
        EXISTS (SELECT 1 FROM video_push_subscriptions WHERE endpoint = ? AND profile_id = ?)
        OR (SELECT COUNT(*) FROM video_push_subscriptions WHERE profile_id = ?) < 4
      )
      ON CONFLICT (endpoint) DO UPDATE SET session_hash = excluded.session_hash
      WHERE video_push_subscriptions.profile_id = excluded.profile_id
    `).bind(endpoint.href, profile.id, sessionHash, now, sessionHash, profile.id, now,
      endpoint.href, profile.id, profile.id).run();
    if (!result.meta.changes) throw new HttpError(409, "Couldn’t enable this browser. Sign in again or disable notifications on another device.");
    return json({});
  }
  if (path === "/api/notifications/push" && method === "DELETE") {
    await db.prepare("DELETE FROM video_push_subscriptions WHERE profile_id = ? AND session_hash = ?")
      .bind(profile.id, sessionHash).run();
    return json({});
  }
  throw new HttpError(404, "Notifications are unavailable here.");
}

async function newProfile(db, name, url) {
  if (!name) throw new HttpError(400, "Enter your display name.");
  const id = crypto.randomUUID();
  const token = randomToken();
  const insert = db.prepare("INSERT INTO profiles (id, session_hash, name) VALUES (?, ?, ?)")
    .bind(id, await hash(token), name);
  const secure = url.protocol === "https:" ? "; Secure" : "";
  return { id, insert, cookie: sessionCookieName(url) + "=" + token + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000" + secure };
}

function localDemo(env, url) {
  return env.LOCAL_DEMO === "true" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

const appOwner = db => db.prepare("SELECT profile_id FROM app_owner WHERE singleton = 1").first();

async function setUpOwner(request, env, url, profile) {
  if (!env.OWNER_SETUP_KEY || await appOwner(env.DB)) {
    throw new HttpError(403, "Owner setup is closed.");
  }
  const data = await readData(request);
  const [provided, expected] = await Promise.all([digest(text(data.key, 256)), digest(env.OWNER_SETUP_KEY)]);
  if (!crypto.subtle.timingSafeEqual(provided, expected)) throw new HttpError(403, "That owner setup key doesn’t match.");

  const identity = profile ?? await newProfile(env.DB, text(data.name, 32), url);
  const claim = env.DB.prepare("INSERT INTO app_owner (singleton, profile_id) VALUES (1, ?)").bind(identity.id);
  try {
    await env.DB.batch(identity.insert ? [identity.insert, claim] : [claim]);
  } catch (error) {
    if (await appOwner(env.DB)) throw new HttpError(403, "Owner setup is closed.");
    throw error;
  }
  return json({ id: identity.id }, 201, identity.cookie ? { "Set-Cookie": identity.cookie } : {});
}

async function createRoom(request, env, url, profile) {
  if (!localDemo(env, url)) {
    const owner = profile && await appOwner(env.DB);
    if (!owner || owner.profile_id !== profile.id) throw new HttpError(403, "Only the app owner can create rooms.");
  }
  const data = await readData(request);
  const name = text(data.room, 48);
  if (!name) throw new HttpError(400, "Give your room a name.");
  const identity = profile ?? await newProfile(env.DB, text(data.name, 32), url);
  const id = crypto.randomUUID();
  const token = randomToken();
  const now = Date.now();
  const statements = [
    env.DB.prepare("INSERT INTO rooms (id, name, owner_id, invite_hash, invite_expires, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(id, name, identity.id, await hash(token), now + INVITE_LIFETIME, now),
    env.DB.prepare("INSERT INTO members (profile_id, room_id, video_seen_at) VALUES (?, ?, ?)").bind(identity.id, id, now),
  ];
  if (identity.insert) statements.unshift(identity.insert);
  await env.DB.batch(statements);
  return json({ id, token }, 201, identity.cookie ? { "Set-Cookie": identity.cookie } : {});
}

function joinUnavailable(publicJoin) {
  return new HttpError(404, publicJoin ? "This room is no longer public." : "This invite has expired or been replaced. Ask the room owner for a new one.");
}

function membershipInsert(db, profileId, publicJoin, values) {
  const criterion = publicJoin ? "id = ? AND is_public = 1" : "invite_hash = ? AND invite_expires > ?";
  return db.prepare(`
    INSERT INTO members (profile_id, room_id, public_only, video_seen_at)
    SELECT ?, id, ?, ? FROM rooms WHERE ${criterion}
    ON CONFLICT (profile_id, room_id) DO UPDATE SET public_only = MIN(members.public_only, excluded.public_only)
    RETURNING room_id
  `).bind(profileId, Number(publicJoin), Date.now(), ...values);
}

async function joinAfterEmail(db, attempt, profileId) {
  if (!attempt.invite_hash && !attempt.public_room) return null;
  const publicJoin = !attempt.invite_hash;
  const values = publicJoin ? [attempt.public_room] : [attempt.invite_hash, Date.now()];
  return await membershipInsert(db, profileId, publicJoin, values).first("room_id");
}

async function joinRoom(request, db, url, profile) {
  const data = await readData(request);
  const publicJoin = typeof data.room === "string";
  if (publicJoin ? !ID.test(data.room) : !TOKEN.test(data.token ?? "")) {
    throw new HttpError(400, publicJoin ? "That room is invalid." : "That invite link is invalid.");
  }
  const values = publicJoin ? [data.room] : [await hash(data.token), Date.now()];
  const identity = profile ?? await newProfile(db, text(data.name, 32), url);
  const statement = membershipInsert(db, identity.id, publicJoin, values);
  const statements = [statement];
  if (identity.insert) {
    statements.unshift(identity.insert);
    // A room made private during a join must not leave a new profile behind.
    statements.push(db.prepare("DELETE FROM profiles WHERE id = ? AND NOT EXISTS (SELECT 1 FROM members WHERE profile_id = ?)")
      .bind(identity.id, identity.id));
  }
  const results = await db.batch(statements);
  const room = results[identity.insert ? 1 : 0].results[0];
  if (!room) throw joinUnavailable(publicJoin);
  return json({ id: room.room_id }, 200, identity.cookie ? { "Set-Cookie": identity.cookie } : {});
}

async function listRooms(env, profile, local, url) {
  const db = env.DB;
  const [owner, directory, memberships] = await Promise.all([
    local ? null : appOwner(db),
    db.prepare(`
      SELECT r.id, r.name, r.is_public, EXISTS (SELECT 1 FROM room_icons WHERE room_id = r.id) AS has_icon
      FROM rooms r WHERE r.is_public = 1 ORDER BY r.created_at DESC, r.id
    `).all(),
    profile ? db.prepare(`
      SELECT r.id, r.name, r.is_public, r.owner_id = m.profile_id AS owned, m.video_seen_at,
        EXISTS (SELECT 1 FROM room_icons WHERE room_id = r.id) AS has_icon, (
        SELECT MAX(c.updated_at) FROM clips c WHERE c.room_id = r.id AND c.state = 'ready'
        AND c.author_id <> m.profile_id AND c.updated_at > m.video_seen_at
      ) AS unread_at FROM members m
      JOIN rooms r ON r.id = m.room_id WHERE m.profile_id = ? ORDER BY r.created_at DESC
    `).bind(profile.id).all() : null,
  ]);
  return json({
    rooms: memberships?.results ?? [],
    publicRooms: directory.results,
    profile,
    local,
    webmentionsAvailable: Boolean(webmentionEndpoint(env)),
    canCreateRoom: local || Boolean(profile && owner?.profile_id === profile.id),
    accountAvailable: accountsEnabled(env),
    emailAvailable: emailEnabled(env, url),
    ownerSetupAvailable: !local && !owner && Boolean(env.OWNER_SETUP_KEY),
  });
}

async function updateVisibility(request, env, url, room, profile, member, ctx) {
  const owner = localDemo(env, url) ? profile.id : (await appOwner(env.DB))?.profile_id;
  if (member.owner_id !== profile.id || owner !== profile.id) {
    throw new HttpError(403, "Only the owner can change room visibility.");
  }
  const data = await readData(request);
  if (typeof data.public !== "boolean") throw new HttpError(400, "Choose public or private.");
  const statements = [
    env.DB.prepare("UPDATE rooms SET is_public = ? WHERE id = ?").bind(Number(data.public), room),
  ];
  if (!data.public) {
    statements.push(env.DB.prepare("DELETE FROM members WHERE room_id = ? AND public_only = 1").bind(room));
  }
  await env.DB.batch(statements);
  publishRoomUpdate(ctx, env, room);
  return json({ public: data.public });
}

async function enforceRateLimit(limiter, key, message) {
  const { success } = await limiter.limit({ key });
  if (!success) throw new HttpError(429, message, { "Retry-After": "60" });
}

async function shareVideo(request, env, url) {
  const [, , room, clip, detail, ...extra] = url.pathname.split("/");
  if (!ID.test(room ?? "") || !ID.test(clip ?? "") || extra.length
    || (detail !== undefined && !["poster.jpg", "embed", "replies"].includes(detail))) {
    throw new HttpError(404, "Video link not found.");
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    throw new HttpError(405, "Open this link to view the video.", { Allow: "GET, HEAD" });
  }
  const ip = request.headers.get("CF-Connecting-IP") ?? "local";
  await enforceRateLimit(env.API_READ_LIMIT, "video-share:" + ip, "Too many requests. Try again in a minute.");
  if (detail === "poster.jpg") return showPoster(request, env.DB, room, clip, true);
  // Only a ready clip in a public room can contribute content to the share preview.
  const preview = await env.DB.prepare(`
    SELECT r.name, c.caption, c.created_at, original.id AS reply_to_id,
      COALESCE(p.custom_name, p.atproto_name, p.name) AS author, EXISTS (
      SELECT 1 FROM clip_posters p WHERE p.room_id = c.room_id AND p.clip_id = c.id
    ) AS has_poster
    FROM rooms r JOIN clips c ON c.room_id = r.id
    JOIN profiles p ON p.id = c.author_id
    LEFT JOIN clips original ON original.room_id = c.room_id AND original.id = c.reply_to_id AND original.state = 'ready'
    WHERE r.id = ? AND r.is_public = 1 AND c.id = ? AND c.state = 'ready'
  `).bind(room, clip).first();
  const canonical = new URL("/watch/" + room + "/" + clip, env.ACCOUNT_ORIGIN || url.origin);
  const endpoint = webmentionEndpoint(env);
  if (detail === "replies") {
    if (!preview || !endpoint) throw new HttpError(404, "Web replies are unavailable for this video.");
    if (request.method === "HEAD") return new Response(null, { headers: { "Cache-Control": "no-store" } });
    try {
      return json({ replies: await fetchWebmentionReplies(canonical.href) });
    } catch {
      throw new HttpError(502, "Couldn’t load replies. Try again.");
    }
  }
  if (detail === "embed") {
    if (!preview) throw new HttpError(404, "Video not found.");
    const profile = await profileFor(env.DB, request, url);
    const member = profile && await env.DB.prepare("SELECT 1 FROM members WHERE room_id = ? AND profile_id = ?")
      .bind(room, profile.id).first();
    const media = member ? "/api/rooms/" + room + "/clips/" + clip : "";
    return videoEmbedPage(request, canonical, media, Boolean(preview.has_poster));
  }
  return videoSharePage(env.ASSETS, request, canonical, preview, endpoint);
}

const clipDetails = `
  SELECT c.id, c.caption, c.created_at, c.updated_at AS available_at, c.author_id, COALESCE(p.custom_name, p.atproto_name, p.name) AS author,
    EXISTS (SELECT 1 FROM profile_photos WHERE profile_id = c.author_id) AS author_has_photo,
    EXISTS (SELECT 1 FROM clip_posters WHERE room_id = c.room_id AND clip_id = c.id) AS has_poster,
    c.reply_to_id, COALESCE(rp.custom_name, rp.atproto_name, rp.name) AS reply_author, original.caption AS reply_caption
  FROM clips c JOIN profiles p ON c.author_id = p.id
  LEFT JOIN clips original ON original.room_id = c.room_id AND original.id = c.reply_to_id AND original.state = 'ready'
  LEFT JOIN profiles rp ON rp.id = original.author_id
  WHERE c.room_id = ? AND c.state = 'ready'
`;

async function listClips(db, room, url) {
  const before = url.searchParams.get("before");
  const around = url.searchParams.get("around");
  if ((before !== null && !ID.test(before)) || (around !== null && (!ID.test(around) || before !== null))) {
    throw new HttpError(400, "Invalid page.");
  }
  if (around) {
    const anchor = await db.prepare("SELECT id, created_at FROM clips WHERE room_id = ? AND id = ? AND state = 'ready'")
      .bind(room, around).first();
    if (!anchor) throw new HttpError(404, "This video is no longer available.");
    const [older, newer] = await Promise.all([
      db.prepare(clipDetails + " AND (c.created_at, c.id) <= (?, ?) ORDER BY c.created_at DESC, c.id DESC LIMIT 11")
        .bind(room, anchor.created_at, anchor.id).all(),
      db.prepare(clipDetails + " AND (c.created_at, c.id) > (?, ?) ORDER BY c.created_at ASC, c.id ASC LIMIT 11")
        .bind(room, anchor.created_at, anchor.id).all(),
    ]);
    const clips = [...newer.results.slice(0, 10).reverse(), ...older.results.slice(0, 10)];
    if (!clips.some(clip => clip.id === around)) throw new HttpError(404, "This video is no longer available.");
    return json({ clips, more: older.results.length > 10, newer: newer.results.length > 10 });
  }
  const params = [room];
  let where = "";
  if (before) {
    where = "AND (c.created_at, c.id) < (SELECT created_at, id FROM clips WHERE room_id = ? AND id = ?)";
    params.push(room, before);
  }
  const { results } = await db.prepare(clipDetails + where + " ORDER BY c.created_at DESC, c.id DESC LIMIT 21")
    .bind(...params).all();
  return json({ clips: results.slice(0, 20), more: results.length > 20 });
}

const clipKey = (room, id) => room + "/" + id;
const clipRow = (db, room, id) => db.prepare("SELECT * FROM clips WHERE room_id = ? AND id = ?").bind(room, id).first();

async function uploadClip(request, env, room, id, profile, ctx) {
  const type = request.headers.get("Content-Type")?.split(";")[0].trim();
  const size = Number(request.headers.get("Content-Length"));
  if (!["video/mp4", "video/webm"].includes(type)) throw new HttpError(415, "Choose an MP4 or WebM video.");
  if (!request.body || !Number.isSafeInteger(size) || size < 1 || size > MAX_CLIP_BYTES) {
    throw new HttpError(413, "Clips must be between 1 byte and 25 MB.");
  }
  let caption;
  try {
    caption = text(decodeURIComponent(request.headers.get("X-Clip-Caption") ?? ""), 200);
  } catch {
    throw new HttpError(400, "Invalid caption.");
  }
  const replyTo = request.headers.get("X-Clip-Reply-To");
  if (replyTo !== null && (!ID.test(replyTo) || replyTo === id)) throw new HttpError(400, "Invalid video reply.");
  const now = Date.now();
  const clip = await clipRow(env.DB, room, id);
  if (!clip) {
    try {
      const inserted = await env.DB.prepare(`
        INSERT INTO clips (room_id, id, author_id, caption, media_type, size, state, updated_at, created_at, reply_to_id)
        SELECT ?, ?, ?, ?, ?, ?, 'uploading', ?, ?, ?
        WHERE NOT EXISTS (SELECT 1 FROM clips WHERE room_id = ? AND id = ?)
        AND (? IS NULL OR EXISTS (SELECT 1 FROM clips WHERE room_id = ? AND id = ? AND state = 'ready'))
      `).bind(room, id, profile.id, caption, type, size, now, now, replyTo, room, id, replyTo, room, replyTo).run();
      if (!inserted.meta.changes) {
        if (replyTo && (await clipRow(env.DB, room, replyTo))?.state !== "ready") {
          throw new HttpError(404, "The video you’re replying to is no longer available.");
        }
        throw new HttpError(409, "This clip is being sent. Try again in a moment.");
      }
    } catch (error) {
      const dailyLimits = {
        author_daily_upload_limit: "You’ve reached your 24-hour video limit. Try again later.",
        room_daily_upload_limit: "This room has reached its 24-hour video limit. Try again later.",
        app_daily_upload_limit: "Holla Back has reached its 24-hour video limit. Try again later.",
      };
      for (const [code, message] of Object.entries(dailyLimits)) {
        if (error.message.includes(code)) throw new HttpError(429, message);
      }
      if (error.message.includes("room_storage_limit")) throw new HttpError(507, "This room reached its 250 MB video limit.");
      if (error.message.includes("app_storage_limit")) throw new HttpError(507, "The pilot reached its video storage limit.");
      throw error;
    }
  } else {
    if (clip.state === "deleted" || clip.author_id !== profile.id || clip.size !== size || clip.media_type !== type
      || clip.caption !== caption || clip.reply_to_id !== replyTo) {
      throw new HttpError(409, "Choose the video again to start a new upload.");
    }
    if (clip.state === "ready") return json({ id });
    const acquired = await env.DB.prepare(`
      UPDATE clips SET updated_at = ? WHERE room_id = ? AND id = ? AND state = 'uploading' AND updated_at <= ?
    `).bind(now, room, id, now - UPLOAD_WINDOW).run();
    if (!acquired.meta.changes) throw new HttpError(409, "This clip is being sent. Try again in a moment.");
  }

  try {
    const key = clipKey(room, id);
    const options = { onlyIf: { etagDoesNotMatch: "*" }, httpMetadata: { contentType: type } };
    const stored = await env.VIDEOS.put(key, request.body, options) ?? await env.VIDEOS.head(key);
    if (!stored || stored.size !== size) throw new Error("Stored video length mismatch.");
    await env.DB.prepare("UPDATE clips SET state = 'ready', updated_at = ? WHERE room_id = ? AND id = ? AND state = 'uploading'")
      .bind(Date.now(), room, id).run();
  } catch (error) {
    await env.DB.prepare("UPDATE clips SET updated_at = ? WHERE room_id = ? AND id = ? AND state = 'uploading' AND updated_at = ?")
      .bind(Date.now() - UPLOAD_WINDOW, room, id, now).run();
    throw error;
  }
  publishRoomUpdate(ctx, env, room);
  return json({ id }, 201);
}

async function savePoster(request, env, room, id, profile, ctx) {
  const db = env.DB;
  const clip = await clipRow(db, room, id);
  if (clip?.state !== "ready" || clip.author_id !== profile.id) throw new HttpError(404, "Video not found.");
  if (request.headers.get("Content-Type") !== "image/jpeg") throw new HttpError(415, "Choose a JPEG poster.");
  const size = Number(request.headers.get("Content-Length"));
  if (!Number.isInteger(size) || size < 5 || size > MAX_POSTER_BYTES) {
    throw new HttpError(413, "The poster must be 32 KB or smaller.");
  }
  const body = await request.arrayBuffer();
  const bytes = new Uint8Array(body);
  if (bytes.length !== size || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff
    || bytes[size - 2] !== 0xff || bytes[size - 1] !== 0xd9) {
    throw new HttpError(400, "That poster is not a JPEG image.");
  }

  try {
    // Recheck the clip at write time so a deletion racing with this request cannot leave a poster behind.
    const saved = await db.prepare(`
      INSERT INTO clip_posters (room_id, clip_id, jpeg)
      SELECT c.room_id, c.id, ? FROM clips c
      WHERE c.room_id = ? AND c.id = ? AND c.author_id = ? AND c.state = 'ready'
      AND NOT EXISTS (SELECT 1 FROM clip_posters WHERE room_id = c.room_id AND clip_id = c.id)
    `).bind(body, room, id, profile.id).run();
    if (saved.meta.changes) publishRoomUpdate(ctx, env, room);
  } catch (error) {
    if (error.message.includes("poster_storage_limit")) throw new HttpError(507, "Poster storage is full.");
    throw error;
  }
  return new Response(null, { status: 204 });
}

const mediaHeaders = {
  "Cache-Control": "private, no-store",
  "Cloudflare-CDN-Cache-Control": "no-store",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
};

function fromApp(request, url) {
  const origin = request.headers.get("Origin");
  if (origin !== null && origin !== url.origin) return false;

  const site = request.headers.get("Sec-Fetch-Site");
  if (site !== null) return site === "same-origin";
  if (origin === url.origin) return true;

  // Older browsers can send a same-origin referrer without sending Fetch Metadata.
  const referer = request.headers.get("Referer");
  return referer !== null && URL.parse(referer)?.origin === url.origin;
}

async function showPoster(request, db, room, id, publicPreview = false) {
  const head = request.method === "HEAD";
  const column = head ? "length(p.jpeg) AS size" : "p.jpeg";
  const poster = await db.prepare(`
    SELECT ${column} FROM clip_posters p
    JOIN clips c ON c.room_id = p.room_id AND c.id = p.clip_id
    WHERE p.room_id = ? AND p.clip_id = ? AND c.state = 'ready'
    AND (? = 0 OR EXISTS (SELECT 1 FROM rooms r WHERE r.id = c.room_id AND r.is_public = 1))
  `).bind(room, id, Number(publicPreview)).first();
  if (!poster) throw new HttpError(404, "Poster not found.");
  const body = head ? null : Uint8Array.from(poster.jpeg);
  return new Response(body, {
    headers: {
      ...mediaHeaders,
      "Cross-Origin-Resource-Policy": publicPreview ? "cross-origin" : "same-origin",
      "Content-Type": "image/jpeg",
      "Content-Length": String(poster.size ?? body.length),
    },
  });
}

function byteRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header ?? "");
  if (!match || !(match[1] || match[2])) return null;
  if (!match[1]) {
    const length = Math.min(Number(match[2]), size);
    return length ? { offset: size - length, length } : false;
  }
  const offset = Number(match[1]);
  const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return offset <= end ? { offset, length: end - offset + 1 } : false;
}

async function playClip(request, env, room, id) {
  const clip = await clipRow(env.DB, room, id);
  if (clip?.state !== "ready") throw new HttpError(404, "Video not found.");
  const range = byteRange(request.headers.get("Range"), clip.size);
  const headers = {
    ...mediaHeaders,
    "Content-Type": clip.media_type,
    "Accept-Ranges": "bytes",
  };
  if (range === false) return new Response(null, { status: 416, headers: { ...headers, "Content-Range": "bytes */" + clip.size } });
  if (range) headers["Content-Range"] = "bytes " + range.offset + "-" + (range.offset + range.length - 1) + "/" + clip.size;
  headers["Content-Length"] = String(range?.length ?? clip.size);
  const status = range ? 206 : 200;
  if (request.method === "HEAD") return new Response(null, { status, headers });
  const object = await env.VIDEOS.get(clipKey(room, id), range ? { range } : undefined);
  if (!object) throw new HttpError(404, "Video not found.");
  return new Response(object.body, { status, headers });
}

async function removeClip(env, room, id) {
  await env.VIDEOS.delete(clipKey(room, id));
  await env.DB.prepare("UPDATE clips SET state = 'deleted', caption = '' WHERE room_id = ? AND id = ? AND state = 'deleting'").bind(room, id).run();
}

async function deleteClip(env, room, id, profile, member, ctx) {
  const clip = await clipRow(env.DB, room, id);
  if (!clip || clip.state === "deleted") return json({ id });
  if ((clip.author_id !== profile.id && member.owner_id !== profile.id) || clip.state === "uploading") throw new HttpError(404, "Video not found.");
  await env.DB.prepare("UPDATE clips SET state = 'deleting', updated_at = ? WHERE room_id = ? AND id = ? AND state = 'ready'")
    .bind(Date.now(), room, id).run();
  await removeClip(env, room, id);
  publishRoomUpdate(ctx, env, room);
  return json({ id });
}

async function cleanUploads(env) {
  const cutoff = Date.now() - CLEANUP_AGE;
  const { results } = await env.DB.prepare(`
    SELECT room_id, id FROM clips WHERE state = 'deleting' OR (state = 'uploading' AND updated_at < ?) LIMIT 50
  `).bind(cutoff).all();
  for (const clip of results) {
    const row = await env.DB.prepare(`
      UPDATE clips SET state = 'deleting' WHERE room_id = ? AND id = ?
      AND (state = 'deleting' OR (state = 'uploading' AND updated_at < ?)) RETURNING id
    `).bind(clip.room_id, clip.id, cutoff).first();
    if (row) await removeClip(env, clip.room_id, clip.id);
  }
}

async function route(request, env, ctx) {
  const url = new URL(request.url);
  if (url.pathname.startsWith("/watch/")) return shareVideo(request, env, url);
  const { pathname } = url;
  const { method } = request;
  const read = method === "GET" || method === "HEAD";
  if (!read && request.headers.get("Origin") !== url.origin) {
    throw new HttpError(403, "Open Holla Back to make changes.");
  }

  // Cloudflare sets this header at the edge. Wrangler uses the shared local key.
  const ip = request.headers.get("CF-Connecting-IP") ?? "local";
  await enforceRateLimit(read ? env.API_READ_LIMIT : env.API_WRITE_LIMIT, ip, "Too many requests. Try again in a minute.");
  if (method === "POST" && (pathname === "/api/join" || pathname === "/api/owner/setup")) {
    await enforceRateLimit(env.JOIN_LIMIT, pathname + ":" + ip, "Too many attempts. Try again in a minute.");
  }

  if (pathname.startsWith("/api/account/email/")) {
    if (!emailEnabled(env, url)) throw new HttpError(404, "Email sign-in is unavailable here.");
    if (method === "POST" && pathname === "/api/account/email/start") {
      await enforceRateLimit(env.EMAIL_SIGNIN_LIMIT, "start:" + ip, "Too many email requests. Try again in a minute.");
      return startEmail(request, env, url, await profileFor(env.DB, request, url));
    }
    if (method === "POST" && pathname === "/api/account/email/finish") {
      await enforceRateLimit(env.EMAIL_SIGNIN_LIMIT, "finish:" + ip, "Too many attempts. Try again in a minute.");
      return finishEmail(request, env, url, await profileFor(env.DB, request, url));
    }
  }

  if (pathname.startsWith("/api/account/")) {
    if ((!accountsEnabled(env) && !emailEnabled(env, url)) || url.origin !== env.ACCOUNT_ORIGIN) throw new HttpError(404, "Sign-in is unavailable here.");
    if (method === "POST" && pathname === "/api/account/sign-out") return endAccountSession(request, env.DB, url);
    if (!accountsEnabled(env)) throw new HttpError(404, "Bluesky sign-in is unavailable here.");
    if (method === "GET" && ["/api/account/client-metadata.json", "/api/account/jwks.json"].includes(pathname)) {
      return oauthMetadata(env, pathname);
    }
    if (method === "POST" && pathname === "/api/account/start") {
      await enforceRateLimit(env.JOIN_LIMIT, pathname + ":" + ip, "Too many sign-in attempts. Try again in a minute.");
      return startAccount(request, env, url, await profileFor(env.DB, request, url));
    }
    if (method === "GET" && pathname === "/api/account/callback") {
      return finishAccount(request, env, url, await profileFor(env.DB, request, url));
    }
  }

  const [, api, rooms, room, action, id, detail, ...extra] = pathname.split("/");
  const clipList = action === "clips" && id === undefined && method === "GET";
  const clipRoute = action === "clips" && ID.test(id ?? "");
  const posterRoute = clipRoute && detail === "poster";
  if (read && clipRoute && ID.test(room ?? "") && !fromApp(request, url)) {
    throw new HttpError(403, "Open Holla Back to watch this video.");
  }

  const profile = await profileFor(env.DB, request, url);
  if (pathname === "/api/notifications" || pathname.startsWith("/api/notifications/")) {
    return notificationSettings(request, env, url, profile, ip);
  }
  if (method === "POST" && ["/api/profile", "/api/profile/bluesky"].includes(pathname)) {
    if (pathname === "/api/profile/bluesky") {
      await enforceRateLimit(env.JOIN_LIMIT, "bluesky-profile:" + ip, "Too many profile updates. Try again later.");
    }
    return updateProfile(request, env.DB, profile, pathname === "/api/profile/bluesky");
  }
  if (pathname === "/api/profile/photo") {
    if (read && !fromApp(request, url)) throw new HttpError(403, "Open Holla Back to see this photo.");
    return profilePhoto(request, env.DB, profile, profile?.id);
  }
  if (pathname === "/api/rooms" && method === "GET") return listRooms(env, profile, localDemo(env, url), url);
  if (pathname === "/api/rooms" && method === "POST") return createRoom(request, env, url, profile);
  if (pathname === "/api/owner/setup" && method === "POST") return setUpOwner(request, env, url, profile);
  if (pathname === "/api/join" && method === "POST") return joinRoom(request, env.DB, url, profile);

  if (api !== "api" || rooms !== "rooms" || !ID.test(room ?? "") || (detail !== undefined && !posterRoute) || extra.length) throw new HttpError(404, "Page not found.");
  if (action === "icon" && !id && read) {
    if (!fromApp(request, url)) throw new HttpError(403, "Open Holla Back to see this room icon.");
    return showRoomIcon(request, env.DB, room, profile);
  }
  const member = await env.DB.prepare(`
    SELECT r.owner_id, r.is_public, m.profile_id
    FROM rooms r LEFT JOIN members m ON m.room_id = r.id AND m.profile_id = ?
    WHERE r.id = ?
  `).bind(profile?.id ?? null, room).first();
  const publicRead = member?.is_public && (clipList || (clipRoute && read));
  if (!member?.profile_id && !publicRead) {
    if (!profile) throw new HttpError(401, "Join this room to continue.");
    throw new HttpError(404, "Room not found.");
  }

  if (action === "icon" && !id && (method === "PUT" || method === "DELETE")) {
    return changeRoomIcon(request, env.DB, room, profile, member);
  }
  if (action === "updates" && !id && method === "GET") {
    if (request.headers.get("Origin") !== url.origin) throw new HttpError(403, "Open Holla Back to follow room updates.");
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") throw new HttpError(426, "Connect with a WebSocket.");
    const sessionHash = await hash(cookieValue(request, sessionCookieName(url)));
    return env.ROOM_UPDATES.getByName(room).fetch("https://room-updates.internal", {
      headers: {
        Upgrade: "websocket", "X-Holla-Session": sessionHash,
        "X-Holla-Room": room, "X-Holla-Name": encodeURIComponent(profile.name),
      },
    });
  }
  if (action === "seen" && !id && method === "POST") {
    const { timestamp } = await readData(request);
    if (!Number.isSafeInteger(timestamp) || timestamp < 0) throw new HttpError(400, "Invalid view time.");
    await env.DB.prepare("UPDATE members SET video_seen_at = MAX(video_seen_at, ?) WHERE profile_id = ? AND room_id = ?")
      .bind(Math.min(timestamp, Date.now()), profile.id, room).run();
    return json({});
  }
  if (action === "photos" && method === "GET" && ID.test(id ?? "")) {
    if (!fromApp(request, url)) throw new HttpError(403, "Open Holla Back to see this photo.");
    return profilePhoto(request, env.DB, profile, id, room);
  }
  if (posterRoute) {
    if (read) return showPoster(request, env.DB, room, id);
    if (method === "PUT") return savePoster(request, env, room, id, profile, ctx);
    throw new HttpError(404, "Page not found.");
  }

  if (action === "visibility" && !id && method === "POST") return updateVisibility(request, env, url, room, profile, member, ctx);
  if (action === "invite" && !id && method === "POST") {
    if (member.owner_id !== profile.id) throw new HttpError(403, "Only the room owner can create a new invite link.");
    const token = randomToken();
    await env.DB.prepare("UPDATE rooms SET invite_hash = ?, invite_expires = ? WHERE id = ?")
      .bind(await hash(token), Date.now() + INVITE_LIFETIME, room).run();
    return json({ token });
  }
  if (clipList) return listClips(env.DB, room, url);
  if (clipRoute) {
    if (read) return playClip(request, env, room, id);
    if (method === "PUT") {
      const message = "Too many video uploads. Try again in a minute.";
      await enforceRateLimit(env.UPLOAD_LIMIT, "profile:" + profile.id, message);
      await enforceRateLimit(env.UPLOAD_LIMIT, "ip:" + ip, message);
      await enforceRateLimit(env.ROOM_UPLOAD_LIMIT, room, "This room is receiving videos too quickly. Try again in a minute.");
      return uploadClip(request, env, room, id, profile, ctx);
    }
    if (method === "DELETE") return deleteClip(env, room, id, profile, member, ctx);
  }
  throw new HttpError(404, "Page not found.");
}

export default {
  async fetch(request, env, ctx) {
    try {
      return await route(request, env, ctx);
    } catch (error) {
      if (error instanceof HttpError) return json({ error: error.message }, error.status, error.headers);
      console.error("Request failed", { name: error.name, code: error.cause?.code });
      return json({ error: "Something went wrong. Try again." }, 500);
    }
  },
  async scheduled(controller, env) {
    if (controller.cron === "*/5 * * * *") {
      await deliverVideoAlerts(env);
      return;
    }
    await cleanUploads(env);
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare("DELETE FROM oauth_attempts WHERE expires_at <= ?").bind(now),
      env.DB.prepare("DELETE FROM email_signin_attempts WHERE requested_at <= ?").bind(now - 86_400_000),
      env.DB.prepare("DELETE FROM profile_sessions WHERE expires_at <= ?").bind(now),
      env.DB.prepare("DELETE FROM video_email_budget WHERE day < ?").bind(Math.floor(now / 86_400_000) - 2),
    ]);
  },
};
