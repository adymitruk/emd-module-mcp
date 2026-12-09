#!/usr/bin/env node
/**
 * EMD MCP Server (JSON-RPC 2.0 over stdio + local WS bridge for live boards).
 * Strictly writes ONLY JSON-RPC messages to stdout; all diagnostics go to stderr.
 */
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  getAst,
  getBoardHtml,
  listWorkflows,
  listSlices,
  listUsers,
  listServices,
  listCards,
  listJoins,
  getPropertyFlow,
} from "./board-parser.mjs";
import { createWsBridge } from "./ws-bridge.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const require = createRequire(import.meta.url);
const { compileHtml, emdToEvents } = require(path.join(repoRoot, "diagram", "compile.js"));
const builder = require(path.join(repoRoot, "diagram", "builder.js"));
const analyzerCorePath = path.join(repoRoot, "modules", "analyzer", "core.js");
const analyzerCore = fs.existsSync(analyzerCorePath) ? require(analyzerCorePath) : null;
const hasEditOnDisk = fs.existsSync(path.join(repoRoot, "modules", "edit", "module.json"));

const PROTOCOL_VERSION = "2024-11-05";

const TOOLS = [
  // Reports
  {
    name: "get_ast",
    description: "Return full EMD.md AST for a board (live connected board or offline filePath).",
    inputSchema: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "Optional path to .emd or .emd.html file for offline inspection." },
      },
    },
  },
  {
    name: "get_board_html",
    description: "Return clean <main class=\"emd\"> board markup.",
    inputSchema: {
      type: "object",
      properties: {
        filePath: { type: "string" },
      },
    },
  },
  {
    name: "list_workflows",
    description: "List WFL goals and slice ranges.",
    inputSchema: {
      type: "object",
      properties: {
        filePath: { type: "string" },
      },
    },
  },
  {
    name: "list_slices",
    description: "List slices with type (COM / RMO / NAV), ERR flag, and workflow number.",
    inputSchema: {
      type: "object",
      properties: {
        filePath: { type: "string" },
      },
    },
  },
  {
    name: "list_users",
    description: "List UBA user swim lanes.",
    inputSchema: {
      type: "object",
      properties: {
        filePath: { type: "string" },
      },
    },
  },
  {
    name: "list_services",
    description: "List LBA service swim lanes.",
    inputSchema: {
      type: "object",
      properties: {
        filePath: { type: "string" },
      },
    },
  },
  {
    name: "list_cards",
    description: "List SCR / PRO / COM / RMO / EVT / ERR cards with optional filters.",
    inputSchema: {
      type: "object",
      properties: {
        filePath: { type: "string" },
        kind: { type: "string", description: "SCR, PRO, COM, RMO, EVT, or ERR" },
        slc: { type: "number", description: "1-based slice index" },
        lane: { type: "string", description: "Lane key" },
        title: { type: "string", description: "Case-insensitive title substring" },
      },
    },
  },
  {
    name: "list_joins",
    description: "List data-joins pairs with card titles, slice indices, and connector band.",
    inputSchema: {
      type: "object",
      properties: {
        filePath: { type: "string" },
      },
    },
  },
  {
    name: "get_property_flow",
    description: "Return the property value travel graph (same-name and MAP paths).",
    inputSchema: {
      type: "object",
      properties: {
        filePath: { type: "string" },
        prop: { type: "string", description: "Optional property name filter" },
        cardId: { type: "string", description: "Optional card id filter" },
      },
    },
  },
  {
    name: "get_view_prefs",
    description: "Return current Settings preferences from the connected live board.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_hover_lock",
    description: "Return the active hover lock state from the connected live board, or null.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "analyze_board",
    requiresCapability: "analyzer",
    description: "Run Information Correctness analysis to find values or connectors with no source in the EMD.",
    inputSchema: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "Optional path to .emd, .emd.html, or EMD.md file for offline analysis." },
      },
    },
  },
  // Actions
  {
    name: "export_ast",
    description: "Return (and optionally trigger browser download of) EMD.md AST.",
    inputSchema: {
      type: "object",
      properties: {
        filePath: { type: "string" },
        download: { type: "boolean", description: "When connected to live board, trigger browser file download (default false)." },
      },
    },
  },
  {
    name: "set_view_prefs",
    description: "Update Settings preferences on the connected live board.",
    inputSchema: {
      type: "object",
      properties: {
        theme: { type: "string", enum: ["system", "light", "dark"] },
        scale: { type: "number" },
        fade: { type: "number" },
        tile: { type: "number" },
        usrSpace: { type: "number" },
        mergedConnectors: { type: "boolean" },
        hoverDelay: { type: "number" },
        hoverConnectors: { type: "boolean" },
        hoverValues: { type: "boolean" },
        hoverCards: { type: "boolean" },
        hoverClippedEnds: { type: "boolean" },
      },
    },
  },
  {
    name: "set_hover_lock",
    description: "Lock or clear a hovered card, property value, or MAP on the connected live board.",
    inputSchema: {
      type: "object",
      properties: {
        clear: { type: "boolean" },
        cardId: { type: "string" },
        prop: { type: "string" },
        value: { type: "string" },
        mapText: { type: "string" },
        slc: { type: "number" },
      },
    },
  },
  {
    name: "focus_locked_instance",
    description: "Step ‹ › or jump to an index among locked instances on the connected live board.",
    inputSchema: {
      type: "object",
      properties: {
        dir: { type: "number", description: "1 for next, -1 for previous" },
        index: { type: "number", description: "0-based instance index" },
      },
    },
  },
  {
    name: "open_rmo_replayer",
    description: "Open or close an MBA RMO history tape on the connected live board.",
    inputSchema: {
      type: "object",
      properties: {
        cardId: { type: "string" },
        close: { type: "boolean" },
      },
    },
  },
  {
    name: "seek_rmo_replayer",
    description: "Seek the open RMO history tape to a 0-based step index.",
    inputSchema: {
      type: "object",
      properties: {
        step: { type: "number" },
      },
      required: ["step"],
    },
  },
  {
    name: "scroll_connector_end",
    description: "Bring a clipped card or connector endpoint into the viewport.",
    inputSchema: {
      type: "object",
      properties: {
        cardId: { type: "string" },
        fromId: { type: "string" },
        toId: { type: "string" },
      },
    },
  },
  // Compiler
  {
    name: "compile_emd",
    description: "Compile an EMD.md markdown string or file into a standalone .emd.html board.",
    inputSchema: {
      type: "object",
      properties: {
        emdMarkdown: { type: "string" },
        emdPath: { type: "string" },
        outputPath: { type: "string" },
        diagramBase: { type: "string" },
      },
    },
  },
  // Live edit actions (require modules/edit)
  {
    name: "edit_set_board_title",
    requiresCapability: "edit",
    description: "Set the board title on the connected live board.",
    inputSchema: {
      type: "object",
      properties: { title: { type: "string" } },
      required: ["title"],
    },
  },
  {
    name: "edit_add_workflow",
    requiresCapability: "edit",
    description: "Start a new workflow on the connected live board (requires modules/edit).",
    inputSchema: {
      type: "object",
      properties: {
        goal: { type: "string" },
      },
    },
  },
  {
    name: "edit_rename_workflow",
    requiresCapability: "edit",
    description: "Rename an existing workflow goal on the connected live board (0-based wflIndex).",
    inputSchema: {
      type: "object",
      properties: {
        wflIndex: { type: "number" },
        goal: { type: "string" },
      },
      required: ["wflIndex", "goal"],
    },
  },
  {
    name: "edit_add_user",
    requiresCapability: "edit",
    description: "Add a UBA actor/user swim lane to the connected live board.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    },
  },
  {
    name: "edit_add_service",
    requiresCapability: "edit",
    description: "Add an LBA service swim lane to the connected live board.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    },
  },
  {
    name: "edit_rename_lane",
    requiresCapability: "edit",
    description: "Rename a USR or SVC swim lane on the connected live board.",
    inputSchema: {
      type: "object",
      properties: {
        band: { type: "string", enum: ["usr", "svc"] },
        lane: { type: "string" },
        name: { type: "string" },
      },
      required: ["band", "lane", "name"],
    },
  },
  {
    name: "edit_add_slice",
    requiresCapability: "edit",
    description: "Insert and optionally populate a slice (COM/RMO/NAV/ERR/PRO) on the connected live board. COM auto-creates COM+EVT; PRO creates a locked 2-slice split-gear unit (RMO TODO -> PRO -> COM -> EVT).",
    inputSchema: {
      type: "object",
      properties: {
        at: { type: "number" },
        wflIndex: { type: "number" },
        type: { type: "string", description: "com, rmo, nav, err, or pro" },
      },
    },
  },
  {
    name: "edit_remove_slice",
    requiresCapability: "edit",
    description: "Remove a slice (1-based slc) from the connected live board.",
    inputSchema: {
      type: "object",
      properties: { slc: { type: "number" } },
      required: ["slc"],
    },
  },
  {
    name: "edit_add_card",
    requiresCapability: "edit",
    description: "Add a SCR, PRO, COM, RMO, EVT, or ERR card to a slice on the connected live board.",
    inputSchema: {
      type: "object",
      properties: {
        slc: { type: "number" },
        band: { type: "string", enum: ["uba", "mba", "lba"] },
        lane: { type: "string", description: "USR lane key for UBA or SVC lane key for LBA" },
        kind: { type: "string", enum: ["scr", "pro", "com", "rmo", "evt", "err"] },
        title: { type: "string" },
        id: { type: "string" },
        props: {
          type: "array",
          items: {
            type: "object",
            properties: { name: { type: "string" }, value: { type: "string" } },
            required: ["name"],
          },
        },
        collections: { type: "array", items: { type: "object" } },
        wire: { type: "object" },
      },
      required: ["slc", "kind", "title"],
    },
  },
  {
    name: "edit_update_card",
    requiresCapability: "edit",
    description: "Edit an existing card (EVT, COM, RMO, SCR, PRO, ERR): rename title, move lane, update props/collections, or update screen wireframe.",
    inputSchema: {
      type: "object",
      properties: {
        cardId: { type: "string" },
        title: { type: "string" },
        lane: { type: "string" },
        props: {
          type: "array",
          items: {
            type: "object",
            properties: { name: { type: "string" }, value: { type: "string" } },
            required: ["name"],
          },
        },
        collections: { type: "array", items: { type: "object" } },
        wire: { type: "object" },
      },
      required: ["cardId"],
    },
  },
  {
    name: "edit_remove_card",
    requiresCapability: "edit",
    description: "Remove an existing card by id from the connected live board.",
    inputSchema: {
      type: "object",
      properties: { cardId: { type: "string" } },
      required: ["cardId"],
    },
  },
  {
    name: "edit_add_join",
    requiresCapability: "edit",
    description: "Add a directional join connector from one card to a later card on the connected live board.",
    inputSchema: {
      type: "object",
      properties: {
        fromId: { type: "string" },
        toId: { type: "string" },
      },
      required: ["fromId", "toId"],
    },
  },
  {
    name: "edit_set_joins",
    requiresCapability: "edit",
    description: "Set EVT→RMO or RMO/ERR→SCR joins on a target card on the connected live board (enforces single-SVC EVTs per RMO; use a PRO unit to cross services).",
    inputSchema: {
      type: "object",
      properties: {
        targetId: { type: "string" },
        sourceIds: { type: "array", items: { type: "string" } },
      },
      required: ["targetId", "sourceIds"],
    },
  },
  {
    name: "edit_add_map",
    requiresCapability: "edit",
    description: "Add or update a MAP property-translation note on a slice (e.g. 'Signup Url: signupToken → signupUrl').",
    inputSchema: {
      type: "object",
      properties: {
        slc: { type: "number" },
        text: { type: "string" },
      },
      required: ["slc", "text"],
    },
  },
];

