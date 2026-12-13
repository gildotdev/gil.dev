import { JoseKey, NodeOAuthClient, requestLocalLock } from "@atproto/oauth-client-node";

const scope = "atproto";
const attemptLifetime = 10 * 60 * 1000;
const callbackPath = "/api/account/callback";
const metadataPath = "/api/account/client-metadata.json";
const providerOrigins = new Set(["https://bsky.social", "https://public.api.bsky.app", "https://plc.directory"]);

function allowedProvider(url) {
  return !url.username && !url.password && (providerOrigins.has(url.origin)
    || (url.protocol === "https:" && !url.port && url.hostname.endsWith(".bsky.network")));
}

async function providerFetch(input, init) {
  const request = new Request(input, { ...init, redirect: "manual" });
  if (!allowedProvider(new URL(request.url))) throw new Error("Unsupported AT Protocol account host.");
  const response = await fetch(request);
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    throw new Error("Unexpected AT Protocol endpoint redirect.");
  }
  return response;
}

async function resolveHandle(handle, options) {
  const endpoint = new URL("https://public.api.bsky.app/xrpc/com.atproto.identity.resolveHandle");
  endpoint.searchParams.set("handle", handle);
  const response = await providerFetch(endpoint, { signal: options?.signal });
  if (!response.ok) return null;
  const { did } = await response.json();
  return typeof did === "string" && /^did:plc:[a-z2-7]{24}$/.test(did) ? did : null;
}

async function resolveDid(did, options) {
  if (!/^did:plc:[a-z2-7]{24}$/.test(did)) throw new Error("Unsupported AT Protocol identity.");
  const endpoint = new URL("/" + encodeURIComponent(did), "https://plc.directory");
  const response = await providerFetch(endpoint, { signal: options?.signal });
  if (!response.ok) throw new Error("AT Protocol identity not found.");
  const document = await response.json();
  if (document.id !== did || !Array.isArray(document.service)) throw new Error("Invalid AT Protocol identity document.");
  return document;
}

function clientMetadata(origin) {
  return {
    client_id: origin + metadataPath,
    client_name: "Holla Back",
    client_uri: origin + "/",
    redirect_uris: [origin + callbackPath],
    jwks_uri: origin + "/api/account/jwks.json",
    scope,
    application_type: "web",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "private_key_jwt",
    token_endpoint_auth_signing_alg: "ES256",
    dpop_bound_access_tokens: true,
  };
}

async function oauthClient(env, browserHash) {
  const origin = env.ACCOUNT_ORIGIN;
  const key = await JoseKey.fromJWK(JSON.parse(env.ATPROTO_PRIVATE_JWK));
  // Holla Back uses OAuth to verify identity. Provider tokens live only for this callback.
  const sessions = new Map();
  return new NodeOAuthClient({
    clientMetadata: clientMetadata(origin),
    keyset: [key],
    requestLock: requestLocalLock,
    fetch: providerFetch,
    // Use the Workers-compatible fetch adapter for both identity lookups.
    handleResolver: { resolve: resolveHandle },
    didResolver: { resolve: resolveDid },
    stateStore: {
      async set(state, data) {
        await env.DB.prepare("INSERT INTO oauth_attempts (state, browser_hash, payload, expires_at) VALUES (?, ?, ?, ?)")
          .bind(state, browserHash, JSON.stringify(data), Date.now() + attemptLifetime).run();
      },
      async get(state) {
        const row = await env.DB.prepare(
          "DELETE FROM oauth_attempts WHERE state = ? AND browser_hash = ? AND expires_at > ? RETURNING payload"
        ).bind(state, browserHash, Date.now()).first();
        return row ? JSON.parse(row.payload) : undefined;
      },
      // Retrieving a row consumes it atomically.
      async del() {},
    },
    sessionStore: {
      async set(did, session) { sessions.set(did, session); },
      async get(did) { return sessions.get(did); },
      async del(did) { sessions.delete(did); },
    },
  });
}

export const accountsEnabled = env => Boolean(env.ACCOUNT_ORIGIN && env.ATPROTO_PRIVATE_JWK);

export async function oauthMetadata(env, path) {
  const payload = path === metadataPath
    ? clientMetadata(env.ACCOUNT_ORIGIN)
    : { keys: [(await JoseKey.fromJWK(JSON.parse(env.ATPROTO_PRIVATE_JWK))).publicJwk] };
  return Response.json(payload, { headers: { "Cache-Control": "public, max-age=300" } });
}

export async function startAccountLogin(env, browserHash, handle, profileId, link) {
  const client = await oauthClient(env, browserHash);
  const did = await resolveHandle(handle);
  if (!did) throw new Error("AT Protocol handle not found.");
  const url = await client.authorize(did, { scope, state: JSON.stringify({ handle, did, profileId, link }) });
  if (!allowedProvider(url)) throw new Error("Unsupported AT Protocol authorization host.");
  return url.href;
}

export async function verifyAccountLogin(env, browserHash, params) {
  const client = await oauthClient(env, browserHash);
  const { session, state } = await client.callback(params);
  // The official client verifies the issuer against the DID document before returning the session.
  const verified = JSON.parse(state);
  if (session.did !== verified.did) throw new Error("The selected AT Protocol account changed during sign-in.");
  return verified;
}

export async function accountProfile(db, { did, handle, profileId, link }, current) {
  if ((current?.id ?? null) !== profileId) throw new Error("The browser profile changed during sign-in.");
  let account = await db.prepare("SELECT id FROM profiles WHERE atproto_did = ?").bind(did).first();
  if (link) {
    if (!current || (account && account.id !== current.id)) throw new Error("That identity is already linked to another profile.");
    const updated = await db.prepare(`
      UPDATE profiles SET atproto_did = ?
      WHERE id = ? AND (atproto_did IS NULL OR atproto_did = ?) RETURNING id
    `).bind(did, current.id, did).first();
    if (!updated) throw new Error("This profile already has a different identity.");
    return updated.id;
  }
  if (!account) {
    await db.prepare(`
      INSERT INTO profiles (id, session_hash, name, atproto_did) VALUES (?, ?, ?, ?)
      ON CONFLICT (atproto_did) WHERE atproto_did IS NOT NULL DO NOTHING
    `).bind(crypto.randomUUID(), "unlinked:" + crypto.randomUUID(), handle.slice(0, 32), did).run();
    account = await db.prepare("SELECT id FROM profiles WHERE atproto_did = ?").bind(did).first();
  }
  return account.id;
}
