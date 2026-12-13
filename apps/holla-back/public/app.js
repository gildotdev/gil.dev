import { composeCameras } from "./dual-camera.js";
import { LiveRecording } from "./live-recording.js";

const $ = id => document.getElementById(id);
const icon = name => '<svg class="icon" aria-hidden="true"><use href="#' + name + '"/></svg>';
const directory = { id: null, name: "Public rooms" };
const state = { rooms: [], publicRooms: [], room: directory, visiting: false, profile: null, accountAvailable: false, blueskyAvailable: false, emailAvailable: false, canCreateRoom: false, ownerSetupAvailable: false, invites: new Map(), clips: [], more: false, historyExpanded: false, historyWindow: false };
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const dialog = $("dialog");
const dialogContent = $("dialog-content");
const maxBytes = 25_000_000;
const maxPosterBytes = 32_000;
const recordId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const conversation = $("conversation");
const feed = $("feed");
const latestVideos = $("latest-videos");
const olderVideos = button("Load older videos", "button secondary more", () => void loadOlder());
const legacyFrames = new IntersectionObserver(entries => {
  for (const { target, isIntersecting } of entries) {
    if (!isIntersecting) continue;
    legacyFrames.unobserve(target);
    target.preload = "metadata";
  }
}, { root: conversation });
let disposeDialog = () => {};
let noticeTimer;
let feedRequest = 0;
let feedBusy = false;
let feedQueued = false;
let roomSocket;
let roomReconnect;
const liveRecording = new LiveRecording({
  panel: $("live-recording"), label: $("live-label"), button: $("watch-live"), video: $("live-video"), unmute: $("unmute-live"),
  send(type, fields) {
    if (roomSocket?.readyState !== WebSocket.OPEN) return false;
    roomSocket.send(JSON.stringify({ type, ...fields }));
    return true;
  },
  notice: notify,
});

async function api(path, options) {
  const response = await fetch("/api" + path, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error ?? "Couldn’t reach Holla Back. Try again.");
    error.status = response.status;
    throw error;
  }
  return data;
}

const post = (path, data) => api(path, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
});
const roomPath = (room = state.room) => "/rooms/" + room.id;
const videoHash = target => new URLSearchParams(target).toString();
const videoLink = (room, id) => location.origin + "/watch/" + room.id + "/" + id;

function watchTarget() {
  const [, route, room, video, extra] = location.pathname.split("/");
  return route === "watch" && extra === undefined && recordId.test(room ?? "") && recordId.test(video ?? "")
    ? { room, video } : null;
}

function currentLink() {
  const target = watchTarget();
  return location.hash.slice(1) || (target ? videoHash(target) : "");
}

function clearVideoLink() {
  if (watchTarget() || new URLSearchParams(location.hash.slice(1)).has("video")) {
    history.replaceState(null, "", "/" + location.search);
  }
}

function notify(message) {
  const notice = $("notice");
  notice.hidden = false;
  notice.textContent = message;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { notice.hidden = true; }, 4800);
}

function element(tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value) node.textContent = value;
  return node;
}

const avatarText = (name, fallback = "✳") => Array.from(name.trim())[0]?.toLocaleUpperCase() ?? fallback;

function userAvatar(name, url) {
  const avatar = element("span", "user-avatar", avatarText(name));
  avatar.setAttribute("aria-hidden", "true");
  if (url) addAvatarImage(avatar, url);
  return avatar;
}

function addAvatarImage(avatar, url) {
  const image = element("img");
  image.alt = "";
  image.loading = "lazy";
  image.addEventListener("error", () => image.remove(), { once: true });
  image.src = url;
  avatar.append(image);
}

function roomAvatar(room, avatar = element("span", "room-avatar")) {
  avatar.setAttribute("aria-hidden", "true");
  if (room.id) avatar.textContent = avatarText(room.name);
  else avatar.innerHTML = icon("globe");
  if (room.has_icon) addAvatarImage(avatar, "/api" + roomPath(room) + "/icon");
  return avatar;
}

function button(label, className, click) {
  const node = element("button", className, label);
  node.type = "button";
  node.addEventListener("click", click);
  return node;
}

function toggleSidebar(open) {
  $("sidebar").classList.toggle("open", open);
  $("mobile-menu").setAttribute("aria-expanded", String(open));
}

function roomButton(room, subtitle, action, active = false) {
  const row = button("", active ? "room selected" : "room", action);
  if (active) row.setAttribute("aria-current", "true");
  const labels = element("span");
  labels.append(element("strong", "", room.name), element("small", "", subtitle));
  row.append(roomAvatar(room), labels);
  return row;
}

const visibilityLabel = room => room.is_public ? "Public room" : "Private room";

function joinedRoomButton(room) {
  return roomButton(room, visibilityLabel(room) + (room.unread_at ? " · New video" : ""),
    () => {
      clearVideoLink();
      void selectRoom(room);
    }, room.id === state.room.id);
}

function renderRooms() {
  const memberRooms = new Map(state.rooms.map(room => [room.id, room]));
  const publicButtons = () => state.publicRooms.map(room => {
    const membership = memberRooms.get(room.id);
    return membership ? joinedRoomButton(membership)
      : roomButton(room, "Public room", () => {
        clearVideoLink();
        void selectRoom(room, { visiting: true });
      }, room.id === state.room.id);
  });
  const privateRooms = state.rooms.filter(room => !room.is_public);
  $("public-rooms").replaceChildren(...publicButtons());
  $("rooms").replaceChildren(...privateRooms.map(joinedRoomButton));
  $("your-rooms").hidden = !privateRooms.length && !state.canCreateRoom;
  $("sidebar-public-empty").hidden = Boolean(state.publicRooms.length);
  $("directory-rooms").replaceChildren(...publicButtons());
  const empty = $("directory-empty");
  empty.hidden = Boolean(state.publicRooms.length);
  empty.textContent = state.rooms.length || state.canCreateRoom
    ? "No public rooms yet."
    : "No public rooms yet. Open a room invite to join.";
}

function renderHeader() {
  const { room, visiting } = state;
  const inRoom = Boolean(room.id);
  roomAvatar(room, $("header-avatar"));
  $("room-title").textContent = room.name;
  $("room-detail").textContent = inRoom ? visibilityLabel(room) : "";
  $("room-detail").hidden = !inRoom;
  $("refresh-room").hidden = !inRoom;
  $("invite-room").hidden = !room.owned;
  $("edit-room-icon").hidden = !room.owned;
  $("room-visibility").hidden = !room.owned || !state.canCreateRoom;
  $("new-room-small").hidden = !state.canCreateRoom;
  $("new-room-header").hidden = inRoom || !state.canCreateRoom;
  $("sign-in-header").hidden = (inRoom && !visiting) || !state.accountAvailable || Boolean(state.profile);
  $("sidebar-account").hidden = !state.profile;
  const accountMenu = $("account-menu");
  if (state.profile) {
    const { name, has_photo: hasPhoto } = state.profile;
    accountMenu.replaceChildren(userAvatar(name, hasPhoto && "/api/profile/photo"), element("span", "", name));
  }
  $("directory").hidden = inRoom;
  $("join-to-post").hidden = !visiting;
  feed.hidden = !inRoom;
  $("composer").hidden = !inRoom || visiting;
}

function replyReference(clip) {
  if (!clip.reply_author) return element("p", "reply-reference", "Reply to an unavailable video");
  const label = "Reply to " + clip.reply_author + (clip.reply_caption ? " · " + clip.reply_caption : "");
  const link = element("a", "reply-reference", label);
  link.href = videoLink(state.room, clip.reply_to_id);
  link.addEventListener("click", event => {
    if (event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      void focusVideo(clip.reply_to_id);
    }
  });
  return link;
}

function clipCard(clip, existing) {
  const own = clip.author_id === state.profile?.id;
  const name = own ? clip.author + " (you)" : clip.author;
  const avatarUrl = !state.visiting && clip.author_has_photo && "/api" + roomPath() + "/photos/" + clip.author_id;
  const clipUrl = "/api" + roomPath() + "/clips/" + clip.id;
  if (existing) {
    const video = existing.querySelector("video");
    const author = existing.querySelector("strong");
    const avatar = existing.querySelector(".user-avatar");
    if (clip.has_poster && !video.poster) {
      legacyFrames.unobserve(video);
      video.poster = clipUrl + "/poster";
    }
    if (author.textContent !== name || avatar.querySelector("img")?.getAttribute("src") !== (avatarUrl || undefined)) {
      author.textContent = name;
      avatar.replaceWith(userAvatar(clip.author, avatarUrl));
      video.setAttribute("aria-label", "Video from " + clip.author);
    }
    if (clip.reply_to_id) {
      const previous = existing.querySelector(".reply-reference");
      const reference = replyReference(clip);
      if (previous.tagName !== reference.tagName || previous.textContent !== reference.textContent) previous.replaceWith(reference);
    }
    return existing;
  }

  const article = element("article", own ? "clip own" : "clip");
  article.dataset.clip = clip.id;
  article.tabIndex = -1;
  const byline = element("div", "clip-author");
  const names = element("div");
  names.append(element("strong", "", name), element("small", "", dateFormat.format(clip.created_at)));
  byline.append(userAvatar(clip.author, avatarUrl), names);

  const video = document.createElement("video");
  video.controls = true;
  video.playsInline = true;
  video.preload = "none";
  video.src = clipUrl;
  if (clip.has_poster) video.poster = clipUrl + "/poster";
  else legacyFrames.observe(video);
  video.setAttribute("aria-label", "Video from " + clip.author);
  video.addEventListener("error", () => notify("This video couldn’t play. Check your connection and browser video support."));
  article.append(byline);
  if (clip.reply_to_id) article.append(replyReference(clip));
  article.append(video);
  if (clip.caption) article.append(element("p", "", clip.caption));
  const actions = element("div", "clip-actions");
  if (!state.visiting) actions.append(button("Reply", "clip-action", () => openReply(clip)));
  actions.append(button("Share link", "clip-action", () => openVideoShare(clip, state.room)));
  if (!state.visiting && (own || state.room.owned)) actions.append(button("Delete video", "remove", () => openDelete(clip, state.room)));
  article.append(actions);
  if (state.room.is_public && state.webmentionsAvailable) article.append(webReplies(clip));
  return article;
}

