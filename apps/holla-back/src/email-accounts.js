const encoder = new TextEncoder();
export const emailLinkLifetime = 15 * 60 * 1000;

export function emailEnabled(env, url) {
  return Boolean(env.SIGNIN_EMAIL && env.EMAIL_IDENTITY_KEY && env.ACCOUNT_ORIGIN === url.origin);
}

export function canonicalEmail(value) {
  if (typeof value !== "string") return null;
  const email = value.trim();
  const match = /^([a-z0-9_+%-]+(?:\.[a-z0-9_+%-]+)*)@([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)$/i.exec(email);
  if (!match || email.length > 254 || match[1].length > 64) return null;
  return match[1] + "@" + match[2].toLowerCase();
}

export async function emailIdentity(secret, email) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const digest = await crypto.subtle.sign("HMAC", key, encoder.encode(email));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function sendEmailLink(env, email, token, link, notification = false) {
  const url = new URL(env.ACCOUNT_ORIGIN);
  url.hash = new URLSearchParams({ [notification ? "verify-alerts" : "email"]: token }).toString();
  const action = notification ? "Confirm your Holla Back notification email"
    : link ? "Link your email to Holla Back" : "Sign in to Holla Back";
  const instructions = link ? "Open this link in the same browser you used to request it." : "Open this link and confirm to sign in.";
  const note = "The link works once and expires in 15 minutes. If you didn’t request it, you can ignore this email.";
  await env.SIGNIN_EMAIL.send({
    from: { email: "holla-back@notifications.gil.dev", name: "Holla Back" },
    to: email,
    subject: action,
    text: action + "\n\n" + instructions + "\n" + url.href + "\n\n" + note,
    html: "<p>" + instructions + '</p><p><a href="' + url.href + '">' + action + "</a></p><p>" + note + "</p>",
  });
}

export async function emailProfile(db, attempt, profile) {
  if (attempt.profile_id) {
    if (profile?.id !== attempt.profile_id) return null;
    try {
      return await db.prepare(`
        UPDATE profiles SET email_hash = ?
        WHERE id = ? AND (email_hash IS NULL OR email_hash = ?)
        RETURNING id
      `).bind(attempt.email_hash, profile.id, attempt.email_hash).first("id");
    } catch (error) {
      if (error.message.includes("UNIQUE constraint failed: profiles.email_hash")) return null;
      throw error;
    }
  }

  await db.prepare(`
    INSERT INTO profiles (id, session_hash, name, email_hash)
    VALUES (?, ?, ?, ?)
    ON CONFLICT (email_hash) WHERE email_hash IS NOT NULL DO NOTHING
  `).bind(crypto.randomUUID(), "email:" + crypto.randomUUID(), attempt.display_name, attempt.email_hash).run();
  return db.prepare("SELECT id FROM profiles WHERE email_hash = ?").bind(attempt.email_hash).first("id");
}
