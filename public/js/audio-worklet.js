// Mic capture for live voice: converts the browser's sample rate (44.1/48 kHz…)
// to the 16 kHz mono 16-bit PCM Gemini Live expects, and posts 100 ms chunks.
// Each output sample is the average of the input samples in its window (a
// simple low-pass), and the window boundary is tracked fractionally so
// non-integer ratios like 44100/16000 keep the exact output rate.
const TARGET = 16000;
const CHUNK = 1600;

class CaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / TARGET;
    this.out = new Int16Array(CHUNK);
    this.n = 0;
    this.acc = 0;
    this.count = 0;
    this.pos = 0;
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      this.acc += ch[i];
      this.count++;
      this.pos += 1;
      if (this.pos >= this.ratio) {
        this.pos -= this.ratio;
        let s = this.acc / this.count;
        s = s < -1 ? -1 : s > 1 ? 1 : s;
        this.out[this.n++] = s < 0 ? s * 0x8000 : s * 0x7fff;
        this.acc = 0;
        this.count = 0;
        if (this.n === CHUNK) {
          this.port.postMessage(this.out.buffer, [this.out.buffer]);
          this.out = new Int16Array(CHUNK);
          this.n = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor("openchat-capture", CaptureProcessor);