function webReplies(clip) {
  const path = videoLink(state.room, clip.id) + "/replies";
  const section = element("details", "web-replies");
  const summary = element("summary", "", "Replies from other sites");
  const content = element("div");
  const status = element("p");
  status.setAttribute("role", "status");
  section.append(summary, content);

  let loading = false;
  async function load() {
    if (loading) return;
    loading = true;
    status.textContent = "Loading replies…";
    content.replaceChildren(status);
    try {
      const response = await fetch(path);
      if (!response.ok) throw new Error();
      const { replies } = await response.json();
      if (!replies.length) {
        status.textContent = "No replies from other sites yet.";
        return;
      }
      const list = element("ul", "web-reply-list");
      for (const reply of replies) {
        const item = element("li");
        const link = element("a", "", reply.author);
        link.href = reply.url;
        link.rel = "ugc nofollow";
        item.append(link);
        if (reply.published) {
          const date = element("time", "", dateFormat.format(new Date(reply.published)));
          date.dateTime = reply.published;
          item.append(date);
        }
        item.append(element("p", "", reply.text));
        list.append(item);
      }
      content.replaceChildren(list);
    } catch {
      status.textContent = "Couldn’t load replies.";
      content.append(button("Try again", "clip-action", load));
    } finally {
      loading = false;
    }
  }
  section.addEventListener("toggle", () => { if (section.open) void load(); });
  return section;
}

function renderFeed() {
  const existing = new Map([...feed.querySelectorAll("[data-clip]")].map(card => [card.dataset.clip, card]));
  const nodes = [...state.clips].reverse().map(clip => clipCard(clip, existing.get(clip.id)));
  if (state.more) nodes.unshift(olderVideos);
  if (!nodes.length) {
    if (feed.firstElementChild?.matches("div.empty")) return;
    const empty = element("div", "empty");
    const mark = element("span", "room-avatar");
    mark.innerHTML = icon("camera");
    empty.append(mark, element("h2", "", state.visiting ? "No videos yet" : "Send the first video"));
    if (!state.visiting) empty.append(element("p", "", "Record a message or share a clip from your device."));
    nodes.push(empty);
  }
  const keep = new Set(nodes);
  for (const child of [...feed.children]) {
    if (keep.has(child)) continue;
    const video = child.querySelector("video");
    if (video) legacyFrames.unobserve(video);
    child.remove();
  }
  // Keep existing players attached while new cards arrive or history is prepended.
  let next = feed.firstChild;
  for (const node of nodes) {
    if (node === next) next = next.nextSibling;
    else feed.insertBefore(node, next);
  }
}

async function loadOlder() {
  const before = state.clips.at(-1)?.id;
  if (!before) return;
  const request = ++feedRequest;
  feedBusy = true;
  olderVideos.disabled = true;
  try {
    const { clips, more } = await api(roomPath() + "/clips?before=" + before);
    if (request !== feedRequest) return;
    const previousHeight = conversation.scrollHeight;
    const previousTop = conversation.scrollTop;
    state.clips.push(...clips);
    state.more = more;
    state.historyExpanded = true;
    renderFeed();
    conversation.scrollTop = conversation.scrollHeight - previousHeight + previousTop;
  } catch (error) {
    if (request === feedRequest) notify(error.message);
  } finally {
    olderVideos.disabled = false;
    finishFeedRequest(request);
  }
}

function scrolledToLatest() {
  return conversation.scrollHeight - conversation.scrollTop - conversation.clientHeight < 48;
}

function markFeedSeen() {
  if (document.hidden || dialog.open || state.visiting) return;
  const room = state.room;
  const seen = Math.max(0, ...state.clips.filter(clip => clip.author_id !== state.profile?.id).map(clip => clip.available_at || 0));
  if (seen <= (room.video_seen_at ?? 0)) return;
  const profileId = state.profile?.id;
  void post(roomPath(room) + "/seen", { timestamp: seen }).then(() => {
    if (state.profile?.id !== profileId) return;
    room.video_seen_at = Math.max(seen, room.video_seen_at ?? 0);
    if (room.unread_at && room.unread_at <= seen) {
      room.unread_at = null;
      renderRooms();
    }
  }).catch(() => {});
}

function jumpToLatest() {
  latestVideos.hidden = true;
  conversation.scrollTop = conversation.scrollHeight;
  markFeedSeen();
}

function setHistoryWindow(older) {
  state.historyWindow = older;
  latestVideos.textContent = older ? "Back to latest" : "New videos · Jump to latest";
  latestVideos.hidden = !older;
}

function playLinkedVideo(card) {
  const video = card.querySelector("video");
  if (!video.paused && !video.ended) return;

  if (!card.querySelector(".linked-playback")) {
    const control = button("Play", "button secondary linked-playback", () => {
      video.muted = false;
      void video.play().catch(() => {});
    });
    const updateControl = () => {
      const playing = !video.paused && !video.ended;
      control.textContent = playing ? "Unmute" : "Play";
      control.hidden = playing && !video.muted;
      if (control.hidden && document.activeElement === control) video.focus({ preventScroll: true });
    };
    for (const event of ["play", "pause", "ended", "volumechange"]) {
      video.addEventListener(event, updateControl);
    }
    card.querySelector(".clip-actions").prepend(control);
  }
  if (document.hidden || matchMedia("(prefers-reduced-motion: reduce)").matches) return;

  video.muted = true;
  void video.play().catch(() => {
    if (video.paused) video.muted = false;
  });
}

async function focusVideo(id, { autoplay = false } = {}) {
  const target = () => feed.querySelector(`[data-clip="${CSS.escape(id)}"]`);
  if (!target()) {
    const request = ++feedRequest;
    feedBusy = true;
    try {
      const { clips, more, newer } = await api(roomPath() + "/clips?around=" + encodeURIComponent(id));
      if (request !== feedRequest) return false;
      state.clips = clips;
      state.more = more;
      state.historyExpanded = true;
      setHistoryWindow(newer);
      renderFeed();
    } catch (error) {
      if (request === feedRequest) {
        // A link can point at a deleted video even while the room is still accessible.
        if (!state.clips.length) await refreshFeed();
        notify(error.message);
      }
      return false;
    } finally {
      finishFeedRequest(request);
    }
  }
  const card = target();
  if (!card) return false;
  const replies = card.querySelector(".web-replies");
  if (autoplay && replies) replies.open = true;
  card.focus({ preventScroll: true });
  card.scrollIntoView({ block: "center" });
  if (autoplay) playLinkedVideo(card);
  return true;
}

function isOlder(clip, reference) {
  return clip.created_at < reference.created_at || (clip.created_at === reference.created_at && clip.id < reference.id);
}

async function refreshFeed({ automatic = false, removedId, latestWindow = false } = {}) {
  const room = state.room;
  if (!room.id || (automatic && (document.hidden || feedBusy))) return;
  const request = ++feedRequest;
  feedBusy = true;
  const path = roomPath(room) + "/clips";
  try {
    let { clips, more } = await api(path);
    if (request !== feedRequest) return;
    const previous = state.clips.filter(clip => clip.id !== removedId);
    const atLatest = latestWindow || !previous.length || (!dialog.open && scrolledToLatest()
      && ![...feed.querySelectorAll("video")].some(video => !video.paused && !video.ended));
    if (!latestWindow && (state.historyExpanded || !atLatest) && previous.length) {
      // Bridge any gap after returning to a room that received more than one page of videos.
      while (more && isOlder(previous[0], clips.at(-1))) {
        const older = await api(path + "?before=" + clips.at(-1).id);
        if (request !== feedRequest) return;
        clips.push(...older.clips);
        more = older.more;
      }
      const loadedHistory = more ? previous.filter(clip => isOlder(clip, clips.at(-1))) : [];
      if (loadedHistory.length) {
        clips.push(...loadedHistory);
        more = state.more;
      }
    }
    const known = new Set(previous.map(clip => clip.id));
    const hasNew = clips.some(clip => !known.has(clip.id) && clip.author_id !== state.profile?.id
      && clip.available_at > (room.video_seen_at ?? 0));
    const latestChanged = clips[0]?.id !== previous[0]?.id;
    state.clips = clips;
    state.more = more;
    if (latestWindow) {
      state.historyExpanded = false;
      setHistoryWindow(false);
    }
    renderFeed();
    if (atLatest && (latestWindow || latestChanged || !latestVideos.hidden)) jumpToLatest();
    else if (atLatest) markFeedSeen();
    else if (hasNew) {
      latestVideos.hidden = false;
    }
  } catch (error) {
    if (request !== feedRequest) return;
    if (error.status === 404 || error.status === 401) {
      await selectRoom(directory);
      await updateRooms(null, { home: true }).catch(() => {});
      notify("You no longer have access to that room.");
      return;
    }
    if (!feed.children.length) feed.append(element("p", "empty", "Couldn’t load videos. Use Refresh to try again."));
    if (!automatic) notify(error.message);
  } finally {
    finishFeedRequest(request);
  }
}

