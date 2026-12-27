/**
 * Local Hermes discovery, Portable Agent Plugins v1 installer, and
 * OpenAI-compatible /v1/chat/completions relay for `emd-mcp`.
 *
 * Zero external dependencies — Node.js v20+ built-ins only.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

const PLUGIN_SCHEMA_V1 = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";
const MCP_SCHEMA_V1 = "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json";
const PLUGIN_NAME = "eventmodeling";
const SKILL_QUALIFIED = "eventmodeling:event-modeling";

export function resolveHermesHome(env = process.env) {
  if (env.HERMES_HOME && env.HERMES_HOME.trim()) {
    return path.resolve(env.HERMES_HOME.trim());
  }
  return path.join(os.homedir(), ".hermes");
}

function isSshWrapperScript(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > 65536) return false;
    const head = fs.readFileSync(filePath, "utf8").slice(0, 1024);
    if (!head.startsWith("#!")) return false;
    return /\bexec\s+ssh\b/.test(head) || /\bssh\s+.*hermes\b/.test(head);
  } catch (_) {
    return false;
  }
}

function findInPath(binName, env = process.env) {
  const pathVar = env.PATH || "";
  const sep = process.platform === "win32" ? ";" : ":";
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathVar.split(sep)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, binName + ext);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch (_) {}
    }
  }
  return null;
}

function findBundledHermesPython(hermesHome) {
  const toolsDir = path.join(hermesHome, "tools");
  const agentDir = path.join(hermesHome, "hermes-agent");
  if (!fs.existsSync(path.join(agentDir, "hermes_cli", "main.py"))) return null;
  // Prefer facts.json entry if present
  try {
    const factsPath = path.join(toolsDir, "facts.json");
    if (fs.existsSync(factsPath)) {
      const facts = JSON.parse(fs.readFileSync(factsPath, "utf8"));
      const entry = facts?.packages?.python?.entry;
      if (entry) {
        const py =
          process.platform === "win32"
            ? path.join(toolsDir, entry, "python.exe")
            : path.join(toolsDir, entry, "bin", "python3");
        if (fs.existsSync(py)) return { python: py, agentDir };
      }
    }
  } catch (_) {}
  try {
    const entries = fs
      .readdirSync(toolsDir)
      .filter((d) => d.startsWith("python-"))
      .sort()
      .reverse();
    for (const entry of entries) {
      const py =
        process.platform === "win32"
          ? path.join(toolsDir, entry, "python.exe")
          : path.join(toolsDir, entry, "bin", "python3");
      if (fs.existsSync(py)) return { python: py, agentDir };
    }
  } catch (_) {}
  return null;
}

/**
 * Resolve the local Hermes CLI launcher on this machine (avoiding SSH wrappers
 * when a local ~/.hermes/hermes-agent runtime is present).
 */
export function resolveLocalHermes(env = process.env) {
  const hermesHome = resolveHermesHome(env);

  if (env.EMD_HERMES_BIN && env.EMD_HERMES_BIN.trim()) {
    return {
      command: env.EMD_HERMES_BIN.trim(),
      baseArgs: [],
      env: { ...env, HERMES_HOME: hermesHome },
      hermesHome,
      kind: "override",
    };
  }

  // 1. Hermes Desktop / managed Python runtime (avoids Python 3.11/3.14 mismatch)
  const bundled = findBundledHermesPython(hermesHome);
  if (bundled) {
    const existingPyPath = env.PYTHONPATH ? `${bundled.agentDir}${path.delimiter}${env.PYTHONPATH}` : bundled.agentDir;
    return {
      command: bundled.python,
      baseArgs: ["-m", "hermes_cli.main"],
      env: { ...env, HERMES_HOME: hermesHome, PYTHONPATH: existingPyPath },
      hermesHome,
      kind: "bundled-python",
    };
  }

  // 2. Local venv hermes binary inside ~/.hermes/hermes-agent/venv
  const venvBin =
    process.platform === "win32"
      ? path.join(hermesHome, "hermes-agent", "venv", "Scripts", "hermes.exe")
      : path.join(hermesHome, "hermes-agent", "venv", "bin", "hermes");
  if (fs.existsSync(venvBin)) {
    return {
      command: venvBin,
      baseArgs: [],
      env: { ...env, HERMES_HOME: hermesHome },
      hermesHome,
      kind: "venv",
    };
  }

  // 3. `hermes` on PATH (skip if it's an SSH wrapper pointing to a remote host)
  const onPath = findInPath("hermes", env);
  if (onPath && !isSshWrapperScript(onPath)) {
    return {
      command: onPath,
      baseArgs: [],
      env: { ...env, HERMES_HOME: hermesHome },
      hermesHome,
      kind: "path",
    };
  }

  return null;
}

