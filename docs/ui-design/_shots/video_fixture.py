"""Original Canvas -> MediaRecorder MP4 and an owned, disposable real NAS.

No downloaded media, ffmpeg, new dependency, or shared NAS mutation is used. The
procedural image (moving shapes and elapsed-time text) is created by this script.
The generated fixture is original test output, offered under CC0-1.0. Only MP4
recorders are considered; absence of an encoder fails instead of supplying fake
bytes. Real playback is asserted separately through the application's video UI.
"""

from __future__ import annotations

import base64
import hashlib
import json
import math
import os
from pathlib import Path
import secrets
import shutil
import socket
import struct
import subprocess
import tempfile
import time

ROOT = Path(__file__).resolve().parents[3]
VIDEO_NAME = "真实画布视频.mp4"
VIDEO_VIRTUAL = "/photo/家庭/视频/" + VIDEO_NAME

GENERATE = r"""async ({seconds}) => {
  const candidates = [
    'video/mp4;codecs=avc1.42001E',
    'video/mp4;codecs=avc1.42E01E',
    'video/mp4;codecs=avc1',
    'video/mp4',
  ];
  const support = candidates.map(mime => ({mime, supported: MediaRecorder.isTypeSupported(mime)}));
  const chosen = support.find(row => row.supported)?.mime;
  if (!chosen) throw new Error('No real MP4 MediaRecorder encoder: ' + JSON.stringify(support));
  const canvas = document.createElement('canvas');
  canvas.width = 320;
  canvas.height = 180;
  document.body.append(canvas);
  const g = canvas.getContext('2d');
  const stream = canvas.captureStream(24);
  const recorder = new MediaRecorder(stream, {mimeType: chosen, videoBitsPerSecond: 500000});
  const chunks = [];
  let frames = 0;
  let animation = 0;
  const began = performance.now();
  const draw = () => {
    const elapsed = (performance.now() - began) / 1000;
    g.fillStyle = '#122f47'; g.fillRect(0, 0, canvas.width, canvas.height);
    g.fillStyle = '#edf6f9'; g.font = 'bold 20px sans-serif';
    g.fillText('NAS genuine MP4', 18, 33);
    g.font = '18px monospace'; g.fillText(elapsed.toFixed(2) + ' s / ' + frames + ' frames', 18, 61);
    g.fillStyle = '#52b788';
    g.fillRect(12 + (elapsed * 38) % 225, 83, 70, 40);
    g.beginPath(); g.fillStyle = '#ffb703';
    g.arc(160 + Math.sin(elapsed * 3) * 117, 148, 16, 0, Math.PI * 2); g.fill();
    frames++;
    animation = requestAnimationFrame(draw);
  };
  draw();
  try {
    const finished = new Promise((resolve, reject) => {
      recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
      recorder.onerror = event => reject(new Error(event.error?.message || 'MediaRecorder error'));
      recorder.onstop = resolve;
    });
    recorder.start(250);
    await new Promise(resolve => setTimeout(resolve, seconds * 1000));
    recorder.stop();
    await finished;
    const blob = new Blob(chunks, {type: recorder.mimeType});
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    for (let index = 0; index < bytes.length; index += 8192) {
      binary += String.fromCharCode(...bytes.subarray(index, index + 8192));
    }
    return {base64: btoa(binary), bytes: bytes.length, mime: recorder.mimeType,
      requestedMime: chosen, supportedMimes: support, drawnFrames: frames,
      width: canvas.width, height: canvas.height, requestedSeconds: seconds,
      recordedMs: performance.now() - began};
  } finally {
    cancelAnimationFrame(animation);
    for (const track of stream.getTracks()) track.stop();
    canvas.remove();
  }
}"""


def generate_mp4(browser, target: Path, seconds=12):
    context = browser.new_context()
    page = context.new_page()
    try:
        page.goto("about:blank")
        sample = page.evaluate(GENERATE, {"seconds": seconds})
        data = base64.b64decode(sample.pop("base64"), validate=True)
        if sample["bytes"] != len(data) or len(data) < 4096 or data[4:8] != b"ftyp":
            raise RuntimeError("MediaRecorder did not produce an actual ISO MP4 container")
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        sample.update({"sha256": hashlib.sha256(data).hexdigest(),
                       "containerFtyp": data[8:12].decode("ascii", errors="replace"),
                       "source": "Original procedural Canvas animation encoded by local Chromium MediaRecorder",
                       "license": "CC0-1.0 (original generated test output)",
                       "networkMediaSource": None})
        return sample
    finally:
        context.close()