function finishFeedRequest(request) {
  if (request !== feedRequest) return;
  feedBusy = false;
  if (feedQueued) refreshOpenRoom();
}

function refreshOpenRoom() {
  if (!state.room.id || state.historyWindow) return;
  if (document.hidden || feedBusy) {
    feedQueued = true;
    return;
  }
  feedQueued = false;
  void refreshFeed({ automatic: true });
}

function closeRoomUpdates() {
  clearTimeout(roomReconnect);
  roomReconnect = null;
  const socket = roomSocket;
  roomSocket = null;
  socket?.close();
  liveRecording.reset();
}

function connectRoomUpdates(room, retries = 0) {
  if (!room.id || state.room !== room || state.visiting || !navigator.onLine) return;
  const url = new URL("/api" + roomPath(room) + "/updates", location.origin);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(url);
  roomSocket = socket;
  socket.addEventListener("open", () => {
    if (roomSocket !== socket) return;
    retries = 0;
    liveRecording.announceBroadcast();
    refreshOpenRoom();
  });
  socket.addEventListener("message", event => {
    if (roomSocket !== socket) return;
    if (event.data === "changed") refreshOpenRoom();
    else void liveRecording.handle(JSON.parse(event.data));
  });
  socket.addEventListener("close", event => {
    if (roomSocket !== socket) return;
    roomSocket = null;
    liveRecording.reset();
    if (event.code === 1008) {
      refreshOpenRoom();
      return;
    }
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(retries, 5));
    roomReconnect = setTimeout(() => {
      roomReconnect = null;
      connectRoomUpdates(room, retries + 1);
    }, delay + Math.random() * 200);
  });
}

async function selectRoom(room, { visiting = false, videoId = null } = {}) {
  ++feedRequest;
  closeRoomUpdates();
  state.room = room;
  state.visiting = visiting;
  state.clips = [];
  state.more = false;
  state.historyExpanded = false;
  feedBusy = false;
  feedQueued = false;
  setHistoryWindow(false);
  legacyFrames.disconnect();
  feed.replaceChildren();
  conversation.scrollTop = 0;
  if (room.id) localStorage.setItem("holla-room", room.id);
  else localStorage.removeItem("holla-room");
  toggleSidebar(false);
  renderRooms();
  renderHeader();
  if (videoId) {
    await focusVideo(videoId, { autoplay: true });
    if (state.room === room) connectRoomUpdates(room);
  } else {
    connectRoomUpdates(room);
    await refreshFeed();
  }
}

async function updateRooms(id = state.room.id, { home = false, videoId = null } = {}) {
  const session = await api("/rooms");
  state.rooms = session.rooms;
  state.publicRooms = session.publicRooms ?? [];
  state.profile = session.profile;
  state.blueskyAvailable = session.accountAvailable;
  state.emailAvailable = session.emailAvailable;
  state.webmentionsAvailable = session.webmentionsAvailable;
  state.accountAvailable = state.blueskyAvailable || state.emailAvailable;
  state.canCreateRoom = session.canCreateRoom;
  state.ownerSetupAvailable = session.ownerSetupAvailable;
  const publicRoom = home ? state.publicRooms[0] : state.publicRooms.find(room => room.id === id);
  const selected = id === "new"
    ? state.rooms.reduce((latest, room) => (room.unread_at ?? 0) > (latest?.unread_at ?? 0) ? room : latest, null)
    : state.rooms.find(room => room.id === (publicRoom?.id ?? id));
  const fallback = id === "new" && state.rooms.find(room => room.id === localStorage.getItem("holla-room"));
  await selectRoom(selected || fallback || publicRoom || directory, {
    visiting: Boolean(publicRoom && !selected),
    videoId: selected || publicRoom ? videoId : null,
  });
  return Boolean(selected);
}

function showDialog(title, html) {
  disposeDialog();
  disposeDialog = () => {};
  $("dialog-title").textContent = title;
  dialogContent.innerHTML = html;
  if (!dialog.open) dialog.showModal();
  dialogContent.querySelector("input:not([hidden]), button")?.focus();
  return dialogContent;
}

function errorIn(container, message) {
  const hint = container.querySelector(".error");
  hint.hidden = false;
  hint.textContent = message;
}

function bindForm(container, submit) {
  const form = container.querySelector("form");
  const submitButton = form.querySelector('[type="submit"]');
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submitButton.disabled) return;
    submitButton.disabled = true;
    form.querySelector(".error").hidden = true;
    try {
      await submit(new FormData(form));
    } catch (error) {
      errorIn(form, error.message);
    } finally {
      submitButton.disabled = false;
    }
  });
}

const nameField = '<label>Display name<input name="name" maxlength="32" autocomplete="nickname" required></label>';
const errorField = '<p class="error" role="alert" hidden></p>';

function openCreate() {
  if (!state.canCreateRoom) return;
  toggleSidebar(false);
  const content = showDialog("Create a room", `
    <form>
      ${state.profile ? "" : nameField}
      <label>Room name<input name="room" maxlength="48" required></label>
      ${errorField}
      <button class="button primary" type="submit">Create room</button>
    </form>`);
  bindForm(content, async fields => {
    const { id, token } = await post("/rooms", Object.fromEntries(fields));
    state.invites.set(id, token);
    await updateRooms(id);
    openInvite(state.room);
  });
}

function openOwnerSetup() {
  if (state.canCreateRoom) {
    openCreate();
    return;
  }
  if (!state.ownerSetupAvailable) {
    notify("Owner setup is closed.");
    return;
  }
  const content = showDialog("Set up the owner", `
    <p>Use the setup key in the browser profile you want to use to create rooms.</p>
    <form>
      ${state.profile ? "" : nameField}
      <label>Owner setup key<input name="key" type="password" maxlength="256" autocomplete="off" required></label>
      ${errorField}
      <button class="button primary" type="submit">Claim owner access</button>
    </form>`);
  bindForm(content, async fields => {
    await post("/owner/setup", Object.fromEntries(fields));
    await updateRooms();
    dialog.close();
    notify("Owner access is ready. You can now create rooms.");
  });
}

function openAccount({ join, target, link = Boolean(state.profile && !state.profile.linked), method } = {}) {
  toggleSidebar(false);
  if (state.profile && !join && !target && !method) {
    const content = showDialog("Your account", `
      <div id="profile-summary" class="profile-summary"></div>
      <form>
        <button id="edit-profile" class="button secondary" type="button">Edit profile</button>
        ${state.profile.linked ? '<button id="notification-settings" class="button secondary" type="button">Notifications</button>' : ""}
        ${state.emailAvailable && !state.profile.has_email ? '<button id="link-email" class="button secondary" type="button">Add email sign-in</button>' : ""}
        ${state.blueskyAvailable && !state.profile.has_atproto ? '<button id="link-bluesky" class="button secondary" type="button">Link Bluesky</button>' : ""}
        ${errorField}
        ${state.profile.linked ? '<button class="button secondary" type="submit">Sign out on this device</button>' : ""}
      </form>`);
    const { name, atproto_handle: handle, has_photo: hasPhoto } = state.profile;
    const labels = element("div");
    labels.append(element("strong", "", name));
    if (handle) labels.append(element("small", "", "@" + handle));
    $("profile-summary").append(userAvatar(name, hasPhoto && "/api/profile/photo"), labels);
    $("edit-profile").addEventListener("click", openProfileEditor);
    $("notification-settings")?.addEventListener("click", openNotifications);
    $("link-email")?.addEventListener("click", () => openAccount({ method: "email", link: true }));
    $("link-bluesky")?.addEventListener("click", () => openAccount({ method: "bluesky", link: true }));
    if (state.profile.linked) {
      bindForm(content, async () => {
        await post("/account/sign-out", {});
        void navigator.serviceWorker?.getRegistration()
          .then(registration => registration?.pushManager.getSubscription())
          .then(subscription => subscription?.unsubscribe()).catch(() => {});
        await updateRooms(null, { home: true });
        dialog.close();
      });
    }
    return;
  }

  const useEmail = method ? method === "email" : state.emailAvailable;
  const alternative = useEmail ? state.blueskyAvailable : state.emailAvailable;
  const content = showDialog(link ? "Link your account" : "Sign in", `
    <p>${link
      ? "Link this browser profile to keep your videos, memberships, and any owner access across devices."
      : useEmail ? "Get a one-time sign-in link by email." : "Use your Bluesky account to open your rooms on this device."}</p>
    <form>
      ${useEmail
        ? '<label>Email address<input name="email" type="email" maxlength="254" autocomplete="email" required></label>'
        : '<label>Bluesky handle<input name="handle" type="text" placeholder="name.bsky.social" maxlength="253" autocapitalize="none" spellcheck="false" autocomplete="username" required></label>'}
      ${useEmail && !state.profile ? '<label>Display name for new accounts<input name="name" maxlength="32" autocomplete="nickname" placeholder="Optional"></label>' : ""}
      ${errorField}
      <button class="button primary" type="submit">${useEmail ? "Email me a link" : "Continue to Bluesky"}</button>
      ${alternative ? '<button id="switch-signin" class="button secondary" type="button">' + (useEmail ? "Use Bluesky instead" : "Use email instead") + '</button>' : ""}
      ${link && !state.profile?.linked ? '<button id="use-other-account" class="button secondary" type="button">Sign in to an existing account instead</button>' : ""}
      ${join ? '<button id="back-to-join" class="button secondary" type="button">Back to room invite</button>' : ""}
    </form>`);
  $("switch-signin")?.addEventListener("click", () => openAccount({ join, target, link, method: useEmail ? "bluesky" : "email" }));
  $("use-other-account")?.addEventListener("click", () => openAccount({ join, target, link: false, method: useEmail ? "email" : "bluesky" }));
  $("back-to-join")?.addEventListener("click", () => openJoin(join));
  bindForm(content, async fields => {
    const videoTarget = target ?? (join?.room && join.videoId ? { room: join.room.id, video: join.videoId } : undefined);
    if (useEmail) {
      await post("/account/email/start", { email: fields.get("email"), name: fields.get("name"), link,
        invite: join?.token, room: join?.room?.id, videoTarget });
      showDialog("Check your email", link
        ? "<p>Open the link from this browser to finish linking. The link expires in 15 minutes.</p>"
        : "<p>Open the sign-in link in your email. It expires in 15 minutes.</p>");
      return;
    }
    const { authorization } = await post("/account/start", { handle: fields.get("handle"), link });
    if (videoTarget) {
      const params = new URLSearchParams(videoTarget);
      if (join?.room) params.set("joinPublic", "1");
      sessionStorage.setItem("holla-account-return", params.toString());
    } else if (join) {
      const params = new URLSearchParams(join.token ? { join: join.token } : { room: join.room.id });
      sessionStorage.setItem("holla-account-return", params.toString());
    } else {
      sessionStorage.removeItem("holla-account-return");
    }
    location.assign(authorization);
  });
}

