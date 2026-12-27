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

export function createWsBridge({
  host = "127.0.0.1",
  port = 4789,
  allowPortFallback = false,
  project = "",
  token = "",
  allowOrigins = [],
  onCapabilitiesChange,
  onHttpRequest,
  getHealthExtras,
} = {}) {
  const clients = new Set();
  const pending = new Map();
  let nextRpcId = 1;
  let nextClientId = 1;
  let currentClient = null;
  let selectedBoardId = null;
  let lastCapsKey = "";

  function originMatches(reqOrigin, allowed) {
    if (!reqOrigin || !allowed) return false;
    if (reqOrigin === allowed) return true;
    // Allow any loopback port when bare http://localhost or http://127.0.0.1 is whitelisted
    if (allowed === "http://localhost" && /^http:\/\/localhost(:\d+)?$/.test(reqOrigin)) return true;
    if (allowed === "http://127.0.0.1" && /^http:\/\/127\.0\.0\.1(:\d+)?$/.test(reqOrigin)) return true;
    return false;
  }

  function corsHeaders(req) {
    const reqOrigin = req && req.headers ? req.headers.origin : "";
    let allowOrigin = "*";
    if (allowOrigins.length > 0) {
      if (reqOrigin && allowOrigins.some((a) => originMatches(reqOrigin, a))) {
        allowOrigin = reqOrigin;
      } else {
        allowOrigin = allowOrigins[0];
      }
    } else if (reqOrigin) {
      allowOrigin = reqOrigin;
    }
    return {
      "Access-Control-Allow-Origin": allowOrigin,
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
      "Access-Control-Allow-Headers":
        "Content-Type, Authorization, X-Emd-Token, X-Emd-Session-Id, X-Hermes-Session-Id, Mcp-Session-Id",
      "Access-Control-Allow-Private-Network": "true",
    };
  }

  function originAllowed(req) {
    if (!allowOrigins.length) return true;
    const reqOrigin = req && req.headers ? req.headers.origin : "";
    if (!reqOrigin) return true;
    return allowOrigins.some((a) => originMatches(reqOrigin, a));
  }

  function tokenValid(req) {
    if (!token) return true;
    const auth = req && req.headers && req.headers.authorization;
    if (auth === `Bearer ${token}`) return true;
    const hdrTok = req && req.headers && req.headers["x-emd-token"];
    if (hdrTok === token) return true;
    try {
      const u = new URL(req.url || "/", `http://${host}`);
      if (u.searchParams.get("token") === token) return true;
    } catch (_) {}
    return false;
  }

  function activeClient(boardId) {
    if (boardId) {
      for (const c of clients) {
        if (!c.socket.destroyed && c.boardId === boardId) return c;
      }
      return null;
    }
    if (selectedBoardId) {
      for (const c of clients) {
        if (!c.socket.destroyed && c.boardId === selectedBoardId) return c;
      }
    }
    if (currentClient && !currentClient.socket.destroyed) return currentClient;
    for (const c of clients) {
      if (!c.socket.destroyed) return c;
    }
    return null;
  }

  function selectClient(boardId) {
    if (!boardId) {
      selectedBoardId = null;
      notifyCapsIfChanged();
      return null;
    }
    for (const c of clients) {
      if (!c.socket.destroyed && c.boardId === boardId) {
        selectedBoardId = boardId;
        currentClient = c;
        notifyCapsIfChanged();
        return { boardId: c.boardId, ...c.meta };
      }
    }
    throw new Error(`Connected board not found: ${boardId}`);
  }

  function activeCapabilities(boardId) {
    const client = activeClient(boardId);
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
    const headers = corsHeaders(req);
    if (req.method === "OPTIONS") {
      res.writeHead(204, headers);
      res.end();
      return;
    }
    if (!originAllowed(req)) {
      res.writeHead(403, { ...headers, "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Origin not allowed" }));
      return;
    }
    if (req.url && req.url.split("?")[0] === "/health") {
      const writeHealth = (extras) => {
        res.writeHead(200, { ...headers, "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            project: project || undefined,
            clients: clients.size,
            selectedBoardId: activeClient()?.boardId || null,
            boards: [...clients].map((c) => ({ boardId: c.boardId, ...c.meta })),
            ...(extras && typeof extras === "object" ? extras : {}),
          })
        );
      };
      if (typeof getHealthExtras === "function") {
        Promise.resolve(getHealthExtras())
          .then(writeHealth)
          .catch(() => writeHealth(null));
      } else {
        writeHealth(null);
      }
      return;
    }
    if (typeof onHttpRequest === "function") {
      onHttpRequest(req, res, { headers, tokenValid: () => tokenValid(req) });
      return;
    }
    res.writeHead(404, headers);
    res.end();
  });

  server.on("upgrade", (req, socket) => {
    if (!originAllowed(req) || !tokenValid(req)) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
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

    const numId = nextClientId++;
    const client = {
      id: numId,
      boardId: `board-${numId}`,
      socket,
      meta: { title: "", url: "", client: "browser", capabilities: { edit: true, analyzer: true, ai: false } },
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
    if (!selectedBoardId) selectedBoardId = client.boardId;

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
      if (selectedBoardId === client.boardId) {
        selectedBoardId = clients.size ? [...clients][clients.size - 1].boardId : null;
      }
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

  function call(method, params = {}, timeoutMs = 8000, boardId = null) {
    const client = activeClient(boardId);
    if (!client) {
      return Promise.reject(
        new Error(
          boardId
            ? `Connected board '${boardId}' not found on MCP bridge.`
            : "No live EMD board connected to MCP bridge. Open a board with the MCP Bridge module enabled or pass filePath for offline inspection."
        )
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

  async function listenOn(tryPort) {
    await new Promise((resolve, reject) => {
      const onErr = (err) => {
        server.removeListener("listening", onOk);
        reject(err);
      };
      const onOk = () => {
        server.removeListener("error", onErr);
        resolve();
      };
      server.once("error", onErr);
      server.once("listening", onOk);
      server.listen(tryPort, host);
    });
  }

  async function start() {
    try {
      await listenOn(port);
    } catch (err) {
      if (allowPortFallback && port !== 0 && err && err.code === "EADDRINUSE") {
        await listenOn(0);
      } else {
        throw err;
      }
    }
    const addr = server.address();
    return {
      host,
      port: typeof addr === "object" && addr ? addr.port : port,
      fellBack: typeof addr === "object" && addr ? port !== 0 && addr.port !== port : false,
    };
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
    selectClient,
    activeCapabilities,
    clientCount: () => clients.size,
    listClients: () => {
      const cur = activeClient()?.boardId || null;
      return [...clients].map((c) => ({
        boardId: c.boardId,
        id: c.id,
        selected: c.boardId === cur,
        ...c.meta,
      }));
    },
    address: () => server.address(),
  };
}