export function readHermesEnv(hermesHome = resolveHermesHome()) {
  const out = {};
  const envPath = path.join(hermesHome, ".env");
  try {
    const raw = fs.readFileSync(envPath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
        (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
      ) {
        val = val.slice(1, -1);
      }
      out[key] = val;
    }
  } catch (_) {}
  return out;
}

function httpRequestJson({ method = "GET", host = "127.0.0.1", port, urlPath, headers = {}, body = null, timeoutMs = 1500 }) {
  return new Promise((resolve, reject) => {
    const reqHeaders = { ...headers };
    let payload = null;
    if (body != null) {
      payload = typeof body === "string" ? body : JSON.stringify(body);
      reqHeaders["content-type"] = reqHeaders["content-type"] || "application/json";
      reqHeaders["content-length"] = Buffer.byteLength(payload);
    }
    const req = http.request(
      { hostname: host, port, path: urlPath, method, headers: reqHeaders, timeout: timeoutMs },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch (_) {}
          resolve({ status: res.statusCode || 0, text, json });
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error(`Timed out after ${timeoutMs}ms`)));
    req.on("error", reject);
    if (payload != null) req.write(payload);
    req.end();
  });
}

export async function probeHermesGateway(hermesHome = resolveHermesHome()) {
  const envMap = readHermesEnv(hermesHome);
  const port = Number(envMap.API_SERVER_PORT || 8642) || 8642;
  const host = envMap.API_SERVER_HOST || "127.0.0.1";
  const probeHost = host === "0.0.0.0" ? "127.0.0.1" : host;
  const apiKey = envMap.API_SERVER_KEY || "";
  const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
  try {
    const res = await httpRequestJson({
      method: "GET",
      host: probeHost,
      port,
      urlPath: "/health",
      headers,
      timeoutMs: 400,
    });
    if (res.status >= 200 && res.status < 500) {
      return { reachable: true, host: probeHost, port, apiKey };
    }
  } catch (_) {}
  return { reachable: false, host: probeHost, port, apiKey };
}

function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyTree(s, d);
    } else if (entry.isFile()) {
      fs.copyFileSync(s, d);
    }
  }
}

/**
 * Install/update the portable Agent Plugins v1 package into ~/.hermes/plugins/eventmodeling
 * configured to talk to the local Streamable HTTP MCP endpoint, then enable + validate it.
 */