async function makeSquarePhoto(file) {
  if (!["image/jpeg", "image/png", "image/webp"].includes(file.type) || file.size > 10_000_000) {
    throw new Error("Choose a JPEG, PNG, or WebP photo up to 10 MB.");
  }
  const image = await createImageBitmap(file).catch(() => null);
  if (!image) throw new Error("Couldn’t open that photo.");
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 128;
  const size = Math.min(image.width, image.height);
  canvas.getContext("2d", { alpha: false }).drawImage(image, (image.width - size) / 2, (image.height - size) / 2,
    size, size, 0, 0, canvas.width, canvas.height);
  image.close();
  const jpeg = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", 0.85));
  if (!jpeg || jpeg.size > 32768) throw new Error("Couldn’t resize that photo. Try another image.");
  return jpeg;
}

function openProfileEditor() {
  const content = showDialog("Edit profile", `
    <form>
      <label>Display name<input name="name" maxlength="64" autocomplete="nickname" required></label>
      <label>Profile photo<input name="photo" type="file" accept="image/jpeg,image/png,image/webp"></label>
      ${state.profile.has_photo ? '<label class="checkbox"><input type="checkbox" name="removePhoto"> Remove current photo</label>' : ""}
      ${errorField}
      <button class="button primary" type="submit">Save profile</button>
      ${state.profile.has_atproto ? '<button class="button secondary" id="sync-bluesky-profile" type="button">Sync from Bluesky</button>' : ""}
      <button class="button secondary" id="back-to-account" type="button">Back to account</button>
    </form>`);
  const form = content.querySelector("form");
  form.elements.name.value = state.profile.name;
  $("back-to-account").addEventListener("click", () => openAccount());
  const sync = $("sync-bluesky-profile");
  sync?.addEventListener("click", async () => {
    sync.disabled = true;
    form.querySelector(".error").hidden = true;
    try {
      await post("/profile/bluesky", {});
      await updateRooms();
      openAccount();
      notify("Bluesky profile synced.");
    } catch (error) {
      errorIn(form, error.message);
    } finally {
      sync.disabled = false;
    }
  });
  bindForm(content, async fields => {
    const name = fields.get("name").trim();
    if (!name) throw new Error("Enter a display name.");
    const file = fields.get("photo");
    if (file?.size) {
      const jpeg = await makeSquarePhoto(file);
      await api("/profile/photo", { method: "PUT", headers: { "Content-Type": jpeg.type }, body: jpeg });
    } else if (fields.has("removePhoto")) {
      await api("/profile/photo", { method: "DELETE" });
    }
    await post("/profile", { name });
    await updateRooms();
    openAccount();
    notify("Profile saved.");
  });
}

function confirmEmail(token, requireAddress = false, alerts = false) {
  const content = showDialog(alerts ? "Confirm email notifications" : "Continue with email", `
    <p>${alerts ? "Verify this address to receive new-video alerts." : requireAddress ? "Confirm the email address to sign in from this browser." : "Use this one-time link to continue to Holla Back."}</p>
    <form>
      ${requireAddress ? '<label>Email address<input name="email" type="email" maxlength="254" autocomplete="email" required></label>' : ""}
      ${errorField}
      <button class="button primary" type="submit">${alerts ? "Turn on email alerts" : "Continue"}</button>
    </form>`);
  bindForm(content, async fields => {
    try {
      const { roomId, unavailable, notifications, videoTarget } = await post("/account/email/finish", { token, email: fields.get("email") });
      if (notifications) {
        await openNotifications();
        notify("Email notifications are on.");
        return;
      }
      await updateRooms(videoTarget ? null : roomId ?? state.room.id, { home: !videoTarget && !roomId && !state.room.id });
      dialog.close();
      if (videoTarget) {
        await openLinkedVideo(videoTarget);
        return;
      }
      if (unavailable) notify("Signed in. That room link is no longer available.");
      else notify("Signed in.");
    } catch (error) {
      if (error.status === 428 && !requireAddress) confirmEmail(token, true, alerts);
      else throw error;
    }
  });
}

async function openNotifications() {
  const content = showDialog("Notifications", '<p role="status">Loading notification settings…</p>');
  const loading = content.firstElementChild;
  try {
    const settings = await api("/notifications");
    let registration;
    if (settings.pushKey && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window) {
      registration = await navigator.serviceWorker.register("/sw.js")
        .then(() => navigator.serviceWorker.ready).catch(() => null);
    }
    if (!dialog.open || !loading.isConnected) return;
    const form = showDialog("Notifications", `
      <p>Get alerts when someone posts a video in one of your rooms. Browser alerts apply to this device.</p>
      <form>
        ${registration || settings.pushEnabled
          ? '<button id="toggle-push" class="button secondary" type="button">' + (settings.pushEnabled ? "Turn off browser alerts" : "Turn on browser alerts") + '</button>'
          : '<p class="dialog-note">Browser alerts are unavailable here. On iPhone or iPad, open Holla Back from your Home Screen.</p>'}
        ${settings.emailAvailable ? '<p class="dialog-note">Email alerts are ' + (settings.emailEnabled ? "on" : "off") + '. Enter your verified sign-in address to use it for alerts, or verify a different address.</p><label>Notification email<input name="email" type="email" maxlength="254" autocomplete="email" required></label>' : ""}
        ${errorField}
        ${settings.emailAvailable ? '<button class="button primary" type="submit">' + (settings.emailEnabled ? "Change notification email" : "Turn on email alerts") + '</button>' : ""}
        ${settings.emailEnabled ? '<button id="disable-email-alerts" class="button secondary" type="button">Turn off email alerts</button>' : ""}
        <button id="notifications-back" class="button secondary" type="button">Back to account</button>
      </form>`).querySelector("form");
    $("notifications-back").addEventListener("click", () => openAccount());
    function bindSetting(id, action) {
      $(id)?.addEventListener("click", async event => {
        const control = event.currentTarget;
        control.disabled = true;
        form.querySelector(".error").hidden = true;
        try {
          await action();
          if (dialog.open && form.isConnected) await openNotifications();
        } catch (error) {
          if (form.isConnected) errorIn(form, error.message);
        } finally {
          control.disabled = false;
        }
      });
    }
    bindSetting("toggle-push", async () => {
      if (settings.pushEnabled) {
        await api("/notifications/push", { method: "DELETE" });
        const subscription = await registration?.pushManager.getSubscription();
        await subscription?.unsubscribe().catch(() => {});
        return;
      }
      if (Notification.permission === "denied") throw new Error("Allow notifications for Holla Back in your browser settings.");
      const subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: settings.pushKey });
      await post("/notifications/push", { endpoint: subscription.endpoint });
    });
    bindSetting("disable-email-alerts", () => api("/notifications/email", { method: "DELETE" }));
    if (settings.emailAvailable) {
      bindForm(content, async fields => {
        const result = await post("/notifications/email", { email: fields.get("email") });
        if (dialog.open && form.isConnected) {
          if (result.notifications) {
            await openNotifications();
            notify("Email notifications are on.");
          } else {
            showDialog("Check your email", "<p>Open the verification link in this browser to turn on email alerts. The link expires in 15 minutes.</p>");
          }
        }
      });
    }
  } catch (error) {
    if (dialog.open && loading.isConnected) loading.textContent = error.message;
  }
}

