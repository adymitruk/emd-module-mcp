#!/usr/bin/env node
/**
 * EMD MCP Server (JSON-RPC 2.0 over stdio + local WS bridge for live boards).
 * Strictly writes ONLY JSON-RPC messages to stdout; all diagnostics go to stderr.
 */
import fs from "node:fs";
import os from "node:os";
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
const exportModelPath = path.join(repoRoot, "modules", "export", "model.js");
const exportExportersPath = path.join(repoRoot, "modules", "export", "exporters.js");
const exportModel = fs.existsSync(exportModelPath) ? require(exportModelPath) : null;
const exportExporters = fs.existsSync(exportExportersPath) ? require(exportExportersPath) : null;
const hasEditOnDisk = fs.existsSync(path.join(repoRoot, "modules", "edit", "module.json"));
const hasExportOnDisk = !!(exportModel && exportExporters);

const PROTOCOL_VERSION = "2024-11-05";

const TOOLS = [
  // Multi-board & Event Sourcing discovery (always available)
  {
    name: "list_boards",
    description: "List all live HTML and Rust desktop boards connected to this EMD MCP process.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "select_board",
    description: "Select the default target boardId when multiple HTML/Rust boards are connected.",
    inputSchema: {
      type: "object",
      properties: { boardId: { type: "string", description: "boardId returned by list_boards." } },
      required: ["boardId"],
    },
  },
  {
    name: "list_events",
    description: "List append-only event log entries and current cursor for the active branch.",
    inputSchema: {
      type: "object",
      properties: {
        boardId: { type: "string" },
        offset: { type: "number" },
        limit: { type: "number" },
      },
    },
  },
  {
    name: "list_branches",
    description: "List event-sourced history heads (branches) and active headId.",
    inputSchema: {
      type: "object",
      properties: { boardId: { type: "string" } },
    },
  },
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
        boardId: { type: "string" },
      },
    },
  },
  {
    name: "export_diagram",
    requiresCapability: "export",
    description: "Export the Event Model Diagram to svg, mermaid, drawio, excalidraw, miro_tsv, miro_csv, or lucid_html.",
    inputSchema: {
      type: "object",
      properties: {
        format: {
          type: "string",
          enum: ["svg", "mermaid", "drawio", "excalidraw", "miro_tsv", "miro_csv", "lucid_html"],
        },
        filePath: { type: "string" },
        boardId: { type: "string" },
      },
      required: ["format"],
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
        expectedCursor: { type: "number" },
      },
      required: ["slc", "text"],
    },
  },
  // Event-sourcing history control & atomic Event Modeling macros (require modules/edit)
  {
    name: "seek_history",
    requiresCapability: "edit",
    description: "Scrub the active branch cursor to a specific 0-based event index.",
    inputSchema: {
      type: "object",
      properties: { cursor: { type: "number" } },
      required: ["cursor"],
    },
  },
  {
    name: "fork_branch",
    requiresCapability: "edit",
    description: "Fork a new event-sourced branch from the current cursor position.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" } },
    },
  },
  {
    name: "switch_branch",
    requiresCapability: "edit",
    description: "Switch to another history branch by headId (use list_branches to inspect).",
    inputSchema: {
      type: "object",
      properties: { headId: { type: "string" } },
      required: ["headId"],
    },
  },
  {
    name: "undo",
    requiresCapability: "edit",
    description: "Step backward one event in history (alias of seek_history(cursor - 1)).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "redo",
    requiresCapability: "edit",
    description: "Step forward one event in history (alias of seek_history(cursor + 1)).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "add_command_slice",
    requiresCapability: "edit",
    description: "Atomically append/insert one complete COM slice (SCR -> COM -> EVT) in a single event transaction.",
    inputSchema: {
      type: "object",
      properties: {
        wflIndex: { type: "number" },
        at: { type: "number" },
        userLane: { type: "string" },
        screenTitle: { type: "string" },
        commandTitle: { type: "string" },
        eventTitle: { type: "string" },
        serviceLane: { type: "string" },
        props: {
          type: "array",
          items: {
            type: "object",
            properties: { name: { type: "string" }, value: { type: "string" } },
            required: ["name"],
          },
        },
        expectedCursor: { type: "number" },
      },
      required: ["commandTitle"],
    },
  },
  {
    name: "add_read_model_slice",
    requiresCapability: "edit",
    description: "Atomically append/insert an RMO read-model slice (with optional upstream EVT joins and optional UBA SCR).",
    inputSchema: {
      type: "object",
      properties: {
        wflIndex: { type: "number" },
        at: { type: "number" },
        rmoTitle: { type: "string" },
        sourceEventIds: { type: "array", items: { type: "string" } },
        userLane: { type: "string" },
        screenTitle: { type: "string" },
        props: {
          type: "array",
          items: {
            type: "object",
            properties: { name: { type: "string" }, value: { type: "string" } },
            required: ["name"],
          },
        },
        expectedCursor: { type: "number" },
      },
      required: ["rmoTitle"],
    },
  },
  {
    name: "add_processor_unit",
    requiresCapability: "edit",
    description: "Atomically append/insert a locked 2-slice split-gear PRO unit (TODO RMO -> PRO -> COM -> cross-service EVT).",
    inputSchema: {
      type: "object",
      properties: {
        wflIndex: { type: "number" },
        at: { type: "number" },
        userLane: { type: "string" },
        processorTitle: { type: "string" },
        todoTitle: { type: "string" },
        sourceEventIds: { type: "array", items: { type: "string" } },
        commandTitle: { type: "string" },
        eventTitle: { type: "string" },
        targetServiceLane: { type: "string" },
        props: {
          type: "array",
          items: {
            type: "object",
            properties: { name: { type: "string" }, value: { type: "string" } },
            required: ["name"],
          },
        },
        expectedCursor: { type: "number" },
      },
      required: ["processorTitle", "commandTitle"],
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
      if (t.requiresCapability === "export") return hasExportOnDisk;
      return false;
    }
    return caps[t.requiresCapability] === true;
  }).map(({ requiresCapability: _req, ...pub }) => pub);
}

