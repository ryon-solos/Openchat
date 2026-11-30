// In-process event bus. The browser subscribes over SSE at /api/events.
import { EventEmitter } from "node:events";

export class Bus extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(100);
  }
  publish(type, data) {
    this.emit("event", { type, data, at: Date.now() });
  }
}

export function attachSseClient(bus, req, res) {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-store",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  res.write(": connected\n\n");
  const onEvent = (evt) => res.write(`data: ${JSON.stringify(evt)}\n\n`);
  const ping = setInterval(() => res.write(": ping\n\n"), 20000);
  bus.on("event", onEvent);
  req.on("close", () => {
    clearInterval(ping);
    bus.off("event", onEvent);
  });
}
