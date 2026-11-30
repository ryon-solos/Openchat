// Minimal RFC 6455 WebSocket server endpoint (no dependencies).
// Handles the handshake, masked client frames, fragmentation, ping/pong and
// close. Used for the browser <-> OpenChat live-voice channel, and by the tests
// to stand in for Gemini's endpoint.
import crypto from "node:crypto";
import { EventEmitter } from "node:events";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_MESSAGE = 8 * 1024 * 1024;

export function acceptWebSocket(req, socket, head) {
  const key = req.headers["sec-websocket-key"];
  if (!key || String(req.headers.upgrade).toLowerCase() !== "websocket") {
    socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    return null;
  }
  const accept = crypto.createHash("sha1").update(key + GUID).digest("base64");
  socket.write(["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Accept: ${accept}`, "", ""].join("\r\n"));
  const ws = new ServerSocket(socket);
  if (head?.length) ws.onData(head);
  return ws;
}

export function rejectUpgrade(socket, status, message) {
  socket.end(`HTTP/1.1 ${status} ${message}\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${message}`);
}

class ServerSocket extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.fragments = [];
    this.fragOpcode = 0;
    this.open = true;
    socket.setNoDelay(true);
    socket.on("data", (d) => this.onData(d));
    socket.on("close", () => this.#closed(1006, ""));
    socket.on("error", () => this.#closed(1006, ""));
  }

  onData(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    while (this.open) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        const big = this.buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_MESSAGE)) return this.close(1009, "message too big");
        len = Number(big);
        off = 10;
      }
      if (!masked) return this.close(1002, "client frames must be masked");
      if (this.buf.length < off + 4 + len) return;
      const mask = this.buf.subarray(off, off + 4);
      const payload = Buffer.from(this.buf.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      this.buf = this.buf.subarray(off + 4 + len);
      this.#frame(fin, opcode, payload);
    }
  }

  #frame(fin, opcode, payload) {
    if (opcode === 0x8) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
      this.#send(0x8, payload.subarray(0, 2));
      this.socket.end();
      return this.#closed(code, payload.subarray(2).toString("utf8"));
    }
    if (opcode === 0x9) return this.#send(0xa, payload);
    if (opcode === 0xa) return;
    if (opcode === 0x1 || opcode === 0x2) {
      this.fragOpcode = opcode;
      this.fragments = [payload];
    } else if (opcode === 0x0) {
      this.fragments.push(payload);
    } else return this.close(1002, "bad opcode");
    const total = this.fragments.reduce((n, f) => n + f.length, 0);
    if (total > MAX_MESSAGE) return this.close(1009, "message too big");
    if (!fin) return;
    const data = Buffer.concat(this.fragments);
    this.fragments = [];
    this.emit("message", this.fragOpcode === 0x1 ? data.toString("utf8") : data, this.fragOpcode === 0x2);
  }

  #send(opcode, payload) {
    if (!this.open && opcode !== 0x8) return;
    const len = payload.length;
    let header;
    if (len < 126) header = Buffer.from([0x80 | opcode, len]);
    else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    if (!this.socket.destroyed) this.socket.write(Buffer.concat([header, payload]));
  }

  send(data) {
    if (typeof data === "string") this.#send(0x1, Buffer.from(data, "utf8"));
    else this.#send(0x2, Buffer.isBuffer(data) ? data : Buffer.from(data));
  }

  sendJson(obj) {
    this.send(JSON.stringify(obj));
  }

  close(code = 1000, reason = "") {
    if (!this.open) return;
    const r = Buffer.from(String(reason).slice(0, 120), "utf8");
    const p = Buffer.alloc(2 + r.length);
    p.writeUInt16BE(code, 0);
    r.copy(p, 2);
    this.#send(0x8, p);
    this.socket.end();
    this.#closed(code, reason);
  }

  #closed(code, reason) {
    if (!this.open) return;
    this.open = false;
    this.emit("close", code, reason);
  }
}
