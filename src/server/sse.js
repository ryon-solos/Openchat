// Minimal Server-Sent Events parser for reading streams from OpenCode and LLM APIs.
// Yields { event, data, id } objects; data is the raw string (callers JSON.parse).
export async function* parseSSE(body, signal) {
  const decoder = new TextDecoder();
  let buf = "";
  let event = { event: "message", data: [], id: undefined };
  const reader = body.getReader();
  const onAbort = () => reader.cancel().catch(() => {});
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buf.search(/\r?\n/)) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + (buf[nl] === "\r" ? 2 : 1));
        if (line === "") {
          if (event.data.length) yield { event: event.event, data: event.data.join("\n"), id: event.id };
          event = { event: "message", data: [], id: undefined };
          continue;
        }
        if (line.startsWith(":")) continue;
        const idx = line.indexOf(":");
        const field = idx < 0 ? line : line.slice(0, idx);
        let val = idx < 0 ? "" : line.slice(idx + 1);
        if (val.startsWith(" ")) val = val.slice(1);
        if (field === "data") event.data.push(val);
        else if (field === "event") event.event = val;
        else if (field === "id") event.id = val;
      }
    }
    // Be lenient with servers that end the stream without a final newline.
    if (buf.startsWith("data:")) event.data.push(buf.slice(5).replace(/^ /, ""));
    if (event.data.length) yield { event: event.event, data: event.data.join("\n"), id: event.id };
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.releaseLock?.();
  }
}
