const iceServers = [{ urls: "stun:stun.cloudflare.com:3478" }];

function gatherIce(peer) {
  if (peer.iceGatheringState === "complete") return Promise.resolve();
  return new Promise(resolve => {
    const timer = setTimeout(finish, 3000);
    function finish() {
      clearTimeout(timer);
      peer.removeEventListener("icegatheringstatechange", changed);
      resolve();
    }
    function changed() {
      if (peer.iceGatheringState === "complete") finish();
    }
    peer.addEventListener("icegatheringstatechange", changed);
  });
}

export class LiveRecording {
  constructor({ panel, label, button, video, unmute, send, notice }) {
    this.panel = panel;
    this.label = label;
    this.button = button;
    this.video = video;
    this.unmute = unmute;
    this.send = send;
    this.notice = notice;
    this.peers = new Map();
    button.addEventListener("click", () => this.watching ? this.stopWatching() : this.watch());
    unmute.addEventListener("click", () => void this.playLive());
    video.addEventListener("volumechange", () => this.updateUnmute());
    document.addEventListener("visibilitychange", () => this.autoWatch());
  }

  render() {
    this.panel.hidden = !this.available || !window.RTCPeerConnection;
    this.label.textContent = this.available
      ? (this.watching && !this.video.srcObject ? "Connecting to " + this.available.name + "…" : this.available.name + " is recording live")
      : "";
    this.button.textContent = this.watching ? "Stop watching" : "Watch live";
    this.video.hidden = !this.video.srcObject;
    this.updateUnmute();
  }

  updateUnmute() {
    this.unmute.hidden = !this.video.srcObject || !this.video.muted;
    if (this.unmute.hidden && document.activeElement === this.unmute) this.video.focus({ preventScroll: true });
  }

  async playLive() {
    const stream = this.video.srcObject;
    if (!stream) return;
    this.video.muted = false;
    try {
      await this.video.play();
    } catch (error) {
      if (error.name !== "NotAllowedError" || this.video.srcObject !== stream) return;
      this.video.muted = true;
      await this.video.play().catch(() => {});
    }
  }

  broadcast(stream, update) {
    if (!window.RTCPeerConnection || this.watching) return false;
    this.capture = stream;
    this.updateHost = update;
    this.announceBroadcast();
    return true;
  }

  announceBroadcast() {
    if (!this.capture || this.announced) return;
    this.announced = this.send("live-start");
    this.updateHost(this.announced ? "Starting live preview…" : "Waiting for the room connection…");
  }

  clearBroadcast() {
    this.capture = null;
    this.updateHost = null;
    this.announced = false;
    for (const id of this.peers.keys()) this.closePeer(id);
  }

  stopBroadcast(stream) {
    if (!stream || stream !== this.capture) return;
    this.send("live-stop");
    this.clearBroadcast();
  }

  watch() {
    if (!this.available || this.watching || this.capture || !window.RTCPeerConnection) return;
    this.watching = this.available.id;
    if (!this.send("live-watch", { peer: this.watching })) {
      this.stopWatching("Live viewing is unavailable. Try again when connected.");
      return;
    }
    this.watchTimer = setTimeout(() => this.stopWatching("Couldn’t connect to the live video."), 15_000);
    this.render();
  }

  autoWatch() {
    if (!document.hidden && this.available?.id !== this.dismissed) this.watch();
  }

  closePeer(id) {
    this.peers.get(id)?.close();
    this.peers.delete(id);
  }

  stopWatching(message, tellRoom = true) {
    if (!this.watching) return;
    if (tellRoom) this.dismissed = this.watching;
    if (tellRoom) this.send("live-leave");
    clearTimeout(this.watchTimer);
    this.closePeer(this.watching);
    this.watching = null;
    this.video.srcObject = null;
    this.render();
    if (message) this.notice(message);
  }

  reset() {
    this.available = null;
    this.dismissed = null;
    this.stopWatching(null, false);
    this.updateHost?.("Live preview disconnected. Your recording is still running.");
    this.clearBroadcast();
    this.render();
  }

  connect(id) {
    this.closePeer(id);
    const peer = new RTCPeerConnection({ iceServers });
    this.peers.set(id, peer);
    peer.addEventListener("connectionstatechange", () => {
      if (this.peers.get(id) !== peer) return;
      if (peer.connectionState === "connected" && this.watching === id) clearTimeout(this.watchTimer);
      if (peer.connectionState === "failed") {
        if (this.watching === id) this.stopWatching("Couldn’t connect to the live video.");
        else this.closePeer(id);
      }
    });
    return peer;
  }

  async handle({ type, recording, peer: id, sdp, message }) {
    try {
      if (type === "live-state") {
        if (recording?.id !== this.available?.id) this.dismissed = null;
        this.available = recording;
        if (this.watching && this.watching !== recording?.id) this.stopWatching("Live recording ended.", false);
        this.render();
        this.autoWatch();
      } else if (type === "live-started") {
        this.updateHost?.("Live now · Room members can watch.");
      } else if (type === "live-ended" || type === "live-error") {
        if (this.capture) {
          this.updateHost?.(message || "Live preview ended. Your recording is still running.");
          this.clearBroadcast();
        } else if (this.watching) {
          this.stopWatching(message || "Live recording ended.");
        }
      } else if (type === "live-viewer-left") {
        this.closePeer(id);
      } else if (type === "live-viewer" && this.capture) {
        const peer = this.connect(id);
        for (const track of this.capture.getTracks()) peer.addTrack(track, this.capture);
        await peer.setLocalDescription(await peer.createOffer());
        await gatherIce(peer);
        if (this.peers.get(id) === peer) this.send("live-offer", { peer: id, sdp: peer.localDescription.sdp });
      } else if (type === "live-answer") {
        await this.peers.get(id)?.setRemoteDescription({ type: "answer", sdp });
      } else if (type === "live-offer" && this.watching === id) {
        const peer = this.connect(id);
        peer.addEventListener("track", ({ streams }) => {
          const [stream] = streams;
          if (this.peers.get(id) !== peer || this.video.srcObject || !stream?.getAudioTracks().length || !stream.getVideoTracks().length) return;
          this.video.srcObject = stream;
          this.render();
          void this.playLive();
        });
        await peer.setRemoteDescription({ type: "offer", sdp });
        await peer.setLocalDescription(await peer.createAnswer());
        await gatherIce(peer);
        if (this.peers.get(id) === peer) this.send("live-answer", { peer: id, sdp: peer.localDescription.sdp });
      }
    } catch {
      if (this.watching === id) this.stopWatching("Couldn’t connect to the live video.");
      else this.closePeer(id);
    }
  }
}