def wav_bytes(seconds=30, rate=8000):
    """Same 480044-byte 220Hz PCM fixture as seed-nas.ts; leave shared seed alone."""
    count = seconds * rate
    pcm = bytearray(count * 2)
    for index in range(count):
        # JS Math.round(x) is floor(x + .5), unlike Python's ties-to-even round.
        value = math.floor(math.sin(2 * math.pi * 220 * index / rate) * 8192 + 0.5)
        struct.pack_into("<h", pcm, index * 2, value)
    header = struct.pack("<4sI4s4sIHHIIHH4sI", b"RIFF", 36 + len(pcm), b"WAVE", b"fmt ",
                         16, 1, 1, rate, rate * 2, 2, 16, b"data", len(pcm))
    return header + pcm


class RealVideoNas:
    """Own and clean only this instance's temporary directory and child process."""

    def __init__(self, playwright, browser, node=None, seconds=12):
        self.playwright = playwright
        self.browser = browser
        self.node = node or shutil.which("node") or "node"
        self.seconds = seconds
        self.temp = None
        self.process = None
        self.log = None
        self.root = None
        self.url = None
        self.token = secrets.token_urlsafe(32)
        self.sample = None
        self.cleanup = {}

    def start(self):
        self.temp = tempfile.TemporaryDirectory(prefix="nas-real-video-")
        self.root = Path(self.temp.name)
        storage = self.root / "storage"
        target = storage / "家庭" / "视频" / VIDEO_NAME
        self.sample = generate_mp4(self.browser, target, self.seconds)
        wav = storage / "家庭" / "音乐" / "试听.wav"
        wav.parent.mkdir(parents=True)
        wav.write_bytes(wav_bytes())
        self.sample["wavBytes"] = wav.stat().st_size
        with socket.socket() as candidate:
            candidate.bind(("127.0.0.1", 0))
            port = candidate.getsockname()[1]
        self.url = f"http://127.0.0.1:{port}"
        env = {key: value for key, value in os.environ.items()
               if not key.startswith(("NAS_", "ENGINE_", "GUEST_INBOX_"))}
        env.update({"NODE_OPTIONS": "", "NAS_HOST": "127.0.0.1", "NAS_PORT": str(port),
                    "NAS_TOKEN": self.token, "NAS_CONFIG": str(self.root / "absent-config.json"),
                    "NAS_DATA_DIR": str(self.root / "data"),
                    "NAS_ROOTS": json.dumps([{"virtual": "/photo", "disk": str(storage)}]),
                    "GUEST_INBOX_DATA_DIR": str(self.root / "guest-data"),
                    "GUEST_INBOX_UPLOAD_DIR": str(self.root / "uploads"),
                    "GUEST_INBOX_TMP_DIR": str(self.root / "upload-parts"),
                    "GUEST_INBOX_ARCHIVE_DIR": str(self.root / "archive")})
        self.log = (self.root / "server.log").open("wb")
        self.process = subprocess.Popen([self.node, str(ROOT / "server/src/index.js")],
                                        cwd=str(ROOT / "server"), env=env,
                                        stdin=subprocess.DEVNULL, stdout=self.log, stderr=subprocess.STDOUT)
        request = self.playwright.request.new_context(extra_http_headers={"Authorization": "Bearer " + self.token})
        try:
            until = time.monotonic() + 12
            while time.monotonic() < until:
                if self.process.poll() is not None:
                    raise RuntimeError("Owned video NAS exited: " + (self.root / "server.log").read_text(encoding="utf-8", errors="replace")[-4000:])
                try:
                    response = request.get(self.url + "/api/v1/ping", timeout=750)
                    if response.status == 200 and response.json().get("service") == "nas-sync":
                        return self
                except Exception:
                    pass
                time.sleep(0.05)
            raise RuntimeError("Owned video NAS did not become ready within 12 seconds")
        finally:
            request.dispose()

    def close(self):
        if self.process is not None and self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait(timeout=5)
        self.cleanup["ownedServerStopped"] = self.process is None or self.process.poll() is not None
        if self.log is not None:
            self.log.close()
        if self.temp is not None:
            self.temp.cleanup()
        self.cleanup["temporaryDirectoryRemoved"] = self.root is None or not self.root.exists()

    def evidence(self):
        return {"url": self.url, "ownedByScript": True, "sharedNasMutated": False,
                "virtualVideo": VIDEO_VIRTUAL, "sample": self.sample, "cleanup": self.cleanup}