async function joinConversation({ token, room, videoId }, fields = {}) {
  const invitation = room ? { room: room.id } : { token };
  const { id } = await post("/join", { ...fields, ...invitation });
  if (videoId && dialog.open) dialog.close();
  await updateRooms(id, { videoId });
  if (dialog.open) dialog.close();
  if (videoId) history.replaceState(null, "", videoLink({ id }, videoId));
}

function openJoin(invitation, { guest = false, message } = {}) {
  toggleSidebar(false);
  const { room } = invitation;
  const title = room ? "Join " + room.name : "Join a room";
  if (state.accountAvailable && !state.profile?.linked && !guest) {
    showDialog(title, `
      <p>Sign in to keep access on any device. Guest access stays in this browser.</p>
      <div class="join-actions">
        <button id="sign-in-to-join" class="button primary" type="button">${state.profile ? "Link account and join" : "Sign in to join"}</button>
        <button id="join-as-guest" class="button secondary" type="button">Join as guest</button>
      </div>`);
    $("sign-in-to-join").addEventListener("click", () => openAccount({ join: invitation }));
    $("join-as-guest").addEventListener("click", () => openJoin(invitation, { guest: true }));
    return;
  }

  const content = showDialog(title, `
    <p>${guest ? "Guest access stays in this browser. You can link an account later." : room ? "Join to post videos in this room." : "Join to watch and send videos in this room."}</p>
    <form>
      ${state.profile ? "" : nameField}
      ${errorField}
      <button class="button primary" type="submit">${guest ? "Join as guest" : "Join room"}</button>
      ${guest ? '<button id="back-to-choices" class="button secondary" type="button">Back</button>' : ""}
    </form>`);
  $("back-to-choices")?.addEventListener("click", () => openJoin(invitation));
  bindForm(content, fields => joinConversation(invitation, Object.fromEntries(fields)));
  if (message) errorIn(content, message);
}

async function copyField(field) {
  field.select();
  if (!navigator.clipboard || !window.isSecureContext) throw new Error("Copy the selected link to share it.");
  await navigator.clipboard.writeText(field.value).catch(() => { throw new Error("Copy the selected link to share it."); });
}

function openShare({ title, explanation, label, url, text }) {
  toggleSidebar(false);
  const content = showDialog(title, `
    <p id="share-explanation"></p>
    <form>
      <label><span id="share-field-label"></span><input id="share-field" type="url" readonly></label>
      ${errorField}
      <button class="button primary" type="submit">Copy link</button>
      ${navigator.share ? '<button id="system-share" class="button secondary" type="button">Share with an app</button>' : ""}
    </form>`);
  $("share-explanation").textContent = explanation;
  $("share-field-label").textContent = label;
  const field = $("share-field");
  field.value = url;
  bindForm(content, async () => {
    await copyField(field);
    content.querySelector('[type="submit"]').textContent = "Copied";
  });
  $("system-share")?.addEventListener("click", async () => {
    try {
      await navigator.share({ title, url, ...(text ? { text } : {}) });
    } catch (error) {
      if (error.name !== "AbortError" && field.isConnected) {
        field.select();
        errorIn(content, "Use Copy link to share it.");
      }
    }
  });
}

function openVideoShare(clip, room) {
  openShare({
    title: "Share video link",
    explanation: room.is_public
      ? "Anyone with the link can watch. The preview can show the video’s caption and poster."
      : "Recipients need access to the room to watch this video.",
    label: "Video link",
    url: videoLink(room, clip.id),
    text: room.is_public ? clip.caption : "",
  });
}

function openReply(clip) {
  const content = showDialog("Reply to video", `
    <p id="reply-recipient"></p>
    <div class="join-actions">
      <button id="record-reply" class="button primary" type="button">Record a reply</button>
      <button id="upload-reply" class="button secondary" type="button">Upload a reply</button>
    </div>`);
  content.querySelector("#reply-recipient").textContent = "Replying to " + clip.author;
  $("record-reply").addEventListener("click", () => openComposer("record", clip));
  $("upload-reply").addEventListener("click", () => openComposer("upload", clip));
}

function openRoomIcon(room) {
  if (!room.owned) return;
  const content = showDialog("Edit room icon", `
    <form>
      <label>Room icon<input name="image" type="file" accept="image/jpeg,image/png,image/webp"></label>
      ${room.has_icon ? '<label class="checkbox"><input name="remove" type="checkbox"> Remove current icon</label>' : ""}
      ${errorField}
      <button class="button primary" type="submit">Save room icon</button>
    </form>`);
  content.prepend(roomAvatar(room));
  const form = content.querySelector("form");
  bindForm(content, async fields => {
    const file = fields.get("image");
    if (!file?.size && !fields.has("remove")) throw new Error("Choose an image for the room icon.");
    const path = roomPath(room) + "/icon";
    const hasIcon = Boolean(file?.size);
    if (hasIcon) {
      const jpeg = await makeSquarePhoto(file);
      await api(path, { method: "PUT", headers: { "Content-Type": jpeg.type }, body: jpeg });
    } else {
      await api(path, { method: "DELETE" });
    }
    for (const entry of [...state.rooms, ...state.publicRooms]) {
      if (entry.id === room.id) entry.has_icon = hasIcon;
    }
    renderRooms();
    renderHeader();
    if (form.isConnected && dialog.open) dialog.close();
    notify(hasIcon ? "Room icon saved." : "Room icon removed.");
  });
}

function openVisibility(room) {
  const isPublic = Boolean(room.is_public);
  const content = showDialog("Room visibility", `
    <p>${isPublic
      ? "Anyone can find this room and watch its videos. Joining is required to post. Making the room private removes access for public viewers and people who joined through the public listing or link. Invited members keep access."
      : "Only invited members can join. Making this room public lets anyone watch past videos and preview captions and posters in shared links. Joining is required to post."}</p>
    <form>
      ${isPublic ? '<label>Public room link<input id="public-room-link" type="url" readonly></label><button id="copy-public-link" class="button secondary" type="button">Copy public link</button>' : ""}
      ${errorField}
      <button class="button primary" type="submit">Make ${isPublic ? "private" : "public"}</button>
    </form>`);
  if (isPublic) {
    const field = $("public-room-link");
    const copy = $("copy-public-link");
    field.value = location.origin + "/#room=" + room.id;
    field.addEventListener("click", () => field.select());
    copy.addEventListener("click", async () => {
      try {
        await copyField(field);
        copy.textContent = "Copied";
      } catch (error) {
        errorIn(content, error.message);
      }
    });
  }
  bindForm(content, async () => {
    await post(roomPath(room) + "/visibility", { public: !isPublic });
    await updateRooms(room.id);
    if (isPublic) dialog.close();
    else openVisibility(state.room);
    notify(isPublic ? "Room is now private." : "Room is now public.");
  });
}

function openInvite(room) {
  const token = state.invites.get(room.id);
  const content = showDialog("Invite to " + room.name, token ? `
    <p>Anyone with this link can join for seven days, or until you generate a new link.</p>
    <form><label>Invite link<input id="invite-link" type="url" readonly></label>
      ${errorField}<button class="button primary" type="submit">Copy link</button>
    </form>` : `
    <p>Generating an invite replaces the previous link. People who joined will keep their access.</p>
    <form>${errorField}<button class="button primary" type="submit">Generate invite link</button></form>`);
  if (!token) {
    bindForm(content, async () => {
      const invite = await post(roomPath(room) + "/invite", {});
      state.invites.set(room.id, invite.token);
      openInvite(room);
    });
    return;
  }
  const field = $("invite-link");
  field.value = location.origin + "/#join=" + token;
  field.addEventListener("click", () => field.select());
  bindForm(content, async () => {
    await copyField(field);
    content.querySelector('[type="submit"]').textContent = "Copied";
  });
}

function openDelete(clip, room) {
  const content = showDialog("Delete this video?", `
    <p>This removes the video for everyone in the room.</p>
    <form>${errorField}<button class="button primary" type="submit">Delete video</button></form>`);
  bindForm(content, async () => {
    await api(roomPath(room) + "/clips/" + clip.id, { method: "DELETE" });
    dialog.close();
    if (state.room.id === room.id) {
      if (state.historyWindow) {
        state.clips = state.clips.filter(item => item.id !== clip.id).map(item =>
          item.reply_to_id === clip.id ? { ...item, reply_author: null, reply_caption: null } : item);
        renderFeed();
      } else {
        await refreshFeed({ removedId: clip.id });
      }
      if (new URLSearchParams(location.hash.slice(1)).get("video") === clip.id) clearVideoLink();
    }
    notify("Video deleted.");
  });
}

