// Live voice mode UI: talk to OpenChat, interrupt it, and let it do things in
// OpenChat and OpenCode. Audio goes browser -> OpenChat server -> Gemini Live.
import { h, fill, icon, toast } from "./ui.js";
import { patch } from "./api.js";

const TOKEN = document.querySelector('meta[name="openchat-token"]')?.content || "";
const OUT_RATE = 24000;

let session = null;

export function isLiveOpen() {
  return !!session;
}

// ctx: { getState, renderWidget, renderTaskLine, onClose(convId) }
export function openLive(ctx) {
  if (session) return;
  session = new LiveSession(ctx);
  session.mount();
}

function b64FromBuffer(buf) {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function pcm16ToFloat(b64) {
  const bin = atob(b64);
  const n = bin.length >> 1;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8);
    if (v >= 0x8000) v -= 0x10000;
    out[i] = v / 0x8000;
  }
  return out;
}

class LiveSession {
  constructor(ctx) {
    this.ctx = ctx;
    this.state = "idle"; // idle | connecting | listening | speaking | thinking | error
    this.muted = false;
    this.sources = new Set();
    this.nextTime = 0;
    this.convId = null;
    this.youLine = "";
    this.botLine = "";
    this.lines = [];
    this.levels = { mic: 0, out: 0 };
    this.onKey = (e) => {
      if (e.key === "Escape") this.close();
      else if (e.key === " " && e.target === document.body) {
        e.preventDefault();
        this.toggleMute();
      }
    };
    this.onTask = (e) => this.#taskUpdated(e.detail);
  }

