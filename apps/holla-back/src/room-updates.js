import { DurableObject } from "cloudflare:workers";

const liveDuration = 75_000;
const accessInterval = 15_000;
const maxViewers = 4;

export class RoomUpdates extends DurableObject {
  async fetch(request) {
    const sessionHash = request.headers.get("X-Holla-Session");
    const room = request.headers.get("X-Holla-Room");
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket" || !sessionHash || !room) {
      return new Response(null, { status: 400 });
    }
    if (this.ctx.getWebSockets().length >= 500) return new Response(null, { status: 503 });
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({
      id: crypto.randomUUID(), sessionHash, room,
      name: decodeURIComponent(request.headers.get("X-Holla-Name") ?? ""),
    });
    const host = this.host();
    if (host) this.sendLiveState(server, host);
    return new Response(null, { status: 101, webSocket: client });
  }

  connections() {
    return this.ctx.getWebSockets().filter(socket => socket.readyState === WebSocket.OPEN)
      .map(socket => ({ socket, ...socket.deserializeAttachment() }));
  }

  host(connections = this.connections()) {
    return connections.find(connection => connection.liveUntil > Date.now());
  }

  send(socket, message) {
    try {
      if (socket.readyState === WebSocket.OPEN) socket.send(message);
    } catch {
      // The browser can disconnect before delivery.
    }
  }

  sendLive(socket, type, fields = {}) {
    this.send(socket, JSON.stringify({ type, ...fields }));
  }

  sendLiveState(socket, host) {
    const info = socket.deserializeAttachment();
    if (!info?.id) return;
    const recording = host && host.id !== info.id ? { id: host.id, name: host.name } : null;
    this.sendLive(socket, "live-state", { recording });
  }

  broadcastLiveState() {
    const connections = this.connections();
    const host = this.host(connections);
    for (const { socket } of connections) this.sendLiveState(socket, host);
  }

  async allowedSessions(room, sessions) {
    const { results } = await this.env.DB.prepare(`
      WITH requested AS (SELECT value AS hash FROM json_each(?)),
      active AS (
        SELECT s.session_hash, s.profile_id FROM requested r JOIN profile_sessions s ON s.session_hash = r.hash
        WHERE s.expires_at > ?
        UNION ALL
        SELECT p.session_hash, p.id FROM requested r JOIN profiles p ON p.session_hash = r.hash
      )
      SELECT a.session_hash FROM active a JOIN members m ON m.profile_id = a.profile_id WHERE m.room_id = ?
    `).bind(JSON.stringify([...new Set(sessions)]), Date.now(), room).all();
    return new Set(results.map(row => row.session_hash));
  }

  async checkConnections(room) {
    const connections = this.ctx.getWebSockets();
    if (!connections.length) return [];
    const sessions = connections.map(socket => {
      const info = socket.deserializeAttachment();
      return [socket, typeof info === "string" ? info : info?.sessionHash];
    });
    const allowed = await this.allowedSessions(room, sessions.map(([, hash]) => hash));
    const active = [];
    for (const [socket, hash] of sessions) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      if (allowed.has(hash)) active.push(socket);
      else {
        this.leaveLive(socket);
        socket.close(1008, "Room access changed");
      }
    }
    return active;
  }

  async publish(room) {
    for (const socket of await this.checkConnections(room)) this.send(socket, "changed");
  }

  leaveLive(socket, disconnected = false) {
    const info = socket.deserializeAttachment();
    if (!info?.id) return;
    const { liveUntil, watching, ...idle } = info;
    if (!liveUntil && !watching) return;
    if (!disconnected) socket.serializeAttachment(idle);
    const connections = this.connections().filter(peer => peer.socket !== socket);
    if (liveUntil) {
      for (const peer of connections) {
        if (peer.watching !== info.id) continue;
        const { watching: _, ...viewer } = peer.socket.deserializeAttachment();
        peer.socket.serializeAttachment(viewer);
      }
      const host = this.host(connections);
      for (const peer of connections) this.sendLiveState(peer.socket, host);
    } else {
      const host = connections.find(peer => peer.id === watching);
      if (host) this.sendLive(host.socket, "live-viewer-left", { peer: info.id });
    }
  }

  async webSocketMessage(socket, raw) {
    const original = socket.deserializeAttachment();
    if (!original?.id || typeof raw !== "string" || raw.length > 32_768) {
      socket.close(1008, "Invalid room message");
      return;
    }
    let message;
    try { message = JSON.parse(raw); } catch {
      socket.close(1008, "Invalid room message");
      return;
    }
    const { type, peer, sdp } = message ?? {};
    if (type === "live-stop" || type === "live-leave") {
      if (original.pending === (type === "live-stop" ? "live-start" : "live-watch")) {
        const { intent, pending, ...rest } = original;
        socket.serializeAttachment(rest);
      }
      if (type === "live-stop" ? original.liveUntil : original.watching) this.leaveLive(socket);
      return;
    }
    if (!["live-start", "live-watch", "live-offer", "live-answer"].includes(type)) {
      socket.close(1008, "Invalid room message");
      return;
    }
    const now = Date.now();
    const newWindow = now - (original.signalWindow ?? 0) >= 60_000;
    const count = newWindow ? 1 : (original.signalCount ?? 0) + 1;
    if (count > 30) {
      this.sendLive(socket, "live-error", { message: "Too many live requests. Try again shortly." });
      return;
    }
    const intent = type === "live-start" || type === "live-watch" ? crypto.randomUUID() : null;
    socket.serializeAttachment({
      ...original, signalWindow: newWindow ? now : original.signalWindow, signalCount: count,
      ...(intent ? { intent, pending: type } : {}),
    });
    const active = await this.checkConnections(original.room);
    if (!active.includes(socket) || socket.readyState !== WebSocket.OPEN) return;
    const info = socket.deserializeAttachment();
    if (intent) {
      if (info.intent !== intent) return;
      delete info.intent;
      delete info.pending;
      socket.serializeAttachment(info);
    }
    const connections = this.connections();
    const host = this.host(connections);
    if (type === "live-start") {
      if (host || info.watching) {
        this.sendLive(socket, "live-error", { message: "Another live recording is already in progress." });
        return;
      }
      const liveUntil = Date.now() + liveDuration;
      socket.serializeAttachment({ ...info, liveUntil });
      await this.ctx.storage.setAlarm(Date.now() + accessInterval);
      this.broadcastLiveState();
      if (socket.deserializeAttachment()?.liveUntil === liveUntil) this.sendLive(socket, "live-started");
      return;
    }
    if (!host || !active.includes(host.socket)) return;
    if (type === "live-watch") {
      if (host.id !== peer || host.id === info.id || info.watching) return;
      if (connections.filter(viewer => viewer.watching === host.id).length >= maxViewers) {
        this.sendLive(socket, "live-error", { message: "This live recording already has four viewers." });
        return;
      }
      socket.serializeAttachment({ ...info, watching: host.id });
      this.sendLive(host.socket, "live-viewer", { peer: info.id });
      return;
    }
    if (typeof sdp !== "string" || !sdp.startsWith("v=0")) return;
    if (type === "live-offer" && info.id === host.id) {
      const viewer = connections.find(connection => connection.id === peer && connection.watching === host.id);
      if (viewer && active.includes(viewer.socket)) this.sendLive(viewer.socket, type, { peer: info.id, sdp });
    } else if (type === "live-answer" && info.watching === host.id && peer === host.id) {
      this.sendLive(host.socket, type, { peer: info.id, sdp });
    }
  }

  async alarm() {
    const connections = this.connections();
    const expired = connections.find(connection => connection.liveUntil && connection.liveUntil <= Date.now());
    if (expired) {
      this.leaveLive(expired.socket);
      this.sendLive(expired.socket, "live-ended");
    }
    const host = this.host();
    if (!host) return;
    await this.checkConnections(host.room);
    if (this.host()) await this.ctx.storage.setAlarm(Date.now() + accessInterval);
  }

  async webSocketClose(socket, code, reason) {
    this.leaveLive(socket, true);
    if (socket.readyState === WebSocket.CLOSED || code === 1006) return;
    if ([1004, 1005, 1015].includes(code)) socket.close();
    else socket.close(code, reason);
  }
}
