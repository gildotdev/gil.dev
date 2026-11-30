import { env } from "cloudflare:workers";
import { inviteTokenPattern, parseAddress, sealAddress } from "../../lib/address-book.mjs";

export const prerender = false;

const MAX_BODY_BYTES = 8192;
const NOTIFICATION_SENDER = "address-book@notifications.gil.dev";

function json(status, body) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

async function readSubmission(request) {
  const reader = request.body.getReader();
  const buffer = new Uint8Array(MAX_BODY_BYTES);
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (length + value.byteLength > buffer.byteLength) {
        await reader.cancel();
        return null;
      }
      buffer.set(value, length);
      length += value.byteLength;
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length)));
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

async function notifyAddressSaved({ name, email }) {
  try {
    await env.ADDRESS_BOOK_EMAIL.send({
      from: NOTIFICATION_SENDER,
      to: env.ADDRESS_BOOK_NOTIFY_TO,
      subject: "New gil.dev address book submission",
      text: `A new mailing address was saved to your gil.dev address book.\n\nName: ${name}\nEmail: ${email || "Not provided"}`,
    });
  } catch {
    console.error(JSON.stringify({ event: "address_book_notification_failed" }));
  }
}

export async function POST({ request, url, locals }) {
  if (request.headers.get("Origin") !== url.origin) {
    return json(403, { error: "Open the invitation link to submit your address." });
  }
  if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json" || !request.body) {
    return json(415, { error: "Submit your address from the invitation form." });
  }
  if (!env.ADDRESS_BOOK || !inviteTokenPattern.test(env.ADDRESS_BOOK_INVITE ?? "") || !env.ADDRESS_BOOK_PUBLIC_KEY) {
    return json(503, { error: "The address book is unavailable. Please try again later." });
  }

  const submission = await readSubmission(request);
  if (typeof submission?.invite !== "string" || !inviteTokenPattern.test(submission.invite)) {
    return json(403, { error: "This invitation link is invalid or has expired." });
  }
  const encoder = new TextEncoder();
  if (!crypto.subtle.timingSafeEqual(encoder.encode(submission.invite), encoder.encode(env.ADDRESS_BOOK_INVITE))) {
    return json(403, { error: "This invitation link is invalid or has expired." });
  }

  const address = parseAddress(submission.address);
  if (!address) {
    return json(400, { error: "Fill in the required fields and check your email address if you entered one." });
  }
  if (typeof submission.id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(submission.id)) {
    return json(400, { error: "Reload the invitation and try again." });
  }

  let changes;
  try {
    const row = await sealAddress(address, env.ADDRESS_BOOK_PUBLIC_KEY, submission.id);
    const result = await env.ADDRESS_BOOK.prepare(
      "INSERT INTO address_submissions (id, submitted_at, key_id, wrapped_key, iv, ciphertext) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING",
    ).bind(row.id, row.submitted_at, row.key_id, row.wrapped_key, row.iv, row.ciphertext).run();
    changes = result.meta.changes;
  } catch {
    console.error(JSON.stringify({ event: "address_book_write_failed" }));
    return json(503, { error: "Your address could not be saved. Please try again." });
  }

  if (changes > 0 && env.ADDRESS_BOOK_EMAIL && env.ADDRESS_BOOK_NOTIFY_TO) {
    locals.cfContext.waitUntil(notifyAddressSaved(address));
  }
  return json(201, { saved: true });
}