function eventsFromBoardFile(filePath, content) {
  if (String(filePath).toLowerCase().endsWith(".md")) {
    return emdToEvents(content);
  }
  const m = content.match(/<script[^>]*id=["']emd-events["'][^>]*>([\s\S]*?)<\/script>/i);
  if (m) {
    try {
      const parsed = JSON.parse(m[1].trim());
      if (Array.isArray(parsed) && parsed.length) return parsed;
    } catch (_) {}
  }
  return emdToEvents(getAst(content));
}

function exportStateInFormat(state, format) {
  if (!exportModel || !exportExporters) {
    throw new Error("Export module helpers are not available on disk.");
  }
  const model = exportModel.extractModel(state);
  switch (String(format || "").toLowerCase()) {
    case "svg":
      return { format: "svg", mime: "image/svg+xml", content: exportExporters.toSvg(model) };
    case "mermaid":
      return { format: "mermaid", mime: "text/plain", content: exportExporters.toMermaid(model) };
    case "drawio":
      return { format: "drawio", mime: "application/xml", content: exportExporters.toDrawioXml(model) };
    case "excalidraw":
      return {
        format: "excalidraw",
        mime: "application/json",
        content: exportExporters.toExcalidrawClipboardJson(model),
      };
    case "miro_tsv":
      return { format: "miro_tsv", mime: "text/tab-separated-values", content: exportExporters.toMiroTsv(model) };
    case "miro_csv":
      return { format: "miro_csv", mime: "text/csv", content: exportExporters.toMiroCsv(model) };
    case "lucid_html":
      return { format: "lucid_html", mime: "text/html", content: exportExporters.toLucidClipboardHtml(model) };
    default:
      throw new Error(`Unsupported export format: ${format}`);
  }
}

const RESOURCES = [
  {
    uri: "emd://rules/event-modeling",
    name: "Event Modeling Rules",
    description: "Canonical Event Modeling rules (COM->EVT, 2-slice PRO gear units, 3NF, RMO single-SVC, Information Correctness).",
    mimeType: "text/markdown",
  },
  {
    uri: "emd://board/current/ast",
    name: "Current Board AST",
    description: "EMD.md abstract syntax representation of the currently active live board.",
    mimeType: "text/markdown",
  },
  {
    uri: "emd://board/current/analysis",
    name: "Current Information Correctness Report",
    description: "Information Correctness diagnostics for the active live board.",
    mimeType: "application/json",
  },
  {
    uri: "emd://board/current/branches",
    name: "Current History Branches",
    description: "Event-sourced history heads and cursor positions for the active live board.",
    mimeType: "application/json",
  },
];

const PROMPTS = [
  {
    name: "audit-information-correctness",
    description: "Inspect the current Event Model for Information Correctness violations and fix them cleanly.",
    arguments: [{ name: "boardId", description: "Optional target boardId", required: false }],
  },
  {
    name: "add-command-slice",
    description: "Design and atomically insert a complete SCR -> COM -> EVT command slice preserving 3NF and data provenance.",
    arguments: [
      { name: "goal", description: "Workflow goal or command intent", required: true },
      { name: "actor", description: "User swim lane name", required: false },
    ],
  },
  {
    name: "design-cross-service-processor",
    description: "Connect two different SVC lanes properly via a locked 2-slice PRO split-gear unit.",
    arguments: [
      { name: "fromService", description: "Source SVC lane producing the trigger EVT", required: true },
      { name: "toService", description: "Target SVC lane receiving the downstream COM->EVT", required: true },
    ],
  },
];

async function readResource(uri, bridge) {
  if (uri === "emd://rules/event-modeling") {
    const instrPath = path.join(repoRoot, "event-modeling-instructions.md");
    const txt = fs.existsSync(instrPath)
      ? fs.readFileSync(instrPath, "utf8")
      : "# Event Modeling Rules\n- COM always produces EVT.\n- PRO is a locked 2-slice unit (TODO RMO -> PRO -> COM -> EVT) and the only way data crosses SVCs.\n- Every value must have an upstream source or SCR user input.";
    return { contents: [{ uri, mimeType: "text/markdown", text: txt }] };
  }
  if (uri === "emd://board/current/ast") {
    const ast = await bridge.call("get_ast", {});
    return { contents: [{ uri, mimeType: "text/markdown", text: typeof ast === "string" ? ast : JSON.stringify(ast) }] };
  }
  if (uri === "emd://board/current/analysis") {
    const rep = await bridge.call("analyze_board", {});
    return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(rep, null, 2) }] };
  }
  if (uri === "emd://board/current/branches") {
    const branches = await bridge.call("list_branches", {});
    return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(branches, null, 2) }] };
  }
  throw new Error(`Resource not found: ${uri}`);
}

