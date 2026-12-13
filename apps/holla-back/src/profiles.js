const maxPhotoBytes = 32768;

export async function readPhoto(response, allowWebp = false) {
  const type = response.headers.get("Content-Type")?.split(";")[0];
  if (type !== "image/jpeg" && !(allowWebp && type === "image/webp")) {
    await response.body?.cancel();
    return null;
  }
  const reader = response.body?.getReader();
  if (!reader) return null;
  const bytes = new Uint8Array(maxPhotoBytes);
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.length > bytes.length) {
      await reader.cancel();
      return null;
    }
    bytes.set(value, size);
    size += value.length;
  }
  const jpeg = size >= 5 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
    && bytes[size - 2] === 0xff && bytes[size - 1] === 0xd9;
  const webp = size >= 12 && new TextDecoder().decode(bytes.subarray(0, 4)) === "RIFF"
    && new TextDecoder().decode(bytes.subarray(8, 12)) === "WEBP";
  if (type === "image/jpeg" ? !jpeg : !webp) return null;
  return bytes.buffer.slice(0, size);
}

export async function syncBlueskyProfile(db, id, did, initial = false) {
  if (initial && await db.prepare("SELECT atproto_handle FROM profiles WHERE id = ?").bind(id).first("atproto_handle")) return;
  const signal = AbortSignal.timeout(4000);
  const url = new URL("https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile");
  url.searchParams.set("actor", did);
  const response = await fetch(url, { signal, redirect: "manual" });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("Bluesky profile unavailable.");
  }
  const profile = await response.json();
  if (profile.did !== did || typeof profile.handle !== "string" || !/^[a-z0-9.-]{1,253}$/i.test(profile.handle)) {
    throw new Error("Unexpected Bluesky profile.");
  }
  const name = typeof profile.displayName === "string" ? profile.displayName.trim().slice(0, 64) : "";
  const statements = [db.prepare("UPDATE profiles SET atproto_handle = ?, atproto_name = ? WHERE id = ? AND atproto_did = ?")
    .bind(profile.handle, name || profile.handle, id, did)];
  if (profile.avatar) {
    const avatar = URL.parse(profile.avatar);
    if (avatar?.origin === "https://cdn.bsky.app" && !avatar.username && !avatar.password
      && avatar.pathname.startsWith("/img/avatar/plain/" + did + "/")) {
      avatar.pathname = avatar.pathname.replace("/img/avatar/", "/img/avatar_thumbnail/");
      avatar.search = "";
      avatar.hash = "";
      const image = await fetch(avatar, { signal, redirect: "manual", headers: { Accept: "image/webp, image/jpeg" } });
      if (!image.ok) {
        await image.body?.cancel();
        throw new Error("Bluesky photo unavailable.");
      }
      const type = image.headers.get("Content-Type")?.split(";")[0];
      const photo = await readPhoto(image, true);
      if (!photo) throw new Error("Unsupported Bluesky photo.");
      statements.push(db.prepare(`
        INSERT INTO profile_photos (profile_id, image, media_type, source) VALUES (?, ?, ?, 'bluesky')
        ON CONFLICT (profile_id) DO UPDATE SET image = excluded.image, media_type = excluded.media_type
        WHERE profile_photos.source = 'bluesky'
      `).bind(id, photo, type));
    }
  } else {
    statements.push(db.prepare("DELETE FROM profile_photos WHERE profile_id = ? AND source = 'bluesky'").bind(id));
  }
  await db.batch(statements);
}