export function installHermesPlugin({
  pkgRoot,
  hermesHome = resolveHermesHome(),
  mcpUrl = "http://127.0.0.1:4789/mcp",
  token = "",
  localHermes = resolveLocalHermes(),
  runEnable = true,
} = {}) {
  const pluginDir = path.join(hermesHome, "plugins", PLUGIN_NAME);
  const skillDstDir = path.join(pluginDir, "skills", "event-modeling");
  fs.mkdirSync(skillDstDir, { recursive: true });

  // 1. plugin.json (strict Agent Plugins v1.0.0 schema for Hermes)
  const srcManifestPath = path.join(pkgRoot, "plugin.json");
  let manifest;
  if (fs.existsSync(srcManifestPath)) {
    manifest = JSON.parse(fs.readFileSync(srcManifestPath, "utf8"));
  } else {
    manifest = {
      $schema: PLUGIN_SCHEMA_V1,
      name: PLUGIN_NAME,
      version: "1.2.0",
      description: "Control live Event Modeling diagrams on eventmodeling.ai via MCP.",
      homepage: "https://eventmodeling.ai",
      license: "MIT",
    };
  }
  manifest.$schema = PLUGIN_SCHEMA_V1;
  manifest.name = PLUGIN_NAME;
  fs.writeFileSync(path.join(pluginDir, "plugin.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");

  // 2. mcp.json (strict top-level {"$schema", "mcpServers"} with streamable-http pointing at this bridge)
  const serverEntry = {
    type: "streamable-http",
    url: mcpUrl,
  };
  if (token) {
    serverEntry.headers = { Authorization: `Bearer ${token}` };
  }
  const mcpManifest = {
    $schema: MCP_SCHEMA_V1,
    mcpServers: {
      emd: serverEntry,
    },
  };
  fs.writeFileSync(path.join(pluginDir, "mcp.json"), JSON.stringify(mcpManifest, null, 2) + "\n", "utf8");

  // 3. skills/event-modeling/SKILL.md
  const srcSkill = path.join(pkgRoot, "skills", "event-modeling", "SKILL.md");
  if (fs.existsSync(srcSkill)) {
    fs.copyFileSync(srcSkill, path.join(skillDstDir, "SKILL.md"));
  }

  // Warn if config.yaml already defines mcp_servers.emd (which overrides plugin MCP)
  let configOverrideWarning = null;
  try {
    const cfgPath = path.join(hermesHome, "config.yaml");
    if (fs.existsSync(cfgPath)) {
      const cfgRaw = fs.readFileSync(cfgPath, "utf8");
      if (/^mcp_servers:\s*$/m.test(cfgRaw) && /^\s+emd:\s*$/m.test(cfgRaw)) {
        configOverrideWarning =
          `Note: ${cfgPath} already defines mcp_servers.emd, which takes precedence over the plugin's mcp.json.`;
      }
    }
  } catch (_) {}

  let enabled = false;
  let validated = false;
  let enableOutput = "";
  let validateOutput = "";

  if (runEnable && localHermes) {
    const enableRes = spawnSync(
      localHermes.command,
      [...localHermes.baseArgs, "plugins", "enable", PLUGIN_NAME],
      { env: localHermes.env, encoding: "utf8", timeout: 20000 }
    );
    enableOutput = ((enableRes.stdout || "") + (enableRes.stderr || "")).trim();
    enabled = enableRes.status === 0;

    const valRes = spawnSync(
      localHermes.command,
      [...localHermes.baseArgs, "plugins", "validate", pluginDir],
      { env: localHermes.env, encoding: "utf8", timeout: 20000 }
    );
    validateOutput = ((valRes.stdout || "") + (valRes.stderr || "")).trim();
    validated = valRes.status === 0;
  }

  return {
    pluginDir,
    mcpUrl,
    enabled,
    validated,
    enableOutput,
    validateOutput,
    configOverrideWarning,
    hermesFound: Boolean(localHermes),
  };
}

/**
 * Export a self-contained portable Agent Plugins v1 package (stdio MCP + skill + vendored engine)
 * suitable for sharing on GitHub or submitting to the Hermes Plugin Catalog.
 */
export function exportPortablePlugin({ pkgRoot, destDir }) {
  const resolvedDest = path.resolve(destDir);
  fs.mkdirSync(resolvedDest, { recursive: true });

  const filesToCopy = [
    "plugin.json",
    "mcp.json",
    "server.mjs",
    "ws-bridge.mjs",
    "hermes-bridge.mjs",
    "board-parser.mjs",
    "local-board.mjs",
    "package.json",
    "readme.md",
  ];
  for (const rel of filesToCopy) {
    const src = path.join(pkgRoot, rel);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(resolvedDest, rel));
    }
  }
  const skillsSrc = path.join(pkgRoot, "skills");
  if (fs.existsSync(skillsSrc)) {
    copyTree(skillsSrc, path.join(resolvedDest, "skills"));
  }
  const vendorSrc = path.join(pkgRoot, "vendor");
  if (fs.existsSync(vendorSrc)) {
    copyTree(vendorSrc, path.join(resolvedDest, "vendor"));
  }
  return { destDir: resolvedDest };
}

export function extractLatestUserPrompt(messages) {
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m || m.role !== "user") continue;
    if (typeof m.content === "string") return m.content.trim();
    if (Array.isArray(m.content)) {
      const text = m.content
        .filter((p) => p && p.type === "text" && typeof p.text === "string")
        .map((p) => p.text)
        .join("\n")
        .trim();
      if (text) return text;
    }
  }
  return "";
}

