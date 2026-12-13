export const hollaBackUrl = "https://holla.gil.dev/";

const roomOrClipId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export async function getLatestPublicVideo() {
  const options = {
    credentials: "omit",
    redirect: "manual",
    signal: AbortSignal.timeout(2500),
  } as const;

  try {
    const directory = await fetch(new URL("api/rooms", hollaBackUrl), options);
    if (!directory.ok) return null;

    // Match the room Holla Back opens for visitors.
    const room = (await directory.json()).publicRooms?.[0];
    if (typeof room?.id !== "string" || !roomOrClipId.test(room.id)) return null;

    const feed = await fetch(new URL(`api/rooms/${room.id}/clips`, hollaBackUrl), options);
    if (!feed.ok) return null;

    const clip = (await feed.json()).clips?.[0];
    if (typeof clip?.id !== "string" || !roomOrClipId.test(clip.id)) return null;

    const url = new URL(`watch/${room.id}/${clip.id}`, hollaBackUrl).href;
    return {
      url,
      caption: typeof clip.caption === "string" ? clip.caption.trim() : "",
      poster: clip.has_poster === 1 ? `${url}/poster.jpg` : null,
    };
  } catch {
    return null;
  }
}