async function createPoster(file) {
  const video = document.createElement("video");
  const source = URL.createObjectURL(file);
  video.preload = "auto";
  video.muted = true;
  video.playsInline = true;

  try {
    const frameReady = await new Promise(resolve => {
      const timer = setTimeout(() => finish(video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA), 2500);
      function finish(ready) {
        clearTimeout(timer);
        video.removeEventListener("loadeddata", loadFrame);
        video.removeEventListener("seeked", finishSeek);
        video.removeEventListener("error", fail);
        resolve(ready);
      }
      const finishSeek = () => finish(true);
      const fail = () => finish(false);
      function loadFrame() {
        if (!Number.isFinite(video.duration) || video.duration < 0.4) {
          finish(true);
          return;
        }
        try {
          video.currentTime = Math.min(0.35, video.duration / 4);
        } catch {
          finish(true);
        }
      }
      video.addEventListener("loadeddata", loadFrame, { once: true });
      video.addEventListener("seeked", finishSeek, { once: true });
      video.addEventListener("error", fail, { once: true });
      video.src = source;
    });
    if (!frameReady || !video.videoWidth || !video.videoHeight) return null;

    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) return null;
    for (const [maxSide, quality] of [[400, 0.76], [320, 0.64], [240, 0.52]]) {
      const scale = Math.min(1, maxSide / Math.max(video.videoWidth, video.videoHeight));
      canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
      canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      const poster = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", quality));
      if (poster?.type === "image/jpeg" && poster.size <= maxPosterBytes) return poster;
    }
    return null;
  } catch {
    return null;
  } finally {
    video.removeAttribute("src");
    video.load();
    URL.revokeObjectURL(source);
  }
}