export function deriveSessionName(messages, explicitSessionId = "") {
  const clean = String(explicitSessionId || "")
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .slice(0, 48);
  if (clean) return `emd-${clean}`;
  let firstUser = "";
  if (Array.isArray(messages)) {
    for (const m of messages) {
      if (m && m.role === "user") {
        firstUser = typeof m.content === "string" ? m.content : JSON.stringify(m.content || "");
        break;
      }
    }
  }
  const hash = crypto
    .createHash("sha256")
    .update(firstUser || String(Date.now()))
    .digest("hex")
    .slice(0, 12);
  return `emd-${hash}`;
}

export function parseHermesStreamJsonOutput(rawStdout) {
  const lines = String(rawStdout || "").split(/\r?\n/);
  const textParts = [];
  const toolCalls = [];
  let finalText = "";
  let sessionId = null;
  let parsedAnyJson = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch (_) {
      continue;
    }
    if (!obj || typeof obj !== "object") continue;
    parsedAnyJson = true;

    if (typeof obj.session_id === "string" && obj.session_id) {
      sessionId = obj.session_id;
    }
    const evType = String(obj.type || obj.event || "").toLowerCase();
    if (evType === "tool_call" || evType === "tool_use" || evType === "tool_start") {
      const name = obj.name || obj.tool || obj.tool_name;
      if (name) toolCalls.push(String(name));
    } else if (
      evType === "final" ||
      evType === "result" ||
      evType === "response" ||
      evType === "assistant" ||
      evType === "done" ||
      evType === "complete"
    ) {
      const t =
        typeof obj.content === "string"
          ? obj.content
          : typeof obj.text === "string"
            ? obj.text
            : typeof obj.response === "string"
              ? obj.response
              : typeof obj.message === "string"
                ? obj.message
                : typeof obj.message?.content === "string"
                  ? obj.message.content
                  : "";
      if (t) finalText = t;
    } else if (evType === "delta" || evType === "text" || evType === "token" || evType === "content") {
      const t =
        typeof obj.delta === "string"
          ? obj.delta
          : typeof obj.text === "string"
            ? obj.text
            : typeof obj.content === "string"
              ? obj.content
              : "";
      if (t) textParts.push(t);
    }
  }

  const content = (finalText || textParts.join("") || (parsedAnyJson ? "" : String(rawStdout || "").trim())).trim();
  return { content, sessionId, toolCalls };
}