  // ---------- DOM ----------
  mount() {
    const settings = this.ctx.getState().settings;
    this.canvas = h("canvas", { class: "live-viz", "aria-hidden": "true" });
    this.statusEl = h("div", { class: "live-status", role: "status" }, "Connecting…");
    this.captionsEl = h("div", { class: "live-captions", "aria-live": "polite" });
    this.cardsEl = h("div", { class: "live-cards" });
    this.muteBtn = h("button", { class: "live-btn", "aria-label": "Mute microphone", title: "Mute (Space)", onclick: () => this.toggleMute() }, icon("mic"));
    const textIn = h("input", { class: "input live-text", placeholder: "Or type here…", "aria-label": "Type a message" });
    textIn.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && textIn.value.trim()) {
        this.#send({ type: "text", text: textIn.value.trim() });
        this.#finishLine("you", textIn.value.trim());
        textIn.value = "";
      }
    });
    this.root = h(
      "div",
      { class: "live", role: "dialog", "aria-modal": "true", "aria-label": "Live voice chat" },
      h("div", { class: "live-top" }, h("span", { class: "live-badge" }, h("span", { class: "dot ok" }), "live"), h("span", { style: { flex: 1 } }), h("button", { class: "icon-btn", "aria-label": "Close", onclick: () => this.close() }, icon("x"))),
      h("div", { class: "live-stage" }, this.canvas, this.statusEl),
      settings.live.showCaptions ? this.captionsEl : null,
      this.cardsEl,
      h(
        "div",
        { class: "live-controls" },
        this.muteBtn,
        h("button", { class: "live-btn end", "aria-label": "End voice chat", title: "End (Esc)", onclick: () => this.close() }, icon("x")),
        textIn,
      ),
    );
    document.body.append(this.root);
    document.addEventListener("keydown", this.onKey);
    window.addEventListener("openchat:task", this.onTask);
    // The stage shrinks as captions and cards appear; keep the canvas pixel size in sync.
    this.resizeObs = new ResizeObserver(() => this.#resize());
    this.resizeObs.observe(this.canvas);
    this.#resize();
    this.#draw();
    if (!settings.live.hasKey) this.#keyForm();
    else this.start();
  }

  #keyForm(message) {
    this.#setState("error", message || "Live voice uses Google Gemini");
    const key = h("input", { class: "input", type: "password", placeholder: "Paste your Gemini API key", autocomplete: "off" });
    const go = async () => {
      if (!key.value.trim()) return;
      try {
        this.ctx.getState().settings = await patch("/api/settings", { live: { apiKey: key.value.trim() } });
        fill(this.cardsEl);
        this.start();
      } catch (e) {
        toast(e.message, "err");
      }
    };
    key.addEventListener("keydown", (e) => e.key === "Enter" && go());
    fill(
      this.cardsEl,
      h(
        "div",
        { class: "live-card setup" },
        h("b", {}, "One-time setup"),
        h("p", {}, "Live voice needs a free Gemini key from Google. Open aistudio.google.com/apikey, sign in, press “Create API key”, and paste it here. It stays on this computer."),
        h("div", { class: "row" }, key, h("button", { class: "btn primary", onclick: go }, "Start talking")),
      ),
    );
    key.focus();
  }

  async start() {
    this.#setState("connecting", "Connecting…");
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
    } catch (e) {
      this.#setState("error", e.name === "NotAllowedError" ? "Please allow the microphone to talk with OpenChat." : `Microphone problem: ${e.message}`);
      return;
    }
    this.inCtx = new AudioContext();
    this.outCtx = new AudioContext();
    await this.inCtx.audioWorklet.addModule("/js/audio-worklet.js");
    const src = this.inCtx.createMediaStreamSource(this.stream);
    this.micAnalyser = this.inCtx.createAnalyser();
    this.micAnalyser.fftSize = 256;
    src.connect(this.micAnalyser);
    this.worklet = new AudioWorkletNode(this.inCtx, "openchat-capture");
    src.connect(this.worklet);
    const sink = this.inCtx.createGain();
    sink.gain.value = 0;
    this.worklet.connect(sink).connect(this.inCtx.destination);
    this.worklet.port.onmessage = (e) => {
      if (this.ready && !this.muted) this.#send({ type: "audio", data: b64FromBuffer(e.data) });
    };
    this.outGain = this.outCtx.createGain();
    this.outAnalyser = this.outCtx.createAnalyser();
    this.outAnalyser.fftSize = 256;
    this.outGain.connect(this.outAnalyser).connect(this.outCtx.destination);

    const proto = location.protocol === "https:" ? "wss" : "ws";
    this.ws = new WebSocket(`${proto}://${location.host}/api/live?token=${encodeURIComponent(TOKEN)}`);
    this.ws.onmessage = (e) => this.#onMessage(JSON.parse(e.data));
    this.ws.onclose = () => {
      if (this.state !== "error" && session === this) this.#setState("error", "The voice connection closed.");
      this.ready = false;
    };
  }

  #send(obj) {
    if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(obj));
  }

  #onMessage(m) {
    switch (m.type) {
      case "connecting":
        this.#setState("connecting", "Connecting…");
        break;
      case "reconnecting":
        this.ready = false;
        this.#stopPlayback();
        this.#setState("connecting", "Reconnecting… one moment");
        break;
      case "ready":
        this.ready = true;
        this.#setState("listening", "Listening… just start talking");
        break;
      case "audio":
        this.#play(m.data);
        break;
      case "interrupted":
        this.#stopPlayback();
        if (this.botLine) this.#finishLine("bot", this.botLine + " …");
        this.#setState("listening", "Listening…");
        break;
      case "you":
        this.youLine += m.text;
        if (this.state !== "speaking") this.#setState("listening", "Listening…");
        this.#renderCaptions();
        break;
      case "bot":
        if (this.youLine) this.#finishLine("you", this.youLine);
        this.botLine += m.text;
        this.#renderCaptions();
        break;
      case "turn_complete":
        if (this.youLine) this.#finishLine("you", this.youLine);
        if (this.botLine) this.#finishLine("bot", this.botLine);
        break;
      case "tool":
        if (m.state === "start") this.#setState("thinking", "Working on it…");
        break;
      case "task":
        this.#addCard(m.task.id, this.ctx.renderTaskLine(m.task));
        break;
      case "widget":
        this.#addCard(null, this.ctx.renderWidget(m.widget));
        break;
      case "conversation":
        this.convId = m.id;
        break;
      case "notice":
        toast(m.text);
        break;
      case "error":
        if (m.code === "no_key") this.#keyForm(m.message);
        else this.#setState("error", m.message);
        break;
      case "closed":
        this.#setState("error", m.reason);
        if (/key/i.test(m.reason)) this.#keyForm(m.reason);
        break;
    }
  }

  #addCard(taskId, el) {
    if (!el) return;
    const wrap = h("div", { class: "live-card", "data-live-task": taskId || "" }, el);
    this.cardsEl.append(wrap);
    while (this.cardsEl.childElementCount > 3) this.cardsEl.firstElementChild.remove();
  }

  #taskUpdated(task) {
    const card = this.cardsEl.querySelector(`[data-live-task="${task.id}"]`);
    if (card) fill(card, this.ctx.renderTaskLine(task));
  }

  #finishLine(who, text) {
    this.lines.push({ who, text: text.trim() });
    this.lines = this.lines.slice(-4);
    if (who === "you") this.youLine = "";
    else this.botLine = "";
    this.#renderCaptions();
  }

  #renderCaptions() {
    const rows = [...this.lines];
    if (this.youLine) rows.push({ who: "you", text: this.youLine, live: true });
    if (this.botLine) rows.push({ who: "bot", text: this.botLine, live: true });
    fill(this.captionsEl, ...rows.slice(-4).map((r) => h("p", { class: `cap ${r.who} ${r.live ? "now" : ""}` }, h("b", {}, r.who === "you" ? "You" : "OpenChat"), " ", r.text)));
  }

  #play(b64) {
    const data = pcm16ToFloat(b64);
    if (!data.length) return;
    const buf = this.outCtx.createBuffer(1, data.length, OUT_RATE);
    buf.copyToChannel(data, 0);
    const node = this.outCtx.createBufferSource();
    node.buffer = buf;
    node.connect(this.outGain);
    const now = this.outCtx.currentTime;
    if (this.nextTime < now + 0.02) this.nextTime = now + 0.06; // small jitter buffer
    node.start(this.nextTime);
    this.nextTime += buf.duration;
    this.sources.add(node);
    node.onended = () => {
      this.sources.delete(node);
      if (!this.sources.size && this.state === "speaking") this.#setState("listening", "Listening…");
    };
    if (this.state !== "speaking") this.#setState("speaking", "Speaking… talk anytime to interrupt");
  }

  #stopPlayback() {
    for (const s of this.sources) {
      try {
        s.stop();
      } catch {}
    }
    this.sources.clear();
    this.nextTime = 0;
  }

  toggleMute() {
    this.muted = !this.muted;
    fill(this.muteBtn, icon(this.muted ? "micOff" : "mic"));
    this.muteBtn.classList.toggle("off", this.muted);
    this.muteBtn.setAttribute("aria-label", this.muted ? "Unmute microphone" : "Mute microphone");
    if (this.muted) this.#send({ type: "audio_end" });
    if (this.ready) this.#setState(this.muted ? "muted" : "listening", this.muted ? "Microphone off" : "Listening…");
  }

  #setState(state, text) {
    this.state = state;
    if (this.statusEl) this.statusEl.textContent = text;
    this.root?.setAttribute("data-state", state);
  }

  // ---------- visualiser ----------
  #resize() {
    const dpr = window.devicePixelRatio || 1;
    const r = this.canvas.getBoundingClientRect();
    this.canvas.width = Math.max(1, r.width * dpr);
    this.canvas.height = Math.max(1, r.height * dpr);
  }

  #level(analyser, arr) {
    if (!analyser) return 0;
    analyser.getByteTimeDomainData(arr);
    let sum = 0;
    for (let i = 0; i < arr.length; i++) {
      const v = (arr[i] - 128) / 128;
      sum += v * v;
    }
    return Math.min(1, Math.sqrt(sum / arr.length) * 4);
  }

  #draw() {
    const c = this.canvas;
    const g = c.getContext("2d");
    const css = getComputedStyle(document.documentElement);
    const primary = css.getPropertyValue("--primary").trim() || "#fab283";
    const accent = css.getPropertyValue("--fg").trim() || "#eee";
    const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const timeArr = new Uint8Array(128);
    const freqArr = new Uint8Array(128);
    let t = 0;
    const frame = () => {
      if (session !== this) return;
      t += 1 / 60;
      const mic = this.muted ? 0 : this.#level(this.micAnalyser, timeArr);
      const out = this.#level(this.outAnalyser, timeArr);
      this.levels.mic += (mic - this.levels.mic) * 0.25;
      this.levels.out += (out - this.levels.out) * 0.25;
      const speaking = this.levels.out > this.levels.mic;
      const level = Math.max(this.levels.mic, this.levels.out);
      const color = speaking ? primary : accent;
      const w = c.width;
      const hgt = c.height;
      const cx = w / 2;
      const cy = hgt / 2;
      const base = Math.min(w, hgt) * 0.18;
      g.clearRect(0, 0, w, hgt);
      // glow
      const glow = g.createRadialGradient(cx, cy, base * 0.4, cx, cy, base * (2.2 + level * 1.5));
      glow.addColorStop(0, hexA(color, 0.35 + level * 0.3));
      glow.addColorStop(1, hexA(color, 0));
      g.fillStyle = glow;
      g.fillRect(0, 0, w, hgt);
      // frequency ring
      const analyser = speaking ? this.outAnalyser : this.micAnalyser;
      if (analyser && !reduce) {
        analyser.getByteFrequencyData(freqArr);
        const bars = 72;
        g.strokeStyle = hexA(color, 0.85);
        g.lineCap = "round";
        g.lineWidth = Math.max(2, base * 0.045);
        for (let i = 0; i < bars; i++) {
          const v = freqArr[Math.floor((i / bars) * 64)] / 255;
          const a = (i / bars) * Math.PI * 2 + t * 0.2;
          const r1 = base * 1.25;
          const r2 = r1 + base * (0.08 + v * 0.9);
          g.beginPath();
          g.moveTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1);
          g.lineTo(cx + Math.cos(a) * r2, cy + Math.sin(a) * r2);
          g.stroke();
        }
      }
      // breathing orb
      const idle = this.state === "connecting" || this.state === "thinking" ? 0.06 * Math.sin(t * 3) : 0.02 * Math.sin(t * 1.5);
      const r = base * (1 + idle + level * 0.35);
      const orb = g.createRadialGradient(cx - r * 0.3, cy - r * 0.3, r * 0.1, cx, cy, r);
      orb.addColorStop(0, hexA(color, 1));
      orb.addColorStop(1, hexA(color, 0.55));
      g.fillStyle = orb;
      g.beginPath();
      g.arc(cx, cy, r, 0, Math.PI * 2);
      g.fill();
      this.raf = requestAnimationFrame(frame);
    };
    frame();
  }

  close() {
    if (session !== this) return;
    session = null;
    cancelAnimationFrame(this.raf);
    this.#stopPlayback();
    try {
      this.ws?.close();
    } catch {}
    this.stream?.getTracks().forEach((t) => t.stop());
    this.inCtx?.close().catch(() => {});
    this.outCtx?.close().catch(() => {});
    document.removeEventListener("keydown", this.onKey);
    window.removeEventListener("openchat:task", this.onTask);
    this.resizeObs?.disconnect();
    this.root.remove();
    this.ctx.onClose?.(this.convId);
  }
}

// "#rrggbb" + alpha -> rgba(); falls back to the colour as-is.
function hexA(hex, a) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${Math.max(0, Math.min(1, a)).toFixed(3)})`;
}
