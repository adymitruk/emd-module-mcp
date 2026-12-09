import http from "node:http";
import crypto from "node:crypto";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function encodeFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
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
  return Buffer.concat([header, payloadBuf]);
}

function decodeFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const b0 = buffer[offset];
    const b1 = buffer[offset + 1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let payloadLen = b1 & 0x7f;
    let pos = offset + 2;

    if (payloadLen === 126) {
      if (pos + 2 > buffer.length) break;
      payloadLen = buffer.readUInt16BE(pos);
      pos += 2;
    } else if (payloadLen === 127) {
      if (pos + 8 > buffer.length) break;
      payloadLen = Number(buffer.readBigUInt64BE(pos));
      pos += 8;
    }

    const maskLen = masked ? 4 : 0;
    if (pos + maskLen + payloadLen > buffer.length) break;

    let payload = buffer.subarray(pos + maskLen, pos + maskLen + payloadLen);
    if (masked) {
      const mask = buffer.subarray(pos, pos + 4);
      const unmasked = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i++) {
        unmasked[i] = payload[i] ^ mask[i & 3];
      }
      payload = unmasked;
    }
    frames.push({ fin, opcode, payload });
    offset = pos + maskLen + payloadLen;
  }
  return { frames, remaining: buffer.subarray(offset) };
}

export function createWsBridge({ host = "127.0.0.1", port = 4789, onCapabilitiesChange } = {}) {
  const clients = new Set();
  const pending = new Map();
  let nextRpcId = 1;
  let nextClientId = 1;
  let currentClient = null;
  let lastCapsKey = "";

  function activeClient() {
    if (currentClient && !currentClient.socket.destroyed) return currentClient;
    for (const c of clients) {
      if (!c.socket.destroyed) return c;
    }
    return null;
  }

  function activeCapabilities() {
    const client = activeClient();
    if (!client || !client.meta || !client.meta.capabilities) return null;
    return client.meta.capabilities;
  }

  function notifyCapsIfChanged() {
    const caps = activeCapabilities();
    const key = caps ? JSON.stringify(caps) : "offline";
    if (key === lastCapsKey) return;
    lastCapsKey = key;
    if (typeof onCapabilitiesChange === "function") {
      onCapabilitiesChange(caps);
    }
  }

  const server = http.createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, clients: clients.size }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = crypto
      .createHash("sha1")
      .update(key + WS_GUID)
      .digest("base64");

    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n")
    );

    const client = {
      id: nextClientId++,
      socket,
      meta: { title: "", url: "" },
      buf: Buffer.alloc(0),
      fragments: [],
      fragOpcode: 0,
      sendText(str) {
        if (!socket.destroyed) {
          socket.write(encodeFrame(0x01, Buffer.from(str, "utf8")));
        }
      },
      close() {
        if (!socket.destroyed) {
          try {
            socket.write(encodeFrame(0x08, Buffer.alloc(0)));
          } catch (_) {}
          socket.end();
        }
      },
    };

    clients.add(client);
    currentClient = client;

    socket.on("data", (chunk) => {
      client.buf = Buffer.concat([client.buf, chunk]);
      const { frames, remaining } = decodeFrames(client.buf);
      client.buf = remaining;
      for (const frame of frames) {
        if (frame.opcode === 0x08) {
          client.close();
          return;
        }
        if (frame.opcode === 0x09) {
          if (!socket.destroyed) socket.write(encodeFrame(0x0a, frame.payload));
          continue;
        }
        if (frame.opcode === 0x0a) continue;

        if (frame.opcode === 0x01 || frame.opcode === 0x02) {
          client.fragOpcode = frame.opcode;
          client.fragments = [frame.payload];
        } else if (frame.opcode === 0x00) {
          client.fragments.push(frame.payload);
        }

        if (frame.fin) {
          const msgStr = Buffer.concat(client.fragments).toString("utf8");
          client.fragments = [];
          handleClientMessage(client, msgStr);
        }
      }
    });

    const cleanup = () => {
      clients.delete(client);
      if (currentClient === client) {
        currentClient = clients.size ? [...clients][clients.size - 1] : null;
      }
      for (const [id, item] of pending) {
        if (item.client === client) {
          clearTimeout(item.timer);
          pending.delete(id);
          item.reject(new Error("Connected board disconnected"));
        }
      }
      notifyCapsIfChanged();
    };

    socket.on("close", cleanup);
    socket.on("error", cleanup);
  });

  function normalizeCaps(raw) {
    if (!raw || typeof raw !== "object") {
      return { edit: true, analyzer: true, ai: false };
    }
    return {
      edit: raw.edit !== false,
      analyzer: raw.analyzer !== false,
      ai: raw.ai === true,
    };
  }

  function handleClientMessage(client, raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch (_) {
      return;
    }
    if (msg && msg.type === "hello") {
      client.meta = {
        title: String(msg.title || ""),
        url: String(msg.url || ""),
        client: String(msg.client || "browser"),
        capabilities: normalizeCaps(msg.capabilities),
      };
      notifyCapsIfChanged();
      return;
    }
    if (msg && msg.type === "capabilities") {
      client.meta = {
        ...(client.meta || {}),
        capabilities: normalizeCaps(msg.capabilities),
      };
      notifyCapsIfChanged();
      return;
    }
    if (msg && msg.id != null && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new Error(msg.error.message || String(msg.error)));
      } else {
        entry.resolve(msg.result);
      }
    }
  }

  function call(method, params = {}, timeoutMs = 8000) {
    const client = activeClient();
    if (!client) {
      return Promise.reject(
        new Error("No live EMD board connected to MCP bridge. Open a board with the MCP Bridge module enabled or pass filePath for offline inspection.")
      );
    }
    const id = nextRpcId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timed out waiting for board response to ${method}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer, client });
      client.sendText(JSON.stringify({ id, method, params }));
    });
  }

  async function start() {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    const addr = server.address();
    return { host, port: typeof addr === "object" && addr ? addr.port : port };
  }

  async function close() {
    for (const c of clients) c.close();
    clients.clear();
    for (const [id, item] of pending) {
      clearTimeout(item.timer);
      pending.delete(id);
      item.reject(new Error("Bridge closed"));
    }
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return {
    start,
    close,
    call,
    activeCapabilities,
    clientCount: () => clients.size,
    listClients: () => [...clients].map((c) => ({ id: c.id, ...c.meta })),
    address: () => server.address(),
  };
}