function openComposer(mode, reply = null) {
  const room = state.room;
  if (!room.id || state.visiting) return;
  const recording = mode === "record";
  const title = recording ? (reply ? "Record a reply" : "Record a video") : (reply ? "Upload a reply" : "Upload a video");
  const content = showDialog(title, `
    <form>
      ${recording ? `
      <div class="recording-stage">
        <video id="preview" class="recording-preview" playsinline muted hidden aria-label="Camera preview"></video>
        <canvas id="dual-preview" class="square-preview" hidden role="img" aria-label="Combined camera preview"></canvas>
        <div id="record-countdown" class="record-countdown" aria-hidden="true" hidden></div>
      </div>
      <p id="record-clock" class="record-clock" hidden></p>
      <div class="button-row">
        <button id="enable-camera" class="button secondary" type="button">Enable camera</button>
        <button id="flip-camera" class="button secondary" type="button" hidden>Flip camera</button>
        <button id="dual-camera" class="button secondary" type="button" aria-pressed="false" hidden>Use two cameras</button>
        <button id="record-toggle" class="button primary" type="button" hidden>Start recording</button>
      </div>
      <label id="camera-choice" hidden>Choose camera<select id="camera-input"></select></label>
      <label id="second-camera-choice" hidden>Second camera<select id="second-camera-input"></select></label>
      <label id="microphone-choice" hidden>Choose microphone<select id="microphone-input"></select></label>
      <p id="record-status" class="dialog-note" role="status" tabindex="-1" hidden></p>
      <p class="dialog-note">Room members can watch live. Stopping or reaching 60 seconds posts the video automatically.</p>` : `
      <label>Video file<input id="clip-file" type="file" accept="video/mp4,video/webm,.mp4,.webm"></label>
      <video id="preview" playsinline controls hidden aria-label="Video preview"></video>
      <p class="dialog-note">MP4 or WebM, up to 25 MB.</p>`}
      <label>Caption <input name="caption" maxlength="200" placeholder="Optional"></label>
      ${errorField}
      <button class="button primary" type="submit" ${recording ? "hidden" : ""} disabled>Send video</button>
    </form>`);
  if (reply) content.prepend(element("p", "dialog-note", "Replying to " + reply.author));
  const form = content.querySelector("form");
  const send = form.querySelector('[type="submit"]');
  const preview = $("preview");
  const recordStatus = $("record-status");
  let file;
  let uploadId;
  let lastCaption;
  let objectUrl;
  let stream;
  let recorder;
  let clock;
  let closed = false;
  const deviceEvents = recording ? new AbortController() : null;
  let dualCapture;
  let liveStream;

  function showRecordStatus(message) {
    recordStatus.textContent = message;
    recordStatus.hidden = false;
  }

  const releaseMedia = () => {
    clearInterval(clock);
    liveRecording.stopBroadcast(liveStream);
    liveStream = null;
    dualCapture?.abort();
    dualCapture = null;
    stream?.getTracks().forEach(track => track.stop());
    stream = null;
    preview.srcObject = null;
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = null;
  };
  disposeDialog = () => {
    closed = true;
    deviceEvents?.abort();
    if (recorder?.state === "recording") recorder.stop();
    releaseMedia();
  };

  function previewFile(blob, type) {
    releaseMedia();
    file = null;
    send.disabled = true;
    uploadId = null;
    form.querySelector(".error").hidden = true;
    if (!blob || !type || !blob.size || blob.size > maxBytes) {
      preview.hidden = true;
      preview.removeAttribute("src");
      if (blob) errorIn(form, "Choose an MP4 or WebM video no larger than 25 MB.");
      return;
    }
    file = new Blob([blob], { type });
    objectUrl = URL.createObjectURL(file);
    preview.src = objectUrl;
    preview.controls = true;
    preview.muted = false;
    preview.hidden = false;
    send.disabled = false;
  }

  if (!recording) {
    $("clip-file").addEventListener("change", event => {
      const chosen = event.target.files[0];
      const type = chosen?.name.toLowerCase().match(/\.(mp4|webm)$/)?.[1];
      previewFile(chosen, type ? "video/" + type : "");
    });
  } else {
    const enable = $("enable-camera");
    const flip = $("flip-camera");
    const cameraChoice = $("camera-choice");
    const microphoneChoice = $("microphone-choice");
    const cameraInput = $("camera-input");
    const microphoneInput = $("microphone-input");
    const dualButton = $("dual-camera");
    const dualPreview = $("dual-preview");
    const secondChoice = $("second-camera-choice");
    const secondInput = $("second-camera-input");
    const toggle = $("record-toggle");
    const clockLabel = $("record-clock");
    const countdown = $("record-countdown");
    let activeCamera;
    let activeMicrophone;
    let nextCamera;
    let cameraRequested = false;
    let otherCameras = [];
    let dualStream;
    let secondCameraId;
    let finished = false;

    const defaultCamera = { facingMode: { ideal: "user" } };
    const exactDevice = deviceId => ({ deviceId: { exact: deviceId } });
    const cameraSettings = camera => camera?.deviceId ? exactDevice(camera.deviceId) : defaultCamera;
    const physicalDevice = device => device.deviceId && !["default", "communications"].includes(device.deviceId);

    function requestInputs(selection, microphoneId) {
      return navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 480 }, ...selection },
        audio: microphoneId ? exactDevice(microphoneId) : true,
      });
    }

    function activeInput(track, devices, kind) {
      const settings = track.getSettings();
      if (physicalDevice(settings)) return settings;
      const alias = devices.find(device => device.kind === kind && device.deviceId === settings.deviceId);
      const inputs = devices.filter(device => device.kind === kind && physicalDevice(device));
      const group = settings.groupId || alias?.groupId;
      const match = inputs.find(device => group && device.groupId === group)
        ?? inputs.find(device => device.label && device.label === track.label);
      return match ? { ...settings, deviceId: match.deviceId } : settings;
    }

    function fillInput(select, devices, activeId, label) {
      select.replaceChildren(...devices.map((device, index) =>
        new Option(device.label || label + " " + (index + 1), device.deviceId)));
      if (!devices.some(device => device.deviceId === activeId)) {
        select.prepend(new Option("Current " + label.toLowerCase(), ""));
        select.options[0].disabled = true;
        select.value = "";
      } else {
        select.value = activeId;
      }
    }

    function hideInputChoices() {
      flip.hidden = cameraChoice.hidden = microphoneChoice.hidden = dualButton.hidden = secondChoice.hidden = true;
    }

    async function refreshInputs() {
      const current = stream;
      if (!current || closed || !dialog.open || recorder?.state === "recording") return;
      const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
      if (stream !== current || closed || !dialog.open || recorder?.state === "recording") return;
      const inputs = devices.filter(physicalDevice);
      const cameras = inputs.filter(device => device.kind === "videoinput");
      const microphones = inputs.filter(device => device.kind === "audioinput");
      activeCamera = activeInput(current.getVideoTracks()[0], devices, "videoinput");
      activeMicrophone = activeInput(current.getAudioTracks()[0], devices, "audioinput").deviceId;
      otherCameras = activeCamera.deviceId ? cameras.filter(device => device.deviceId !== activeCamera.deviceId) : [];
      nextCamera = cameras.length === 2 && cameras.find(device => device.deviceId !== activeCamera.deviceId);
      flip.hidden = Boolean(dualStream) || !nextCamera;
      cameraChoice.hidden = Boolean(dualStream) || cameras.length <= 2;
      microphoneChoice.hidden = Boolean(dualStream) || microphones.length <= 1;
      dualButton.hidden = !dualStream && (!otherCameras.length || typeof dualPreview.captureStream !== "function");
      dualButton.setAttribute("aria-pressed", String(Boolean(dualStream)));
      dualButton.textContent = dualStream ? "Use one camera" : "Use two cameras";
      secondChoice.hidden = dualButton.hidden || otherCameras.length < 2;
      if (!secondChoice.hidden) {
        const second = otherCameras.find(device => device.deviceId === secondCameraId) ?? otherCameras[0];
        fillInput(secondInput, otherCameras, second.deviceId, "Camera");
      }
      if (!cameraChoice.hidden) fillInput(cameraInput, cameras, activeCamera.deviceId, "Camera");
      if (!microphoneChoice.hidden) fillInput(microphoneInput, microphones, activeMicrophone, "Microphone");
    }

    async function showCamera(camera) {
      if (closed || !dialog.open) {
        camera.getTracks().forEach(track => track.stop());
        return;
      }

      stream = camera;
      file = null;
      send.disabled = true;
      send.hidden = true;
      preview.removeAttribute("src");
      preview.controls = false;
      preview.muted = true;
      preview.classList.remove("square-preview");
      preview.srcObject = camera;
      preview.hidden = false;
      recordStatus.hidden = true;
      await preview.play();
      await refreshInputs();
      if (closed || !dialog.open) return;
      toggle.hidden = false;
      toggle.textContent = "Start recording";
      if (document.activeElement === enable) toggle.focus({ preventScroll: true });
      enable.hidden = true;
    }

    function resetCamera() {
      releaseMedia();
      dualStream = null;
      dualPreview.hidden = true;
      preview.hidden = true;
      enable.hidden = false;
      hideInputChoices();
      toggle.hidden = true;
    }

    async function enableCamera() {
      if (closed || !dialog.open || enable.disabled || stream) return;
      cameraRequested = true;
      enable.disabled = true;
      const label = enable.textContent;
      enable.textContent = "Opening camera…";
      form.querySelector(".error").hidden = true;
      try {
        if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
          throw new Error("Camera recording is unavailable here. You can upload a video instead.");
        }
        releaseMedia();
        const camera = await requestInputs(cameraSettings(activeCamera), activeMicrophone).catch(error => {
          if (closed || !dialog.open) return null;
          if (error.name !== "OverconstrainedError" && error.name !== "NotFoundError") throw error;
          if (!activeCamera && !activeMicrophone) throw error;
          return requestInputs(defaultCamera);
        });
        if (camera) {
          localStorage.setItem("holla-camera-allowed", "1");
          await showCamera(camera);
        }
      } catch (error) {
        if (error.name === "NotAllowedError") localStorage.removeItem("holla-camera-allowed");
        if (closed) return;
        resetCamera();
        errorIn(form, error.name === "NotAllowedError" ? "Allow camera and microphone access, or upload a video instead." : error.message);
      } finally {
        enable.disabled = false;
        enable.textContent = label;
      }
    }
    enable.addEventListener("click", enableCamera);

    function stopDualCamera() {
      dualCapture?.abort();
      dualCapture = null;
      dualStream = null;
      dualPreview.hidden = true;
      preview.hidden = false;
      void preview.play().catch(() => {});
    }

    async function recoverSingleCamera() {
      stopDualCamera();
      if (stream?.getTracks().some(track => track.muted || track.readyState !== "live")) {
        releaseMedia();
        try {
          await showCamera(await requestInputs(cameraSettings(activeCamera), activeMicrophone));
        } catch {
          if (!closed && dialog.open) resetCamera();
        }
      }
      await refreshInputs();
    }

    async function startDualCamera(deviceId) {
      if (!deviceId || !stream || recorder || toggle.disabled) return;
      stopDualCamera();
      const controller = new AbortController();
      dualCapture = controller;
      dualButton.disabled = secondInput.disabled = toggle.disabled = true;
      flip.disabled = cameraInput.disabled = microphoneInput.disabled = true;
      form.querySelector(".error").hidden = true;
      try {
        const combined = await composeCameras(dualPreview, stream, deviceId, controller.signal);
        if (!dialog.open || closed || controller.signal.aborted) return;
        dualStream = combined.stream;
        secondCameraId = deviceId;
        preview.hidden = true;
        dualPreview.hidden = false;
        for (const track of combined.tracks) {
          track.addEventListener("ended", async () => {
            if (closed || !dialog.open) return;
            if (recorder) {
              if (recorder.state === "recording") recorder.stop();
              notify("A camera disconnected. Review your video before sending.");
            } else {
              await recoverSingleCamera();
              if (!closed && dialog.open) errorIn(form, "A camera disconnected. Try using one camera.");
            }
          }, { signal: controller.signal });
        }
      } catch {
        if (closed || !dialog.open || controller.signal.aborted) return;
        await recoverSingleCamera();
        if (!closed && dialog.open) errorIn(form, "These cameras couldn’t run together. Try a different pair or use one camera.");
      } finally {
        dualButton.disabled = secondInput.disabled = toggle.disabled = false;
        flip.disabled = cameraInput.disabled = microphoneInput.disabled = false;
        await refreshInputs();
      }
    }

    dualButton.addEventListener("click", () => {
      if (dualStream) {
        stopDualCamera();
        void refreshInputs();
      } else {
        const second = otherCameras.find(camera => camera.deviceId === secondCameraId) ?? otherCameras[0];
        void startDualCamera(second?.deviceId);
      }
    });
    secondInput.addEventListener("change", () => {
      secondCameraId = secondInput.value;
      if (dualStream) void startDualCamera(secondCameraId);
    });

    async function switchInputs(selection, microphoneId, label, fallback) {
      if (!stream || toggle.disabled || recorder?.state === "recording") return;
      const previousCamera = activeCamera;
      const previousMicrophone = activeMicrophone;
      flip.disabled = cameraInput.disabled = microphoneInput.disabled = toggle.disabled = true;
      form.querySelector(".error").hidden = true;
      // Some phones require releasing the active camera before opening the other one.
      releaseMedia();
      try {
        const camera = await requestInputs(selection, microphoneId).catch(error => {
          if (closed || !dialog.open) return null;
          if (!fallback) throw error;
          return requestInputs(fallback, microphoneId);
        });
        if (camera) await showCamera(camera);
      } catch {
        if (closed || !dialog.open) return;
        releaseMedia();
        try {
          await showCamera(await requestInputs(cameraSettings(previousCamera), previousMicrophone));
        } catch {
          if (closed || !dialog.open) return;
          resetCamera();
        }
        if (!closed && dialog.open) errorIn(form, "Couldn’t switch " + label + ". Try again or choose another input.");
      } finally {
        flip.disabled = cameraInput.disabled = microphoneInput.disabled = toggle.disabled = false;
      }
    }

    flip.addEventListener("click", () => {
      if (!nextCamera) return;
      const alternative = exactDevice(nextCamera.deviceId);
      const facing = activeCamera.facingMode === "user" ? "environment"
        : activeCamera.facingMode === "environment" ? "user" : null;
      const fallback = facing ? { facingMode: { exact: facing } } : undefined;
      void switchInputs(alternative, activeMicrophone, "cameras", fallback);
    });
    cameraInput.addEventListener("change", () => {
      if (cameraInput.value) void switchInputs(exactDevice(cameraInput.value), activeMicrophone, "cameras");
    });
    microphoneInput.addEventListener("change", () => {
      if (microphoneInput.value) void switchInputs(cameraSettings(activeCamera), microphoneInput.value, "microphones");
    });
    navigator.mediaDevices?.addEventListener("devicechange", refreshInputs, { signal: deviceEvents.signal });

    toggle.addEventListener("click", () => {
      if (recorder?.state === "recording") {
        finished = true;
        recorder.stop();
        return;
      }
      if (!stream || recorder || toggle.disabled) return;
      try {
        const mimeType = ["video/mp4", "video/webm;codecs=vp8,opus", "video/webm"]
          .find(type => MediaRecorder.isTypeSupported(type));
        if (!mimeType) throw new Error("This browser can’t record MP4 or WebM. Upload a video instead.");
        const square = Boolean(dualStream);
        const recording = new MediaRecorder(dualStream ?? stream, {
          mimeType, videoBitsPerSecond: square ? 1_500_000 : 900_000, audioBitsPerSecond: 64_000,
        });
        finished = false;
        recorder = recording;
        const chunks = [];
        recording.addEventListener("dataavailable", event => { if (event.data.size) chunks.push(event.data); });
        recording.addEventListener("stop", () => {
          if (closed || !dialog.open) return;
          recorder = null;
          clockLabel.hidden = true;
          countdown.hidden = true;
          recordStatus.hidden = true;
          hideInputChoices();
          enable.textContent = "Record again";
          const type = recording.mimeType.split(";")[0];
          dualStream = null;
          dualPreview.hidden = true;
          preview.classList.toggle("square-preview", square);
          previewFile(new Blob(chunks), type);
          const shouldPost = file && finished;
          enable.hidden = Boolean(shouldPost);
          send.hidden = !file || Boolean(shouldPost);
          if (!finished) errorIn(form, file ? "Recording was interrupted. Review the clip before sending." : "Recording was interrupted. Try recording again.");
          const moveFocus = document.activeElement === toggle;
          toggle.hidden = true;
          if (shouldPost) {
            showRecordStatus("Posting video…");
            if (moveFocus) recordStatus.focus({ preventScroll: true });
            form.requestSubmit(send);
          } else if (moveFocus) {
            (file ? send : enable).focus({ preventScroll: true });
          }
        });
        recording.addEventListener("error", () => {
          finished = false;
          liveRecording.stopBroadcast(liveStream);
          errorIn(form, "Recording was interrupted. Try recording again.");
        });
        recording.start(1000);
        liveStream = recording.stream;
        if (!liveRecording.broadcast(liveStream, showRecordStatus)) {
          showRecordStatus("Live preview unavailable. Your recording is still running.");
        }
        hideInputChoices();
        toggle.textContent = "Stop recording";
        clockLabel.hidden = false;
        clockLabel.textContent = "0:00 / 1:00";
        const start = Date.now();
        clock = setInterval(() => {
          const seconds = Math.min(60, Math.floor((Date.now() - start) / 1000));
          clockLabel.textContent = Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0") + " / 1:00";
          const remaining = 60 - seconds;
          countdown.hidden = remaining > 7 || remaining === 0;
          if (!countdown.hidden) countdown.textContent = String(remaining);
          if (seconds === 60 && recording.state === "recording") {
            finished = true;
            recording.stop();
          }
        }, 250);
      } catch (error) {
        recorder = null;
        resetCamera();
        errorIn(form, error.message || "Couldn’t start recording. Try again or upload a video.");
      }
    });

    if (localStorage.getItem("holla-camera-allowed")) {
      void enableCamera();
    } else if (navigator.permissions?.query && navigator.mediaDevices?.getUserMedia && window.MediaRecorder) {
      Promise.all(["camera", "microphone"].map(name => navigator.permissions.query({ name })))
        .then(permissions => {
          if (!cameraRequested && permissions.every(permission => permission.state === "granted")) void enableCamera();
        })
        .catch(() => {});
    }
  }

  bindForm(content, async fields => {
    if (!file) return;
    const caption = String(fields.get("caption") ?? "").trim();
    if (lastCaption !== caption) uploadId = null;
    lastCaption = caption;
    uploadId ??= crypto.randomUUID();
    const path = roomPath(room) + "/clips/" + uploadId;
    const video = file;
    const posterResult = createPoster(video);
    send.textContent = "Sending…";
    try {
      const headers = { "Content-Type": video.type, "X-Clip-Caption": encodeURIComponent(caption) };
      if (reply) headers["X-Clip-Reply-To"] = reply.id;
      await api(path, {
        method: "PUT", headers, body: video,
      });
      const poster = await posterResult;
      if (poster) {
        await api(path + "/poster", {
          method: "PUT", headers: { "Content-Type": poster.type }, body: poster,
          signal: AbortSignal.timeout(4000),
        }).catch(() => {});
      }
      if (dialog.open && !closed) dialog.close();
      if (state.room.id === room.id) {
        clearVideoLink();
        await refreshFeed({ latestWindow: state.historyWindow });
        if (state.room.id === room.id) jumpToLatest();
      }
      notify("Video sent.");
    } catch (error) {
      if (recording && !closed && dialog.open) {
        recordStatus.hidden = true;
        $("enable-camera").hidden = false;
        send.hidden = false;
      }
      throw error;
    } finally {
      send.textContent = "Send video";
    }
  });
}