function runLocalHermesCli({ localHermes, prompt, sessionName, model, timeoutMs = 180000 }) {
  return new Promise((resolve, reject) => {
    const args = [
      ...localHermes.baseArgs,
      "chat",
      "--query-file",
      "-",
      "--oneshot",
      "-Q",
      "--format",
      "stream-json",
      "--continue",
      sessionName,
      "--create-if-missing",
      "-s",
      SKILL_QUALIFIED,
    ];
    if (model && model !== "hermes-agent" && model !== "auto") {
      args.push("-m", model);
    }
    const child = spawn(localHermes.command, args, {
      env: { ...localHermes.env, NO_COLOR: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let finished = false;
    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      try {
        child.kill("SIGTERM");
      } catch (_) {}
      reject(new Error(`Local Hermes timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);

    child.stdout.on("data", (c) => stdoutChunks.push(c));
    child.stderr.on("data", (c) => stderrChunks.push(c));
    child.on("error", (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
      const parsed = parseHermesStreamJsonOutput(stdout);
      if (code !== 0 && !parsed.content) {
        reject(new Error(stderr || stdout.trim() || `Local Hermes exited with code ${code}`));
        return;
      }
      resolve({
        content: parsed.content || "(Hermes completed the board update.)",
        sessionId: parsed.sessionId || sessionName,
        toolCalls: parsed.toolCalls,
      });
    });

    child.stdin.end(prompt);
  });
}

export function createHermesRelay({
  hermesHome = resolveHermesHome(),
  env = process.env,
  getBoardContext = () => ({ connectedBoards: [] }),
  cliRunner = null,
} = {}) {
  const localHermes = resolveLocalHermes(env);

  async function status() {
    const gateway = await probeHermesGateway(hermesHome);
    const pluginDir = path.join(hermesHome, "plugins", PLUGIN_NAME);
    const pluginInstalled = fs.existsSync(path.join(pluginDir, "plugin.json"));
    const mode = gateway.reachable ? "gateway" : localHermes ? "cli" : "unavailable";
    return {
      available: mode !== "unavailable",
      mode,
      pluginInstalled,
      gatewayPort: gateway.reachable ? gateway.port : null,
      cliKind: localHermes ? localHermes.kind : null,
    };
  }

  async function handleChatCompletion(body, headers = {}) {
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    const userPrompt = extractLatestUserPrompt(messages);
    if (!userPrompt) {
      throw new Error("Missing user message in chat request.");
    }
    const reqModel = typeof body?.model === "string" && body.model.trim() ? body.model.trim() : "hermes-agent";
    const explicitSession = headers["x-emd-session-id"] || headers["x-hermes-session-id"] || body?.session_id || "";
    const sessionName = deriveSessionName(messages, explicitSession);

    const ctx = getBoardContext() || {};
    const boards = Array.isArray(ctx.connectedBoards) ? ctx.connectedBoards : [];
    const boardNote =
      boards.length > 0
        ? `[Live eventmodeling.ai canvas connected via emd MCP (${boards.map((b) => b.title || b.boardId).join(", ")}). Use the emd MCP tools directly to inspect and modify the live board, then run analyze_board before replying concisely.]\n\n`
        : `[No live browser board is currently connected to the local emd MCP bridge.]\n\n`;

    // 1. Prefer running local Hermes Gateway API if it is already listening (fast, warm MCP pool)
    const gateway = await probeHermesGateway(hermesHome);
    if (gateway.reachable && !cliRunner) {
      const fwdHeaders = { "content-type": "application/json" };
      if (gateway.apiKey) {
        fwdHeaders.Authorization = `Bearer ${gateway.apiKey}`;
        fwdHeaders["X-Hermes-Session-Id"] = sessionName;
      }
      // Forward without client-side `tools` so Hermes uses its own `emd` MCP tools.
      const fwdMessages = messages
        .filter((m) => m && m.role !== "system")
        .map((m, idx, arr) =>
          idx === arr.length - 1 && m.role === "user" && typeof m.content === "string"
            ? { ...m, content: boardNote + m.content }
            : m
        );
      const res = await httpRequestJson({
        method: "POST",
        host: gateway.host,
        port: gateway.port,
        urlPath: "/v1/chat/completions",
        headers: fwdHeaders,
        body: { model: reqModel, messages: fwdMessages.length ? fwdMessages : [{ role: "user", content: boardNote + userPrompt }] },
        timeoutMs: 180000,
      });
      if (res.status >= 200 && res.status < 300 && res.json) {
        return {
          ...res.json,
          emd_bridge: { mode: "gateway", session: sessionName },
        };
      }
      // If gateway returned an error (e.g. auth mismatch), fall through to local CLI if available
      if (!localHermes) {
        throw new Error(`Hermes Gateway HTTP ${res.status}: ${res.text.slice(0, 300)}`);
      }
    }

    // 2. Zero-config default: invoke local Hermes CLI directly
    if (!localHermes && !cliRunner) {
      throw new Error(
        "Local Hermes was not found on this machine. Install Hermes Agent first, then run `curl -fsSL https://eventmodeling.ai/hermes.sh | bash`."
      );
    }

    const runner = cliRunner || runLocalHermesCli;
    const result = await runner({
      localHermes,
      prompt: boardNote + userPrompt,
      sessionName,
      model: reqModel,
    });

    return {
      id: `chatcmpl-emd-${crypto.randomBytes(8).toString("hex")}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: reqModel,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: result.content,
          },
          finish_reason: "stop",
        },
      ],
      emd_bridge: {
        mode: "cli",
        session: result.sessionId || sessionName,
        tool_calls: result.toolCalls || [],
      },
    };
  }

  return {
    localHermes,
    status,
    handleChatCompletion,
  };
}