function getPrompt(name, args = {}) {
  if (name === "audit-information-correctness") {
    return {
      description: "Audit Information Correctness on the live EMD.",
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Run analyze_board${args.boardId ? ` on boardId=${args.boardId}` : ""}, inspect upstream sources via get_property_flow, and explain or fix every 'No source for this data in the EMD' violation using edit_* tools or MAP notes without breaking single-SVC RMO rules.`,
          },
        },
      ],
    };
  }
  if (name === "add-command-slice") {
    return {
      description: "Add a complete command slice atomically.",
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Inspect list_workflows, list_users, and list_services first, then call add_command_slice for '${args.goal || "new action"}'${args.actor ? ` under actor '${args.actor}'` : ""} and verify with analyze_board.`,
          },
        },
      ],
    };
  }
  if (name === "design-cross-service-processor") {
    return {
      description: "Design a cross-service PRO automation unit.",
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Connect '${args.fromService || "Source"}' to '${args.toService || "Target"}' using add_processor_unit (TODO RMO in source SVC -> locked split-gear PRO -> COM -> EVT in target SVC), wiring upstream EVTs only from '${args.fromService || "Source"}'.`,
          },
        },
      ],
    };
  }
  throw new Error(`Prompt not found: ${name}`);
}

async function handleToolCall(name, args, bridge) {
  const p = args && typeof args === "object" ? args : {};
  const boardId = typeof p.boardId === "string" && p.boardId.trim() ? p.boardId.trim() : null;
  const hasFile = typeof p.filePath === "string" && p.filePath.trim().length > 0;
  const caps =
    bridge && typeof bridge.activeCapabilities === "function" ? bridge.activeCapabilities(boardId) : null;
  const toolDef = TOOLS.find((t) => t.name === name);
  if (!hasFile && caps && toolDef && toolDef.requiresCapability && caps[toolDef.requiresCapability] !== true) {
    throw new Error(
      `Tool '${name}' requires the '${toolDef.requiresCapability}' module to be enabled on the connected board.`
    );
  }

  if (name === "list_boards") {
    const list = bridge && typeof bridge.listClients === "function" ? bridge.listClients() : [];
    return textResult(list);
  }
  if (name === "select_board") {
    if (!bridge || typeof bridge.selectClient !== "function") {
      throw new Error("Bridge client selection is unavailable in offline mode.");
    }
    return textResult(bridge.selectClient(String(p.boardId || "").trim()));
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
    const content = readBoardFile(p.filePath);
    if (name === "get_ast" || name === "export_ast") return textResult(getAst(content));
    if (name === "get_board_html") return textResult(getBoardHtml(content));
    if (name === "list_workflows") return textResult(listWorkflows(content));
    if (name === "list_slices") return textResult(listSlices(content));
    if (name === "list_users") return textResult(listUsers(content));
    if (name === "list_services") return textResult(listServices(content));
    if (name === "list_cards") return textResult(listCards(content, p));
    if (name === "list_joins") return textResult(listJoins(content));
    if (name === "get_property_flow") return textResult(getPropertyFlow(content, p));
    if (name === "list_events") {
      const events = eventsFromBoardFile(p.filePath, content);
      const off = Math.max(0, Number(p.offset) || 0);
      const lim = Number.isFinite(Number(p.limit)) && Number(p.limit) > 0 ? Number(p.limit) : events.length;
      return textResult({ cursor: events.length, total: events.length, events: events.slice(off, off + lim) });
    }
    if (name === "analyze_board") {
      if (!analyzerCore) throw new Error("Analyzer core module is not available.");
      const events = eventsFromBoardFile(p.filePath, content);
      const state = builder.projectEvents(events);
      const report = analyzerCore.analyzeState(analyzerCore.stateToAnalyzerInput(state));
      return textResult(report);
    }
    if (name === "export_diagram") {
      const events = eventsFromBoardFile(p.filePath, content);
      const state = builder.projectEvents(events);
      return textResult(exportStateInFormat(state, p.format));
    }
    throw new Error(`Tool ${name} requires a live connected board (filePath not supported).`);
  }

  // Live WS bridge
  const result = await bridge.call(name, p, 8000, boardId);
  return textResult(result);
}

function parseCliFlags(argv) {
  const out = {
    port: null,
    httpMode: process.env.EMD_MCP_HTTP === "1",
    noBridge: process.env.EMD_MCP_NO_BRIDGE === "1",
    project: process.env.EMD_PROJECT || "",
    token: process.env.EMD_MCP_TOKEN || "",
    allowOrigins: (process.env.EMD_MCP_ALLOW_ORIGINS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--port" && argv[i + 1]) {
      out.port = Number(argv[++i]);
    } else if (arg === "--http") {
      out.httpMode = true;
    } else if (arg === "--no-bridge") {
      out.noBridge = true;
    } else if (arg === "--project" && argv[i + 1]) {
      out.project = String(argv[++i]);
    } else if (arg === "--token" && argv[i + 1]) {
      out.token = String(argv[++i]);
    } else if (arg === "--allow-origin" && argv[i + 1]) {
      argv[++i]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .forEach((o) => out.allowOrigins.push(o));
    }
  }
  return out;
}

function sessionsDirPath() {
  if (process.env.EMD_MCP_SESSIONS_DIR) return path.resolve(process.env.EMD_MCP_SESSIONS_DIR);
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(xdg, "emd", "sessions");
}

function pruneDeadSessions(dir) {
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith("emd-") || !name.endsWith(".json")) continue;
      const full = path.join(dir, name);
      try {
        const data = JSON.parse(fs.readFileSync(full, "utf8"));
        if (data && Number.isFinite(Number(data.pid))) {
          process.kill(Number(data.pid), 0);
        }
      } catch (err) {
        if (err && (err.code === "ESRCH" || err instanceof SyntaxError)) {
          try {
            fs.unlinkSync(full);
          } catch (_) {}
        }
      }
    }
  } catch (_) {}
}

async function main() {
  const cli = parseCliFlags(process.argv.slice(2));
  const envPortSet = Number.isFinite(Number(process.env.EMD_MCP_PORT)) && String(process.env.EMD_MCP_PORT || "").trim() !== "";
  const explicitPort = Number.isFinite(cli.port) ? cli.port : envPortSet ? Number(process.env.EMD_MCP_PORT) : null;
  const port = explicitPort != null ? explicitPort : 4789;
  const allowPortFallback = explicitPort == null;

  let initialized = false;
  const onCapabilitiesChange = () => {
    if (initialized && !cli.httpMode) {
      sendJson({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
    }
  };

  async function handleRpcMessage(msg) {
    const { id, method, params } = msg || {};
    if (method === "notifications/initialized") {
      initialized = true;
      return null;
    }
    if (id === undefined) return null;

    try {
      if (method === "initialize") {
        const clientProto = params && params.protocolVersion ? String(params.protocolVersion) : PROTOCOL_VERSION;
        initialized = true;
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: clientProto || PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: true }, resources: {}, prompts: {} },
            serverInfo: { name: "emd-mcp", version: "1.1.0" },
          },
        };
      }
      if (method === "ping") {
        return { jsonrpc: "2.0", id, result: {} };
      }
      if (method === "tools/list") {
        return { jsonrpc: "2.0", id, result: { tools: visibleTools(bridge) } };
      }
      if (method === "tools/call") {
        const toolName = params && params.name;
        const toolArgs = params && params.arguments;
        try {
          const res = await handleToolCall(toolName, toolArgs, bridge);
          return { jsonrpc: "2.0", id, result: res };
        } catch (err) {
          return {
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [{ type: "text", text: err && err.message ? err.message : String(err) }],
            },
          };
        }
      }
      if (method === "resources/list") {
        return { jsonrpc: "2.0", id, result: { resources: RESOURCES } };
      }
      if (method === "resources/read") {
        const uri = String((params && params.uri) || "");
        const res = await readResource(uri, bridge);
        return { jsonrpc: "2.0", id, result: res };
      }
      if (method === "prompts/list") {
        return { jsonrpc: "2.0", id, result: { prompts: PROMPTS } };
      }
      if (method === "prompts/get") {
        const pName = String((params && params.name) || "");
        const res = getPrompt(pName, (params && params.arguments) || {});
        return { jsonrpc: "2.0", id, result: res };
      }
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message: err && err.message ? err.message : String(err) },
      };
    }
  }

  function handleHttpRequest(req, res, { headers, tokenValid }) {
    const pathname = (req.url || "/").split("?")[0];
    if (pathname !== "/mcp") {
      res.writeHead(404, headers);
      res.end();
      return;
    }
    if (!tokenValid()) {
      res.writeHead(403, { ...headers, "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Invalid or missing pairing token" }));
      return;
    }
    if (req.method === "GET") {
      res.writeHead(200, { ...headers, "content-type": "application/json" });
      res.end(
        JSON.stringify({
          name: "emd-mcp",
          transport: "streamable-http",
          project: cli.project || undefined,
          boards: bridge.listClients(),
        })
      );
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, headers);
      res.end();
      return;
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      let msg;
      try {
        msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch (_) {
        res.writeHead(400, { ...headers, "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32700, message: "Invalid JSON" } }));
        return;
      }
      const reply = await handleRpcMessage(msg);
      if (!reply) {
        res.writeHead(202, headers);
        res.end();
        return;
      }
      res.writeHead(200, { ...headers, "content-type": "application/json" });
      res.end(JSON.stringify(reply));
    });
  }

  const bridge = cli.noBridge
    ? {
        call: () => Promise.reject(new Error("Bridge disabled (--no-bridge / EMD_MCP_NO_BRIDGE=1)")),
        selectClient: () => null,
        listClients: () => [],
        activeCapabilities: () => null,
        close: async () => {},
      }
    : createWsBridge({
        port,
        allowPortFallback,
        project: cli.project,
        token: cli.token,
        allowOrigins: cli.allowOrigins,
        onCapabilitiesChange,
        onHttpRequest: handleHttpRequest,
      });

  let sessionFile = null;
  function cleanupSession() {
    if (sessionFile) {
      try {
        fs.unlinkSync(sessionFile);
      } catch (_) {}
      sessionFile = null;
    }
  }

  if (!cli.noBridge) {
    try {
      const info = await bridge.start();
      const wsUrl = `ws://${info.host}:${info.port}/ws`;
      const httpMcpUrl = `http://${info.host}:${info.port}/mcp`;
      const sDir = sessionsDirPath();
      fs.mkdirSync(sDir, { recursive: true });
      pruneDeadSessions(sDir);
      sessionFile = path.join(sDir, `emd-${process.pid}.json`);
      fs.writeFileSync(
        sessionFile,
        JSON.stringify(
          {
            pid: process.pid,
            project: cli.project || path.basename(process.cwd()),
            wsUrl,
            httpMcpUrl,
            requiresToken: Boolean(cli.token),
            startedAt: new Date().toISOString(),
          },
          null,
          2
        )
      );
      console.error(
        `[emd-mcp] listening on ${wsUrl} and ${httpMcpUrl}${info.fellBack ? " (fallback free port)" : ""}`
      );
    } catch (err) {
      console.error(`[emd-mcp] bridge failed to bind port ${port}: ${err.message}`);
    }
  }

  if (cli.httpMode) {
    const shutdown = async () => {
      cleanupSession();
      await bridge.close();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    process.on("exit", cleanupSession);
    return;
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
    const reply = await handleRpcMessage(msg);
    if (reply) sendJson(reply);
  });

  rl.on("close", async () => {
    cleanupSession();
    await bridge.close();
    process.exit(0);
  });
  process.on("SIGINT", async () => {
    cleanupSession();
    await bridge.close();
    process.exit(0);
  });
  process.on("SIGTERM", async () => {
    cleanupSession();
    await bridge.close();
    process.exit(0);
  });
  process.on("exit", cleanupSession);
}

main();