function setTheme(theme) {
  const dark = theme === "dark";
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  document.querySelector('meta[name="theme-color"]').content = dark ? "#191724" : "#faf4ed";
  $("theme-toggle").setAttribute("aria-pressed", String(dark));
}

setTheme(localStorage.getItem("holla-theme"));
$("theme-toggle").addEventListener("click", () => {
  const theme = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  localStorage.setItem("holla-theme", theme);
  setTheme(theme);
});

$("account-menu").addEventListener("click", () => openAccount());
$("share-site").addEventListener("click", () => openShare({
  title: "Share Holla Back",
  explanation: "Send someone the Holla Back home page.",
  label: "Site link",
  url: location.origin + "/",
}));
$("sign-in-header").addEventListener("click", () => openAccount());
$("new-room-small").addEventListener("click", openCreate);
$("new-room-header").addEventListener("click", openCreate);
$("primary-action").addEventListener("click", () => openComposer("record"));
$("upload-clip").addEventListener("click", () => openComposer("upload"));
$("join-public-room").addEventListener("click", () => {
  const target = watchTarget();
  openJoin({ room: state.room, videoId: target?.room === state.room.id ? target.video : undefined });
});
$("refresh-room").addEventListener("click", () => {
  if (state.historyWindow) clearVideoLink();
  void refreshFeed({ latestWindow: state.historyWindow });
});
latestVideos.addEventListener("click", () => {
  clearVideoLink();
  if (state.historyWindow) void refreshFeed({ latestWindow: true });
  else jumpToLatest();
});
conversation.addEventListener("scroll", () => {
  if (!state.historyWindow && !latestVideos.hidden && scrolledToLatest()) jumpToLatest();
}, { passive: true });
document.addEventListener("visibilitychange", refreshOpenRoom);
window.addEventListener("online", () => {
  if (!roomSocket && !roomReconnect) connectRoomUpdates(state.room);
});
$("invite-room").addEventListener("click", () => openInvite(state.room));
$("edit-room-icon").addEventListener("click", () => openRoomIcon(state.room));
$("room-visibility").addEventListener("click", () => openVisibility(state.room));
$("mobile-menu").addEventListener("click", () => toggleSidebar(!$("sidebar").classList.contains("open")));
$("close-dialog").addEventListener("click", () => dialog.close());
dialog.addEventListener("close", () => {
  if (dialog.open) return;
  disposeDialog();
  disposeDialog = () => {};
});

async function openLinkedVideo(target, joinToPost = false) {
  history.replaceState(null, "", videoLink({ id: target.room }, target.video));
  const member = state.rooms.find(room => room.id === target.room);
  if (member) {
    if (member.id === state.room.id) await focusVideo(target.video, { autoplay: true });
    else await selectRoom(member, { videoId: target.video });
    return;
  }
  const room = state.publicRooms.find(room => room.id === target.room);
  if (room) {
    if (joinToPost && state.profile?.linked) {
      const invitation = { room, videoId: target.video };
      try {
        await joinConversation(invitation);
      } catch (error) {
        openJoin(invitation, { message: error.message });
      }
    } else if (room.id === state.room.id) {
      await focusVideo(target.video, { autoplay: true });
    } else {
      await selectRoom(room, { visiting: true, videoId: target.video });
    }
  } else if (!state.profile?.linked && state.accountAvailable) {
    showDialog("Sign in to watch", `
      <p>Sign in with the account that has access to this room.</p>
      <button id="sign-in-for-video" class="button primary" type="button">Sign in</button>`);
    $("sign-in-for-video").addEventListener("click", () => openAccount({ target, link: false }));
  } else {
    notify("You need access to this room to watch the video.");
  }
}

async function readLink(hash = currentLink(), joinAfterSignIn = false) {
  const params = new URLSearchParams(hash);
  const token = params.get("join");
  const roomId = params.get("room");
  const videoId = params.get("video");
  const emailToken = params.get("email");
  const alertToken = params.get("verify-alerts");
  if (videoId !== null && !token && !emailToken && !alertToken) {
    if (!recordId.test(roomId ?? "") || !recordId.test(videoId)) notify("This video link is invalid.");
    else await openLinkedVideo({ room: roomId, video: videoId }, joinAfterSignIn && params.get("joinPublic") === "1");
    return;
  }
  if (!token && !roomId && !emailToken && !alertToken && hash !== "setup" && hash !== "new") return;
  history.replaceState(null, "", "/" + location.search);

  if (hash === "new") {
    try {
      const found = await updateRooms("new");
      if (!state.profile) openAccount();
      else if (!found) notify("You’re caught up.");
    } catch (error) {
      notify(error.message);
    }
    return;
  }
  if (emailToken || alertToken) {
    confirmEmail(emailToken || alertToken, false, Boolean(alertToken));
    return;
  }
  if (hash === "setup") {
    openOwnerSetup();
    return;
  }
  const memberRoom = roomId && state.rooms.find(room => room.id === roomId);
  if (memberRoom) {
    await selectRoom(memberRoom);
    return;
  }
  const room = roomId && state.publicRooms.find(room => room.id === roomId);
  if (!token && !room) {
    notify("This room is no longer public.");
    return;
  }
  if (!token && !(joinAfterSignIn && state.profile?.linked)) {
    await selectRoom(room, { visiting: true });
    return;
  }

  const invitation = token ? { token } : { room };
  if (joinAfterSignIn && state.profile?.linked) {
    try {
      await joinConversation(invitation);
    } catch (error) {
      openJoin(invitation, { message: error.message });
    }
  } else {
    openJoin(invitation);
  }
}
const accountResult = new URLSearchParams(location.search).get("account");
const pending = accountResult ? sessionStorage.getItem("holla-account-return") : null;
const initialHash = pending ?? currentLink();
$("shared-video-entry")?.remove();
try {
  if (initialHash !== "new") {
    const savedRoom = new URLSearchParams(initialHash).has("video") ? null : localStorage.getItem("holla-room");
    await updateRooms(savedRoom, { home: !initialHash });
  }
} catch (error) {
  $("directory-empty").textContent = "Couldn’t load rooms. Reload the page to try again.";
  notify(error.message);
}
window.addEventListener("hashchange", () => void readLink());
if (accountResult) {
  history.replaceState(null, "", location.pathname + location.hash);
  sessionStorage.removeItem("holla-account-return");
  if (accountResult !== "success") notify("Couldn’t sign in. Try again from the account menu or invite.");
  await readLink(pending ?? undefined, accountResult === "success");
} else {
  await readLink();
}
