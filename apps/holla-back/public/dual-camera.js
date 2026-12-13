const size = 640;
const frameRate = 24;

export async function composeCameras(canvas, primary, deviceId, signal) {
  const context = canvas.getContext("2d", { alpha: false });
  if (!context) throw new Error("Canvas recording is unavailable.");
  const secondary = await navigator.mediaDevices.getUserMedia({
    video: { deviceId: { exact: deviceId }, width: { ideal: 640 }, height: { ideal: 480 } },
    audio: false,
  });
  const sources = [];
  let interval;
  let output;
  let timer;

  function release() {
    clearInterval(interval);
    secondary.getTracks().forEach(track => track.stop());
    output?.getVideoTracks().forEach(track => track.stop());
    sources.forEach(video => { video.srcObject = null; });
  }

  try {
    signal.throwIfAborted();
    signal.addEventListener("abort", release, { once: true });
    for (const input of [primary, secondary]) {
      const video = document.createElement("video");
      video.muted = true;
      video.playsInline = true;
      video.srcObject = input;
      sources.push(video);
    }
    const ready = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("The camera feeds didn’t start.")), 4000);
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    await Promise.race([Promise.all(sources.map(video => video.play())), ready]);
    signal.throwIfAborted();
    const tracks = [...primary.getVideoTracks(), ...secondary.getVideoTracks()];
    if (tracks.length !== 2 || tracks.some(track => track.readyState !== "live" || track.muted)
      || sources.some(video => !video.videoWidth || !video.videoHeight)) {
      throw new Error("Both camera feeds must be available.");
    }

    canvas.width = canvas.height = size;
    const sideBySide = sources[0].videoWidth < sources[0].videoHeight;
    const width = sideBySide ? size / 2 : size;
    const height = sideBySide ? size : size / 2;
    function draw() {
      context.fillStyle = "#191724";
      context.fillRect(0, 0, size, size);
      for (const [index, video] of sources.entries()) {
        if (!video.videoWidth || !video.videoHeight) continue;
        const x = sideBySide ? index * width : 0;
        const y = sideBySide ? 0 : index * height;
        const matching = (video.videoWidth < video.videoHeight) === sideBySide;
        const scale = (matching ? Math.max : Math.min)(width / video.videoWidth, height / video.videoHeight);
        const w = video.videoWidth * scale;
        const h = video.videoHeight * scale;
        context.save();
        context.beginPath();
        context.rect(x, y, width, height);
        context.clip();
        context.drawImage(video, x + (width - w) / 2, y + (height - h) / 2, w, h);
        context.restore();
      }
    }

    draw();
    output = canvas.captureStream(frameRate);
    primary.getAudioTracks().forEach(track => output.addTrack(track));
    interval = setInterval(draw, 1000 / frameRate);
    return { stream: output, tracks };
  } catch (error) {
    release();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
