const encoder = new TextEncoder();

export const inviteTokenPattern = /^[A-Za-z0-9_-]{43}$/;

export const addressFields = {
  name: 120,
  email: 254,
  address1: 200,
  address2: 200,
  city: 120,
  region: 120,
  postalCode: 32,
  country: 120,
};

const optionalAddressFields = new Set(["email", "address2"]);
const fieldsThatAllowNotApplicable = new Set(["address2", "region", "postalCode"]);

export function parseAddress(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const address = {};
  for (const [field, maxLength] of Object.entries(addressFields)) {
    const optional = optionalAddressFields.has(field);
    const value = optional && input[field] === undefined ? "" : input[field];
    if (typeof value !== "string" || value.length > maxLength || /[\x00-\x1f\x7f]/u.test(value)) {
      return null;
    }
    const trimmed = value.trim();
    if (!trimmed && !optional) return null;
    address[field] = fieldsThatAllowNotApplicable.has(field) && trimmed.toUpperCase() === "N/A" ? "" : trimmed;
  }
  if (address.email && !/^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/u.test(address.email)) return null;
  return address;
}

export function submissionMetadata({ id, submitted_at, key_id }) {
  return encoder.encode(JSON.stringify([1, id, submitted_at, key_id]));
}

export async function keyId(publicKeyBytes) {
  const digest = await crypto.subtle.digest("SHA-256", publicKeyBytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function base64(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}

export async function sealAddress(address, publicKeyText, id) {
  const publicKeyBytes = Uint8Array.from(atob(publicKeyText), (char) => char.charCodeAt(0));
  const publicKey = await crypto.subtle.importKey(
    "spki", publicKeyBytes, { name: "RSA-OAEP", hash: "SHA-256" }, false, ["wrapKey"],
  );
  const dataKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const metadata = { id, submitted_at: new Date().toISOString(), key_id: await keyId(publicKeyBytes) };
  const [ciphertext, wrappedKey] = await Promise.all([
    crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: submissionMetadata(metadata) },
      dataKey,
      encoder.encode(JSON.stringify(address)),
    ),
    crypto.subtle.wrapKey("raw", dataKey, publicKey, { name: "RSA-OAEP" }),
  ]);

  return { ...metadata, iv: base64(iv), wrapped_key: base64(wrappedKey), ciphertext: base64(ciphertext) };
}