function readBoardFile(filePath) {
  const abs = path.resolve(filePath);
  return fs.readFileSync(abs, "utf8");
}

function sendJson(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function textResult(data) {
  const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
  return { content: [{ type: "text", text }] };
}

function visibleTools(bridge) {
  const caps = bridge && typeof bridge.activeCapabilities === "function" ? bridge.activeCapabilities() : null;
  return TOOLS.filter((t) => {
    if (!t.requiresCapability) return true;
    if (!caps) {
      if (t.requiresCapability === "analyzer") return !!analyzerCore;
      if (t.requiresCapability === "edit") return hasEditOnDisk;
      return false;
    }
    return caps[t.requiresCapability] === true;
  }).map(({ requiresCapability: _req, ...pub }) => pub);
}

async function handleToolCall(name, args, bridge) {
  const p = args && typeof args === "object" ? args : {};
  const hasFile = typeof p.filePath === "string" && p.filePath.trim().length > 0;
  const caps = bridge && typeof bridge.activeCapabilities === "function" ? bridge.activeCapabilities() : null;
  const toolDef = TOOLS.find((t) => t.name === name);
  if (!hasFile && caps && toolDef && toolDef.requiresCapability && caps[toolDef.requiresCapability] !== true) {
    throw new Error(
      `Tool '${name}' requires the '${toolDef.requiresCapability}' module to be enabled on the connected board.`
    );
  }

  if (name === "compile_emd") {
    let md = typeof p.emdMarkdown === "string" ? p.emdMarkdown : "";
    if (!md && p.emdPath) {
      md = fs.readFileSync(path.resolve(p.emdPath), "utf8");
    }
    if (!md) throw new Error("Provide emdMarkdown or emdPath.");
    const html = compileHtml(md, { diagramBase: p.diagramBase || "../../diagram/" });
    if (p.outputPath) {
      const absOut = path.resolve(p.outputPath);
      fs.mkdirSync(path.dirname(absOut), { recursive: true });
      fs.writeFileSync(absOut, html, "utf8");
      return textResult({ ok: true, outputPath: absOut, bytes: Buffer.byteLength(html, "utf8") });
    }
    return textResult(html);
  }

  // Offline file path inspection
  if (hasFile) {
    const html = readBoardFile(p.filePath);
    if (name === "get_ast" || name === "export_ast") return textResult(getAst(html));
    if (name === "get_board_html") return textResult(getBoardHtml(html));
    if (name === "list_workflows") return textResult(listWorkflows(html));
    if (name === "list_slices") return textResult(listSlices(html));
    if (name === "list_users") return textResult(listUsers(html));
    if (name === "list_services") return textResult(listServices(html));
    if (name === "list_cards") return textResult(listCards(html, p));
    if (name === "list_joins") return textResult(listJoins(html));
    if (name === "get_property_flow") return textResult(getPropertyFlow(html, p));
    if (name === "analyze_board") {
      if (!analyzerCore) throw new Error("Analyzer core module is not available.");
      let events = null;
      if (String(p.filePath).toLowerCase().endsWith(".md")) {
        events = emdToEvents(html);
      } else {
        const m = html.match(/<script[^>]*id=["']emd-events["'][^>]*>([\s\S]*?)<\/script>/i);
        if (m) {
          try {
            const parsed = JSON.parse(m[1].trim());
            if (Array.isArray(parsed) && parsed.length) events = parsed;
          } catch (_) {}
        }
        if (!events) {
          events = emdToEvents(getAst(html));
        }
      }
      const state = builder.projectEvents(events);
      const report = analyzerCore.analyzeState(analyzerCore.stateToAnalyzerInput(state));
      return textResult(report);
    }
    throw new Error(`Tool ${name} requires a live connected board (filePath not supported).`);
  }

  // Live WS bridge
  const result = await bridge.call(name, p);
  return textResult(result);
}

async function main() {
  const noBridge = process.env.EMD_MCP_NO_BRIDGE === "1";
  const port = Number.isFinite(Number(process.env.EMD_MCP_PORT))
    ? Number(process.env.EMD_MCP_PORT)
    : 4789;

  let initialized = false;
  const onCapabilitiesChange = () => {
    if (initialized) {
      sendJson({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
    }
  };

  const bridge = noBridge
    ? {
        call: () => Promise.reject(new Error("Bridge disabled (EMD_MCP_NO_BRIDGE=1)")),
        activeCapabilities: () => null,
        close: async () => {},
      }
    : createWsBridge({ port, onCapabilitiesChange });

  if (!noBridge) {
    try {
      const info = await bridge.start();
      console.error(`[emd-mcp] WS bridge listening on ws://${info.host}:${info.port}`);
    } catch (err) {
      console.error(`[emd-mcp] WS bridge failed to bind port ${port}: ${err.message}`);
    }
  }

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch (_) {
      return;
    }
    const { id, method, params } = msg;
    if (method === "notifications/initialized") {
      initialized = true;
      return;
    }
    if (id === undefined) return;

    try {
      if (method === "initialize") {
        const clientProto = params && params.protocolVersion ? String(params.protocolVersion) : PROTOCOL_VERSION;
        initialized = true;
        sendJson({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: clientProto || PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: true } },
            serverInfo: { name: "emd-mcp", version: "1.0.0" },
          },
        });
        return;
      }
      if (method === "ping") {
        sendJson({ jsonrpc: "2.0", id, result: {} });
        return;
      }
      if (method === "tools/list") {
        sendJson({ jsonrpc: "2.0", id, result: { tools: visibleTools(bridge) } });
        return;
      }
      if (method === "tools/call") {
        const toolName = params && params.name;
        const toolArgs = params && params.arguments;
        try {
          const res = await handleToolCall(toolName, toolArgs, bridge);
          sendJson({ jsonrpc: "2.0", id, result: res });
        } catch (err) {
          sendJson({
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [{ type: "text", text: err && err.message ? err.message : String(err) }],
            },
          });
        }
        return;
      }
      sendJson({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    } catch (err) {
      sendJson({
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message: err && err.message ? err.message : String(err) },
      });
    }
  });

  rl.on("close", async () => {
    await bridge.close();
    process.exit(0);
  });
}

main();
