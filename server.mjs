#!/usr/bin/env node
/**
 * EMD MCP Server (JSON-RPC 2.0 over stdio + local WS bridge for live boards).
 * Strictly writes ONLY JSON-RPC messages to stdout; all diagnostics go to stderr.
 */
import { execFileSync } from "node:child_process";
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
  searchBoard,
} from "./board-parser.mjs";
import { createWsBridge } from "./ws-bridge.mjs";
import { createLocalBoardRegistry, viewerUrlForPayload } from "./local-board.mjs";
import {
  createHermesRelay,
  exportPortablePlugin,
  installHermesPlugin,
} from "./hermes-bridge.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const vendorRoot = path.join(__dirname, "vendor");
const assetPath = (...parts) => {
  const inRepo = path.join(repoRoot, ...parts);
  return fs.existsSync(inRepo) ? inRepo : path.join(vendorRoot, ...parts);
};
const require = createRequire(import.meta.url);
const { compileHtml, emdToEvents, renderEventsBoardHtml } = require(
  assetPath("diagram", "compile.js")
);
const builder = require(assetPath("diagram", "builder.js"));
const analyzerCorePath = assetPath("modules", "analyzer", "core.js");
const analyzerCore = fs.existsSync(analyzerCorePath) ? require(analyzerCorePath) : null;
const exportModelPath = assetPath("modules", "export", "model.js");
const exportExportersPath = assetPath("modules", "export", "exporters.js");
const exportModel = fs.existsSync(exportModelPath) ? require(exportModelPath) : null;
const exportExporters = fs.existsSync(exportExportersPath) ? require(exportExportersPath) : null;
const hasEditOnDisk = fs.existsSync(assetPath("modules", "edit", "module.json"));

const PROTOCOL_VERSION = "2024-11-05";

const EMD_MCP_SKILL = `# Event Modeling & Event Sourcing Skill (emd-mcp)

CRITICAL — READ BEFORE AUTHORING:
1. **Event Sourcing ONLY (Database Transaction Log, NEVER Pub/Sub):**
   - We ONLY build Event Sourced systems. The append-only \`EVT\` stream IS the database.
   - **EVTs only capture decisions / minimal new facts** (like entries in a database transaction log). They NEVER "publish information" as generic Event-Driven / pub-sub DTO messages between services.
2. **Mandatory Event Vetting Gate (Deletion Test) for EVERY EVT & Property:**
   - **Property Deletion Test:** Before placing or keeping any property on an \`EVT\`, ask: *Can this property be derived from previous EVTs in this SVC — either by explicit prior occurrence (same entity or a referenced foreign entity) or by calculation/aggregation (\`total\`, \`subtotal\`, \`count\`, \`voteCount\`, \`balance\`, or implied flags like \`status\`, \`completed\`, \`paid\`, \`active\`, \`alive\`)?*
     If removing it makes NO difference to reconstructing full state, **strip the property** (pass minimal \`evtProps\` separately from \`comProps\`). Hold ONLY the join ID (\`todoId\`, \`orderId\`, \`customerId\`, \`poNumber\`); \`RMO\`s join and compute via \`MAP\` on read. Never repeat already-recorded parent facts (such as \`amount\`) on a retry \`EVT\` sharing the same parent ID (\`orderId\`) — join the earlier submission \`EVT\` in the TODO/result \`RMO\`.
   - **Event Deletion Test:** Ask: *If we remove this entire EVT, can complete state still be reconstructed from prior EVTs?* If an event captures no new human decision, no new external system outcome / non-deterministic RNG, and crosses no \`SVC\` boundary via a \`PRO\`, **remove the EVT completely**. Never emit deterministic derived/computed outcome events such as \`Game Ended\` (when collision/score/game-over is already deterministically computable from \`Game Started\` + \`Food Spawned\` + \`Direction Changed\` + elapsed time), \`Timer Expired\`, or \`Threshold Reached\` — project \`alive = false\` / \`Game Over\` directly in an \`RMO\` via \`MAP\` (only emit voluntary human actions like \`Game Quit\`).
3. **3NF + Canonical Architecture:**
   - \`COM -> EVT\`: 1-to-1 within one slice (paired \`ERR\` only on domain validation rejection). Never leak secrets (like \`password\`) or COM inputs into \`EVT\`.
   - \`RMO\`: Denormalized read projection from EVTs in ONE \`SVC\` lane only (\`from.slc < to.slc\`). Keep a \`lookups\` collection when joining foreign IDs. Never project across SVCs directly.
   - \`PRO\`: Locked 2-slice automation unit (\`RMO ... TODO\` in \`SLC N\` -> split gear -> \`COM -> EVT\` in \`SLC N+1\`). The ONLY way information crosses SVCs (or brings in external side-effect outcomes like \`confirmationNumber\` via \`proProps\`). External errors (card declined) are regular \`EVT\`s, NEVER \`ERR\`s.
   - \`SCR\`: Human-visible UX captions/values only (no internal IDs like \`topicId\` unless user-facing like \`poNumber\`). Put SCR data inside \`screenFields\`/\`wire\`, never \`card.props\`.
4. **Mandatory Event-Sourced Construction Log & History Scrubber:**
   - ALWAYS build models incrementally through MCP (\`create_board\` -> \`edit_add_workflow\` -> \`add_command_slice\` / \`add_read_model_slice\` / \`add_processor_unit\` -> \`analyze_board\` = 0 issues -> \`save_board\`).
   - Do NOT collapse a model into an opaque 1-shot snapshot: every mutation appends construction events so users can scrub step-by-step history in \`#emd-events\` HTML or the returned \`viewerUrl\` (\`https://eventmodeling.ai/emd/#events-gz=...\`).`;

const localBoards = createLocalBoardRegistry({ builder, renderEventsBoardHtml, analyzerCore });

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
        filePath: { type: "string" },
        offset: { type: "number" },
        limit: { type: "number" },
        waitForCursor: { type: "number", description: "Wait up to 2s until live board cursor reaches this value." },
      },
    },
  },
  {
    name: "export_events",
    description: "Export the append-only event log up to the active cursor (live board or offline filePath).",
    inputSchema: {
      type: "object",
      properties: {
        boardId: { type: "string" },
        filePath: { type: "string" },
        waitForCursor: { type: "number" },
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
    description: "Return full EMD.md AST with hierarchical SLC<W>.<S> numbering for a board (live connected board or offline filePath).",
    inputSchema: {
      type: "object",
      properties: {
        boardId: { type: "string" },
        filePath: { type: "string", description: "Optional path to .emd or .emd.html file for offline inspection." },
        waitForCursor: { type: "number", description: "Wait up to 2s until live board cursor reaches this value before reading." },
      },
    },
  },
  {
    name: "get_board_html",
    description: "Return clean <main class=\"emd\"> board markup.",
    inputSchema: {
      type: "object",
      properties: {
        boardId: { type: "string" },
        filePath: { type: "string" },
        waitForCursor: { type: "number" },
      },
    },
  },
  {
    name: "list_workflows",
    description: "List WFL goals and slice ranges (0-based index corresponds to wflIndex, labels show SLC<W>.<S>).",
    inputSchema: {
      type: "object",
      properties: {
        boardId: { type: "string" },
        filePath: { type: "string" },
        waitForCursor: { type: "number" },
      },
    },
  },
  {
    name: "list_slices",
    description: "List slices with type (COM / RMO / NAV), ERR flag, workflow number, and SLC<W>.<S> label.",
    inputSchema: {
      type: "object",
      properties: {
        boardId: { type: "string" },
        filePath: { type: "string" },
        waitForCursor: { type: "number" },
      },
    },
  },
  {
    name: "list_users",
    description: "List UBA user swim lanes.",
    inputSchema: {
      type: "object",
      properties: {
        boardId: { type: "string" },
        filePath: { type: "string" },
        waitForCursor: { type: "number" },
      },
    },
  },
  {
    name: "list_services",
    description: "List LBA service swim lanes.",
    inputSchema: {
      type: "object",
      properties: {
        boardId: { type: "string" },
        filePath: { type: "string" },
        waitForCursor: { type: "number" },
      },
    },
  },
  {
    name: "list_cards",
    description: "List SCR / PRO / COM / RMO / EVT / ERR cards with optional filters and slcLabel (e.g. '1.2').",
    inputSchema: {
      type: "object",
      properties: {
        boardId: { type: "string" },
        filePath: { type: "string" },
        kind: { type: "string", description: "SCR, PRO, COM, RMO, EVT, or ERR" },
        slc: { type: "number", description: "1-based flat slice index" },
        lane: { type: "string", description: "Lane key" },
        title: { type: "string", description: "Case-insensitive title substring" },
        waitForCursor: { type: "number" },
      },
    },
  },
  {
    name: "list_joins",
    description: "List cross-slice canonical data-joins pairs (EVT->RMO, RMO->SCR, ERR->SCR) with card titles and slice indices.",
    inputSchema: {
      type: "object",
      properties: {
        boardId: { type: "string" },
        filePath: { type: "string" },
        waitForCursor: { type: "number" },
      },
    },
  },
  {
    name: "get_property_flow",
    description: "Return the property value travel graph (same-name and MAP paths).",
    inputSchema: {
      type: "object",
      properties: {
        boardId: { type: "string" },
        filePath: { type: "string" },
        prop: { type: "string", description: "Optional property name filter" },
        cardId: { type: "string", description: "Optional card id filter" },
        waitForCursor: { type: "number" },
      },
    },
  },
  {
    name: "search_board",
    description:
      "Search cards (titles, props, values, collections, wireframes), workflows, MAPs, and GWTs across a board (live, local, or offline filePath). Set lockFirst=true on a live browser board to scroll & lock focus on the first hit.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Substring query (case-insensitive)." },
        limit: { type: "number", description: "Max matches to return (default 200)." },
        lockFirst: { type: "boolean", description: "On live boards, lock and scroll to the first match." },
        boardId: { type: "string" },
        filePath: { type: "string" },
        waitForCursor: { type: "number" },
      },
      required: ["query"],
    },
  },
  {
    name: "get_view_prefs",
    description: "Return current Settings preferences from the connected live board.",
    inputSchema: { type: "object", properties: { boardId: { type: "string" } } },
  },
  {
    name: "get_hover_lock",
    description: "Return the active hover lock state from the connected live board, or null.",
    inputSchema: { type: "object", properties: { boardId: { type: "string" } } },
  },
  {
    name: "analyze_board",
    requiresCapability: "analyzer",
    description:
      "Run Information Correctness + Event Sourcing 3NF vetting on the board. Checks both provenance (dangling-join, backward-join, multi-svc-rmo, unsourced-rmo-value, unsourced-evt-value, unsourced-scr-rmo-value, unsourced-pro-com-value, unsourced-com-value) AND strict minimal-decision EVTs (redundant-evt-property, derivable-evt-property, redundant-derived-evt). Always iterate until issueCount === 0.",
    inputSchema: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "Optional path to .emd, .emd.html, or EMD.md file for offline analysis." },
        boardId: { type: "string" },
        waitForCursor: { type: "number" },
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
    name: "export_pptx",
    description:
      "Export an Event Model Diagram to an editable DrawingML .pptx presentation for Google Slides (copy/paste into Google Drawings / Docs as native editable shapes, groups, tables, gears, and connectors — zero rasterization). Supports offline .emd.html, .emd.md, or .events.json via filePath, local boards, or live connected WS boards via boardId. Returns { ok, outputPath, bytes, widthPx, heightPx }.",
    inputSchema: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "Optional .emd.html, .emd.md, or .events.json path for offline export." },
        boardId: { type: "string", description: "Optional live/local board ID when exporting from a connected session." },
        outputPath: { type: "string", description: "Required destination .pptx file path." },
        waitForCursor: { type: "number", description: "Optional cursor barrier before exporting from a live board." },
      },
      required: ["outputPath"],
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
  // Board creation, compiler & persistence
  {
    name: "create_board",
    description:
      "Create and open a fresh event-sourced .emd.html board (and active local event-sourced session) seeded with BoardTitleSet plus optional users, services, workflows. Records all subsequent add_*/edit_* mutations as a scrubbable construction event log. Returns { ok, boardId, filePath, cursor, appliedCursor, viewerUrl }.",
    inputSchema: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "Output .emd.html path." },
        title: { type: "string", description: "Board title (default 'Untitled EMD')." },
        users: { type: "array", items: { type: "string" }, description: "Optional initial USR lane names." },
        services: { type: "array", items: { type: "string" }, description: "Optional initial SVC lane names." },
        workflows: { type: "array", items: { type: "string" }, description: "Optional initial WFL goals (in order: wflIndex 0, 1, ...)." },
        diagramBase: { type: "string", description: "Relative or URL prefix to diagram/ assets (default '../../diagram/')." },
      },
      required: ["filePath"],
    },
  },
  {
    name: "open_board",
    description:
      "Open an existing .emd.html or EMD.md file into an active headless event-sourced MCP session so it can be inspected, modified incrementally, scrubbed/forked, and saved back with history.",
    inputSchema: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "Existing .emd.html or EMD.md file path." },
        diagramBase: { type: "string" },
      },
      required: ["filePath"],
    },
  },
  {
    name: "save_board",
    description:
      "Save the active event-sourced board back to a standalone .emd.html file embedding the full append-only <script id='emd-events'> construction log, and return a shareable history-scrubber viewerUrl (https://eventmodeling.ai/emd/#events-gz=...).",
    inputSchema: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "Destination .emd.html file path (defaults to the path from create_board/open_board)." },
        boardId: { type: "string" },
        diagramBase: { type: "string" },
        waitForCursor: { type: "number" },
      },
    },
  },
  {
    name: "compile_emd",
    description:
      "Compile an EMD.md markdown string or file into an event-sourced .emd.html board (ALWAYS embeds the #emd-events JSON log so history scrubbing works) and return viewerUrl.",
    inputSchema: {
      type: "object",
      properties: {
        emdMarkdown: { type: "string" },
        emdPath: { type: "string" },
        outputPath: { type: "string" },
        diagramBase: { type: "string" },
        embedEvents: {
          type: "boolean",
          description: "Always true (event-sourced #emd-events log is mandatory).",
        },
      },
    },
  },
  // Live edit actions (require modules/edit)
  {
    name: "edit_set_board_title",
    requiresCapability: "edit",
    description: "Set the board title on the connected live board. Returns appliedCursor.",
    inputSchema: {
      type: "object",
      properties: { title: { type: "string" }, expectedCursor: { type: "number" } },
      required: ["title"],
    },
  },
  {
    name: "edit_add_workflow",
    requiresCapability: "edit",
    description:
      "Append a new workflow goal (returns 0-based wflIndex and appliedCursor). Safe to call multiple times before or between add_command_slice / add_read_model_slice / add_processor_unit calls — empty workflows resolve cleanly without overlap or duplicate 'New workflow' creation.",
    inputSchema: {
      type: "object",
      properties: {
        goal: { type: "string" },
        expectedCursor: { type: "number" },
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
    description:
      "Add a SCR, PRO, COM, RMO, EVT, or ERR card to a slice on the connected live board. NOTE: SCR example fields live in `wire` (`dataProp`/`value`), NOT `props` (passing non-empty `props` on a SCR card is rejected). Returns appliedCursor.",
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
    description:
      "Edit an existing card (EVT, COM, RMO, SCR, PRO, ERR): rename title, move lane, replace props/collections, or update screen wireframe (`wire`). Invariants: (1) At least one field must be provided. (2) SCR cards store example data inside `wire` (`dataProp`/`value`), NOT in `props` (passing non-empty `props` on a SCR rejects). (3) `props`/`collections` replace the card's list rather than merging. Works cleanly with or without visual Edit mode toggled on. Returns { cardId, updatedEvents, appliedCursor }.",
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
        expectedCursor: { type: "number" },
      },
      required: ["cardId"],
    },
  },
  {
    name: "edit_remove_card",
    requiresCapability: "edit",
    description: "Remove an existing card by cardId from the connected live board.",
    inputSchema: {
      type: "object",
      properties: { cardId: { type: "string" } },
      required: ["cardId"],
    },
  },
  {
    name: "edit_rename_event",
    requiresCapability: "edit",
    description:
      "Rename an EVT card (records EventRenamed in the append-only log). When propagate is true (default), references in downstream GWTs are updated too. Returns { ok, cardId, oldTitle, newTitle, propagate, appliedCursor }.",
    inputSchema: {
      type: "object",
      properties: {
        cardId: { type: "string" },
        newTitle: { type: "string" },
        propagate: { type: "boolean", description: "Default true." },
        expectedCursor: { type: "number" },
        boardId: { type: "string" },
      },
      required: ["cardId", "newTitle"],
    },
  },
  {
    name: "edit_rename_property",
    requiresCapability: "edit",
    description:
      "Rename a property on a card (records PropertyRenamed). Propagation invariant: propagates across ALL cards, collections, SCR wireframes, MAPs, and GWTs in the EMD ONLY IF oldName belongs to a single EVT lineage/component AND newName has 0 existing occurrences anywhere in the EMD; otherwise renames only on cardId with propagated=false and returns the reason.",
    inputSchema: {
      type: "object",
      properties: {
        cardId: { type: "string" },
        oldName: { type: "string" },
        newName: { type: "string" },
        expectedCursor: { type: "number" },
        boardId: { type: "string" },
      },
      required: ["cardId", "oldName", "newName"],
    },
  },
  {
    name: "edit_add_join",
    requiresCapability: "edit",
    description:
      "Add ONE canonical cross-slice join connector strictly left -> right (from.slc < to.slc). Only EVT->RMO, RMO->SCR, and ERR->SCR are valid (within-slice SCR->COM, COM->EVT, RMO->SCR, RMO->PRO, PRO->COM edges are implicit and rejected). Enforces single-SVC EVTs per RMO. Returns appliedCursor.",
    inputSchema: {
      type: "object",
      properties: {
        fromId: { type: "string" },
        toId: { type: "string" },
        expectedCursor: { type: "number" },
      },
      required: ["fromId", "toId"],
    },
  },
  {
    name: "edit_set_joins",
    requiresCapability: "edit",
    description:
      "Replace all incoming connectors on a target RMO or SCR strictly left -> right (from.slc < to.slc). Only EVT->RMO (single-SVC EVTs only; use a PRO unit to cross services) and RMO/ERR->SCR across slices are allowed. Returns appliedCursor.",
    inputSchema: {
      type: "object",
      properties: {
        targetId: { type: "string" },
        sourceIds: { type: "array", items: { type: "string" } },
        expectedCursor: { type: "number" },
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
  {
    name: "edit_add_gwt",
    requiresCapability: "edit",
    description:
      "Attach one or more Given/When/Then test timelines to an existing slice on the connected live board without reloading. Invariants: (1) `slc` must be within 1..sliceCount. (2) In `gwt`, EACH `{ given?, when?, then? }` scenario object emits its OWN separate GWT timeline (`GwtTimelineAdded`), whereas `cards` (`[{ kind, title, props?, collections? }]`) builds a single explicit timeline (and if both are supplied, `cards` takes precedence). Works cleanly without enabling visual Edit mode. Returns { slc, slcLabel, timelineCount, cardCount, cursor, appliedCursor }.",
    inputSchema: {
      type: "object",
      properties: {
        slc: { type: "number", description: "1-based flat slice index." },
        gwt: {
          type: "array",
          description: "Array of scenario objects; each `{ given?, when?, then? }` object creates a separate GWT timeline (or use `cards` for one explicit card list).",
          items: { type: "object" },
        },
        cards: {
          type: "array",
          description: "Explicit single-timeline GWT card sequence: [{ kind: 'evt'|'com'|'rmo'|'err', title, props?, collections? }].",
          items: { type: "object" },
        },
        isEmd: { type: "boolean" },
        rmoId: { type: "string" },
        expectedCursor: { type: "number" },
      },
      required: ["slc"],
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
    description:
      "Atomically append/insert one complete COM slice (SCR + COM + EVT) in a single event transaction. Event Sourcing 3NF rule: EVTs ONLY capture decisions / new facts (never pub/sub copies or derivable values). Use `evtProps` separately from `comProps` to strip any property already recorded on an earlier EVT in the same SVC (except join IDs), any calculated field (`total`, `count`, `balance`), any implied flag (`status`, `completed`, `paid`), and any secrets (`password`). If an EVT would hold zero new decisions, do not add the slice. Omit `at` to append cleanly to `wflIndex`. Within-slice SCR->COM->EVT connections are implicit. Returns { slc, slcLabel, scrId, comId, evtId, cursor, appliedCursor, sliceCount, workflowCount }.",
    inputSchema: {
      type: "object",
      properties: {
        boardId: { type: "string", description: "Optional target boardId." },
        wflIndex: { type: "number", description: "0-based workflow index; must exist." },
        workflowGoal: { type: "string", description: "Used only if the board currently has 0 workflows." },
        at: { type: "number", description: "Optional 1-based flat slice index." },
        strict: { type: "boolean", description: "If true, reject an occupied `at` unless `insert: true` is passed." },
        insert: { type: "boolean", description: "Allow inserting before existing slices when `strict: true`." },
        userLane: { type: "string" },
        screenTitle: { type: "string" },
        commandTitle: { type: "string" },
        eventTitle: { type: "string" },
        serviceLane: { type: "string" },
        props: {
          type: "array",
          description: "Default properties for both COM and EVT (overridden by `comProps` and `evtProps`).",
          items: {
            type: "object",
            properties: { name: { type: "string" }, value: { type: "string" } },
            required: ["name"],
          },
        },
        comProps: {
          type: "array",
          description: "Optional properties specifically for COM (use with `evtProps` so secrets like passwords or transient inputs do not leak into EVT).",
          items: {
            type: "object",
            properties: { name: { type: "string" }, value: { type: "string" } },
            required: ["name"],
          },
        },
        evtProps: {
          type: "array",
          description: "Optional persisted fact properties specifically for EVT (defaults to `props`).",
          items: {
            type: "object",
            properties: { name: { type: "string" }, value: { type: "string" } },
            required: ["name"],
          },
        },
        screenFields: {
          type: "array",
          description: "Optional wireframe fields on the SCR ({ name, value, kind?, caption?, dataClass? }).",
          items: { type: "object" },
        },
        screenAreas: { type: "array", items: { type: "object" } },
        wire: { type: "object" },
        collections: { type: "array", items: { type: "object" } },
        maps: { type: "array", items: { type: "string" } },
        gwt: {
          type: "array",
          description: "Optional Given/When/Then scenarios. Each `{ given?, when?, then? }` object emits its own timeline.",
          items: { type: "object" },
        },
        expectedCursor: { type: "number" },
      },
      required: ["commandTitle"],
    },
  },
  {
    name: "add_read_model_slice",
    requiresCapability: "edit",
    description:
      "Atomically append/insert an RMO read-model slice (with upstream cross-slice EVT->RMO joins and optional UBA SCR). RMOs are denormalized read views joined from EVTs in ONE SVC lane (`from.slc < insertAt`); use `maps` to calculate derived totals/counts (`total`, `voteCount`, `score`, `status`) on read instead of storing them on EVTs. Keep lookup collections when joining foreign IDs. Returns { slc, slcLabel, rmoId, scrId, cursor, appliedCursor, sliceCount, workflowCount }.",
    inputSchema: {
      type: "object",
      properties: {
        boardId: { type: "string", description: "Optional target boardId." },
        wflIndex: { type: "number" },
        workflowGoal: { type: "string" },
        at: { type: "number" },
        strict: { type: "boolean" },
        insert: { type: "boolean" },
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
        screenFields: { type: "array", items: { type: "object" } },
        screenAreas: { type: "array", items: { type: "object" } },
        wire: { type: "object" },
        collections: { type: "array", items: { type: "object" } },
        maps: { type: "array", items: { type: "string" } },
        gwt: {
          type: "array",
          description: "Optional Given/When/Then scenarios. Each `{ given?, when?, then? }` object emits its own timeline.",
          items: { type: "object" },
        },
        expectedCursor: { type: "number" },
      },
      required: ["rmoTitle"],
    },
  },
  {
    name: "add_processor_unit",
    requiresCapability: "edit",
    description:
      "Atomically append/insert a locked 2-slice split-gear PRO unit (TODO RMO -> PRO -> COM -> cross-service EVT). Use ONLY when crossing to a different `targetServiceLane` OR introducing non-derivable external outcomes via `proProps` (white data-introducing PRO card with split gear centered below). Never add a same-service PRO just to derive/re-emit facts already in the same SVC. Pass minimal 3NF `evtProps` separately from `todoProps`/`comProps`. Returns appliedCursor.",
    inputSchema: {
      type: "object",
      properties: {
        boardId: { type: "string", description: "Optional target boardId." },
        wflIndex: { type: "number" },
        workflowGoal: { type: "string" },
        at: { type: "number" },
        strict: { type: "boolean" },
        insert: { type: "boolean" },
        userLane: { type: "string" },
        processorTitle: { type: "string" },
        todoTitle: { type: "string" },
        sourceEventIds: { type: "array", items: { type: "string" } },
        commandTitle: { type: "string" },
        eventTitle: { type: "string" },
        targetServiceLane: { type: "string" },
        props: {
          type: "array",
          description: "Default properties for COM, EVT, and TODO RMO (overridden individually by comProps, evtProps, todoProps).",
          items: {
            type: "object",
            properties: { name: { type: "string" }, value: { type: "string" } },
            required: ["name"],
          },
        },
        comProps: {
          type: "array",
          description: "Optional distinct properties for COM (defaults to `props`).",
          items: {
            type: "object",
            properties: { name: { type: "string" }, value: { type: "string" } },
            required: ["name"],
          },
        },
        evtProps: {
          type: "array",
          description: "Optional distinct properties for EVT (defaults to `props`).",
          items: {
            type: "object",
            properties: { name: { type: "string" }, value: { type: "string" } },
            required: ["name"],
          },
        },
        todoProps: {
          type: "array",
          description: "Optional distinct properties for the TODO RMO (use when proProps introduces new values for COM->EVT that aren't in the TODO queue).",
          items: {
            type: "object",
            properties: { name: { type: "string" }, value: { type: "string" } },
            required: ["name"],
          },
        },
        proProps: {
          type: "array",
          description: "Optional new properties introduced by external processor (renders white PRO card).",
          items: {
            type: "object",
            properties: { name: { type: "string" }, value: { type: "string" } },
            required: ["name"],
          },
        },
        collections: { type: "array", items: { type: "object" } },
        maps: { type: "array", items: { type: "string" } },
        gwt: {
          type: "array",
          description: "Optional Given/When/Then scenarios. Each `{ given?, when?, then? }` object emits its own timeline.",
          items: { type: "object" },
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
      return false;
    }
    return caps[t.requiresCapability] === true;
  }).map(({ requiresCapability: _req, ...pub }) => pub);
}

function eventsFromParsedJson(parsed) {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && Array.isArray(parsed.events)) return parsed.events;
  if (parsed && Array.isArray(parsed.heads)) {
    const activeId = parsed.activeHeadId || parsed.active_head_id || "main";
    const head = parsed.heads.find((h) => h && h.id === activeId) || parsed.heads[0];
    if (head && Array.isArray(head.log)) {
      const cur = Number.isFinite(Number(head.cursor)) ? Number(head.cursor) : head.log.length;
      return head.log.slice(0, Math.max(0, cur)).map((e) => (e && e.event ? e.event : e));
    }
    if (head && Array.isArray(head.events)) return head.events;
  }
  return null;
}

function resolveRustPptxBin() {
  const candidates = [
    process.env.EMD_EXPORT_PPTX_BIN,
    path.join(repoRoot, "rust", "target", "release", "emd-export-pptx"),
    path.join(repoRoot, "rust", "target", "debug", "emd-export-pptx"),
  ].filter(Boolean);
  for (const cand of candidates) {
    if (fs.existsSync(cand)) return cand;
  }
  return null;
}

function exportPptxViaRustOrJs(events, absOut) {
  const bin = resolveRustPptxBin();
  if (bin) {
    const stdout = execFileSync(bin, ["--output", absOut], {
      input: JSON.stringify(events || []),
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    const parsed = JSON.parse(String(stdout || "{}").trim());
    return {
      ok: true,
      outputPath: parsed.outputPath || absOut,
      bytes: Number(parsed.bytes) || fs.statSync(absOut).size,
      widthPx: Number(parsed.widthPx) || 640,
      heightPx: Number(parsed.heightPx) || 360,
    };
  }
  if (!exportModel || !exportExporters) {
    throw new Error("Neither emd-export-pptx Rust binary nor modules/export is available.");
  }
  const state = builder.projectEvents(events || []);
  const model = exportModel.extractModel(state);
  const { bytes, widthPx, heightPx } = exportExporters.toPptxWithMeta(model);
  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  fs.writeFileSync(absOut, bytes);
  return {
    ok: true,
    outputPath: absOut,
    bytes: bytes.length,
    widthPx,
    heightPx,
  };
}

function eventsFromBoardFile(filePath, content) {
  const lower = String(filePath).toLowerCase();
  if (lower.endsWith(".md")) {
    return emdToEvents(content);
  }
  if (lower.endsWith(".json")) {
    const parsed = JSON.parse(content);
    const evs = eventsFromParsedJson(parsed);
    if (Array.isArray(evs)) return evs;
    throw new Error(`Unsupported events JSON structure in ${filePath}`);
  }
  const m = content.match(/<script[^>]*id=["']emd-events["'][^>]*>([\s\S]*?)<\/script>/i);
  if (m) {
    try {
      const parsed = JSON.parse(m[1].trim());
      const evs = eventsFromParsedJson(parsed);
      if (Array.isArray(evs) && evs.length) return evs;
    } catch (_) {}
  }
  return emdToEvents(getAst(content));
}

const RESOURCES = [
  {
    uri: "emd://skill/event-modeling",
    name: "Event Modeling & Event Sourcing Skill",
    description:
      "Concise Event Sourcing 3NF skill: EVTs only record minimal decisions (never pub/sub), deletion vetting test, and event-sourced MCP build workflow.",
    mimeType: "text/markdown",
  },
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
  if (uri === "emd://skill/event-modeling") {
    return { contents: [{ uri, mimeType: "text/markdown", text: EMD_MCP_SKILL }] };
  }
  if (uri === "emd://rules/event-modeling") {
    const instrPath = assetPath("event-modeling-instructions.md");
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

const CURSOR_WAIT_TOOLS = new Set([
  "get_ast",
  "get_board_html",
  "list_workflows",
  "list_slices",
  "list_users",
  "list_services",
  "list_cards",
  "list_joins",
  "get_property_flow",
  "search_board",
  "analyze_board",
  "list_events",
  "export_ast",
  "export_events",
  "export_pptx",
]);

async function waitForBoardCursor(bridge, boardId, targetCursor, timeoutMs = 2000) {
  const target = Number(targetCursor);
  if (!Number.isFinite(target) || target <= 0) return;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const ev = await bridge.call("list_events", { offset: 0, limit: 1 }, 1500, boardId);
      if (ev && Number(ev.cursor) >= target) return;
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function handleToolCall(name, args, bridge) {
  const p = args && typeof args === "object" ? args : {};
  const boardId = typeof p.boardId === "string" && p.boardId.trim() ? p.boardId.trim() : null;
  const hasFile =
    typeof p.filePath === "string" &&
    p.filePath.trim().length > 0 &&
    name !== "save_board" &&
    name !== "open_board" &&
    name !== "export_pptx";
  const wsClients = bridge && typeof bridge.listClients === "function" ? bridge.listClients() : [];
  const targetLocal =
    localBoards.hasSession(boardId) || (!boardId && wsClients.length === 0 && Boolean(localBoards.getSession(null)));
  const caps =
    !targetLocal && bridge && typeof bridge.activeCapabilities === "function"
      ? bridge.activeCapabilities(boardId)
      : null;
  const toolDef = TOOLS.find((t) => t.name === name);
  if (!hasFile && !targetLocal && caps && toolDef && toolDef.requiresCapability && caps[toolDef.requiresCapability] !== true) {
    throw new Error(
      `Tool '${name}' requires the '${toolDef.requiresCapability}' module to be enabled on the connected board.`
    );
  }

  if (name === "list_boards") {
    return textResult([...wsClients, ...localBoards.listSessions()]);
  }
  if (name === "select_board") {
    const targetId = String(p.boardId || "").trim();
    if (localBoards.hasSession(targetId)) {
      return textResult(localBoards.selectSession(targetId));
    }
    if (!bridge || typeof bridge.selectClient !== "function") {
      throw new Error("Bridge client selection is unavailable in offline mode.");
    }
    return textResult(bridge.selectClient(targetId));
  }

  if (name === "create_board") {
    const outPath = String(p.filePath || "").trim();
    if (!outPath) throw new Error("filePath is required.");
    const absOut = path.resolve(outPath);
    const title = String(p.title || "Untitled EMD").trim() || "Untitled EMD";
    const diagramBase = p.diagramBase || "../../diagram/";
    const events = [{ type: "BoardTitleSet", title }];
    for (const u of Array.isArray(p.users) ? p.users : []) {
      const n = String(u || "").trim();
      if (n) events.push({ type: "UserAdded", name: n });
    }
    for (const s of Array.isArray(p.services) ? p.services : []) {
      const n = String(s || "").trim();
      if (n) events.push({ type: "ServiceAdded", name: n });
    }
    for (const g of Array.isArray(p.workflows) ? p.workflows : []) {
      const n = String(g || "").trim();
      if (n) events.push({ type: "WorkflowAdded", goal: n });
    }
    const session = localBoards.createSession({ events, filePath: absOut, diagramBase });
    const html = localBoards.renderHtml(session);
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    fs.writeFileSync(absOut, html, "utf8");
    return textResult({
      ok: true,
      boardId: session.boardId,
      filePath: absOut,
      title,
      cursor: events.length,
      appliedCursor: events.length,
      pureEvents: true,
      viewerUrl: viewerUrlForPayload(events),
      bytes: Buffer.byteLength(html, "utf8"),
    });
  }

  if (name === "open_board") {
    const inPath = String(p.filePath || "").trim();
    if (!inPath) throw new Error("filePath is required.");
    const absIn = path.resolve(inPath);
    const content = readBoardFile(absIn);
    const events = eventsFromBoardFile(absIn, content);
    const session = localBoards.createSession({
      events,
      filePath: absIn.toLowerCase().endsWith(".md") ? absIn.replace(/\.md$/i, ".emd.html") : absIn,
      diagramBase: p.diagramBase || "../../diagram/",
    });
    return textResult({
      ok: true,
      boardId: session.boardId,
      filePath: session.filePath,
      title: session.title,
      cursor: events.length,
      appliedCursor: events.length,
      pureEvents: true,
      viewerUrl: viewerUrlForPayload(events),
    });
  }

  if (name === "save_board") {
    if (targetLocal) {
      const session = localBoards.getSession(boardId);
      const outPath = String(p.filePath || session.filePath || "").trim();
      if (!outPath) throw new Error("filePath is required.");
      const absOut = path.resolve(outPath);
      session.filePath = absOut;
      if (p.diagramBase) session.diagramBase = p.diagramBase;
      const exported = localBoards.dispatch(session.boardId, "export_events", {});
      const html = localBoards.renderHtml(session);
      fs.mkdirSync(path.dirname(absOut), { recursive: true });
      fs.writeFileSync(absOut, html, "utf8");
      return textResult({
        ok: true,
        boardId: session.boardId,
        filePath: absOut,
        headId: exported.headId,
        cursor: exported.cursor,
        eventCount: exported.events.length,
        viewerUrl: exported.viewerUrl,
        bytes: Buffer.byteLength(html, "utf8"),
      });
    }
    const outPath = String(p.filePath || "").trim();
    if (!outPath) throw new Error("filePath is required.");
    if (p.waitForCursor != null) {
      await waitForBoardCursor(bridge, boardId, p.waitForCursor);
    }
    const exported = await bridge.call("export_events", {}, 8000, boardId);
    const events = exported && Array.isArray(exported.events) ? exported.events : [];
    const absOut = path.resolve(outPath);
    const html = renderEventsBoardHtml(events, {
      diagramBase: p.diagramBase || "../../diagram/",
      embedEvents: true,
    });
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    fs.writeFileSync(absOut, html, "utf8");
    return textResult({
      ok: true,
      filePath: absOut,
      headId: exported ? exported.headId : "main",
      cursor: exported ? exported.cursor : events.length,
      eventCount: events.length,
      viewerUrl: viewerUrlForPayload(events),
      bytes: Buffer.byteLength(html, "utf8"),
    });
  }

  if (name === "export_pptx") {
    const outPath = String(p.outputPath || "").trim();
    if (!outPath) throw new Error("outputPath is required.");
    const absOut = path.resolve(outPath);

    if (typeof p.filePath === "string" && p.filePath.trim()) {
      const absIn = path.resolve(p.filePath.trim());
      const content = readBoardFile(absIn);
      const events = eventsFromBoardFile(absIn, content);
      return textResult(exportPptxViaRustOrJs(events, absOut));
    }

    if (targetLocal) {
      const session = localBoards.getSession(boardId);
      const exported = localBoards.dispatch(session.boardId, "export_events", {});
      const events = exported && Array.isArray(exported.events) ? exported.events : [];
      return textResult(exportPptxViaRustOrJs(events, absOut));
    }

    if (p.waitForCursor != null) {
      await waitForBoardCursor(bridge, boardId, p.waitForCursor);
    }
    try {
      const res = await bridge.call("export_pptx", {}, 15000, boardId);
      if (res && typeof res.pptxBase64 === "string" && res.pptxBase64.length) {
        const buf = Buffer.from(res.pptxBase64, "base64");
        fs.mkdirSync(path.dirname(absOut), { recursive: true });
        fs.writeFileSync(absOut, buf);
        return textResult({
          ok: true,
          outputPath: absOut,
          bytes: buf.length,
          widthPx: Number(res.widthPx) || 640,
          heightPx: Number(res.heightPx) || 360,
        });
      }
    } catch (err) {
      if (!/unknown mcp method/i.test(String(err && err.message ? err.message : err))) {
        throw err;
      }
    }
    const exported = await bridge.call("export_events", {}, 8000, boardId);
    const events = exported && Array.isArray(exported.events) ? exported.events : [];
    return textResult(exportPptxViaRustOrJs(events, absOut));
  }

  if (name === "compile_emd") {
    let md = typeof p.emdMarkdown === "string" ? p.emdMarkdown : "";
    if (!md && p.emdPath) {
      md = fs.readFileSync(path.resolve(p.emdPath), "utf8");
    }
    if (!md) throw new Error("Provide emdMarkdown or emdPath.");
    const events = emdToEvents(md);
    const html = renderEventsBoardHtml(events, {
      diagramBase: p.diagramBase || "../../diagram/",
      embedEvents: true,
    });
    const viewerUrl = viewerUrlForPayload(events);
    if (p.outputPath) {
      const absOut = path.resolve(p.outputPath);
      fs.mkdirSync(path.dirname(absOut), { recursive: true });
      fs.writeFileSync(absOut, html, "utf8");
      return textResult({
        ok: true,
        outputPath: absOut,
        embedEvents: true,
        eventCount: events.length,
        viewerUrl,
        bytes: Buffer.byteLength(html, "utf8"),
      });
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
    if (name === "search_board") {
      try {
        const events = eventsFromBoardFile(p.filePath, content);
        if (events && events.length) {
          const st = builder.projectEvents(events);
          const limit = Number.isFinite(Number(p.limit)) && Number(p.limit) > 0 ? Number(p.limit) : 200;
          const matches = builder.searchBoardState(st, p.query, limit);
          return textResult({ query: String(p.query || "").trim(), count: matches.length, matches });
        }
      } catch (_) {}
      return textResult(searchBoard(content, p));
    }
    if (name === "list_events" || name === "export_events") {
      const events = eventsFromBoardFile(p.filePath, content);
      if (name === "export_events") {
        return textResult({
          headId: "main",
          cursor: events.length,
          total: events.length,
          events,
          viewerUrl: viewerUrlForPayload(events),
        });
      }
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
    throw new Error(`Tool ${name} requires a live connected board (filePath not supported).`);
  }

  if (targetLocal) {
    return textResult(localBoards.dispatch(boardId, name, p));
  }

  // Optional read barrier for concurrent/async live boards
  if (p.waitForCursor != null && CURSOR_WAIT_TOOLS.has(name)) {
    await waitForBoardCursor(bridge, boardId, p.waitForCursor);
  }

  // Live WS bridge
  const result = await bridge.call(name, p, 8000, boardId);
  return textResult(result);
}

function parseCliFlags(argv) {
  let subcommand = null;
  const positional = [];
  const rest = [];
  if (argv.length > 0 && !argv[0].startsWith("-")) {
    subcommand = argv[0];
    rest.push(...argv.slice(1));
  } else {
    rest.push(...argv);
  }
  const out = {
    subcommand,
    positional,
    port: null,
    httpMode: process.env.EMD_MCP_HTTP === "1",
    noBridge: process.env.EMD_MCP_NO_BRIDGE === "1",
    noInstall: false,
    installOnly: false,
    help: false,
    project: process.env.EMD_PROJECT || "",
    token: process.env.EMD_MCP_TOKEN || "",
    allowOrigins: (process.env.EMD_MCP_ALLOW_ORIGINS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--help" || arg === "-h") {
      out.help = true;
    } else if (arg === "--port" && rest[i + 1]) {
      out.port = Number(rest[++i]);
    } else if (arg === "--http") {
      out.httpMode = true;
    } else if (arg === "--no-bridge") {
      out.noBridge = true;
    } else if (arg === "--no-install") {
      out.noInstall = true;
    } else if (arg === "--install-only") {
      out.installOnly = true;
    } else if (arg === "--project" && rest[i + 1]) {
      out.project = String(rest[++i]);
    } else if (arg === "--token" && rest[i + 1]) {
      out.token = String(rest[++i]);
    } else if (arg === "--allow-origin" && rest[i + 1]) {
      rest[++i]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .forEach((o) => out.allowOrigins.push(o));
    } else if (!arg.startsWith("-")) {
      out.positional.push(arg);
    }
  }
  if (out.subcommand === "hermes") {
    out.httpMode = true;
    if (!out.allowOrigins.length) {
      out.allowOrigins = [
        "https://eventmodeling.ai",
        "https://eventmodeling.org",
        "http://127.0.0.1",
        "http://localhost",
      ];
    }
  }
  return out;
}

function printCliHelp() {
  console.log(`emd-mcp — Event Modeling Diagram MCP server, live canvas bridge & Hermes connector

Usage:
  emd-mcp hermes [options]            Install/enable the Hermes plugin & start the live bridge
                                      for https://eventmodeling.ai (default port 4789)
  emd-mcp plugin-export <dir>         Export a portable Agent Plugins v1 directory
  emd-mcp [options]                   Run as a stdio MCP server (+ local WS/HTTP bridge)

Options:
  --port <n>                          Bind explicit port (default 4789)
  --http                              Run foreground HTTP/WS server without stdio MCP
  --token <secret>                    Require Bearer token / ?token=<secret>
  --allow-origin <origins>            Comma-separated allowed browser origins
  --no-install                        (hermes) Start bridge without modifying ~/.hermes/plugins
  --install-only                      (hermes) Install & validate plugin, then exit
  --no-bridge                         Disable HTTP/WS bridge (stdio offline mode only)
  -h, --help                          Show this help
`);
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
  if (cli.help || cli.subcommand === "help") {
    printCliHelp();
    return;
  }
  if (cli.subcommand === "plugin-export") {
    const dest = cli.positional[0] || path.resolve(process.cwd(), "eventmodeling-plugin");
    const res = exportPortablePlugin({ pkgRoot: __dirname, destDir: dest });
    console.log(`[emd-mcp] exported portable Agent Plugins v1 package to ${res.destDir}`);
    return;
  }
  const envPortSet = Number.isFinite(Number(process.env.EMD_MCP_PORT)) && String(process.env.EMD_MCP_PORT || "").trim() !== "";
  const explicitPort = Number.isFinite(cli.port) ? cli.port : envPortSet ? Number(process.env.EMD_MCP_PORT) : null;
  const port = explicitPort != null ? explicitPort : 4789;
  const allowPortFallback = explicitPort == null && cli.subcommand !== "hermes";

  if (cli.subcommand === "hermes" && cli.installOnly) {
    const mcpUrl = `http://127.0.0.1:${port}/mcp`;
    const installRes = installHermesPlugin({ pkgRoot: __dirname, mcpUrl, token: cli.token });
    console.log(`[emd-mcp] installed Hermes plugin at ${installRes.pluginDir} -> ${mcpUrl}`);
    if (installRes.enabled) console.log(`[emd-mcp] enabled 'eventmodeling' plugin in Hermes`);
    if (installRes.validated) console.log(`[emd-mcp] validated plugin with Hermes`);
    if (installRes.configOverrideWarning) console.warn(`[emd-mcp] ${installRes.configOverrideWarning}`);
    return;
  }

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
            serverInfo: { name: "emd-mcp", version: "1.2.0" },
            instructions: EMD_MCP_SKILL,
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

  let hermesRelay = null;

  function readJsonBody(req, maxBytes = 10_000_000) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      req.on("data", (c) => {
        total += c.length;
        if (total > maxBytes) {
          reject(new Error("Request body too large"));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on("end", () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch (_) {
          reject(new Error("Invalid JSON"));
        }
      });
      req.on("error", reject);
    });
  }

  function handleHttpRequest(req, res, { headers, tokenValid }) {
    const pathname = (req.url || "/").split("?")[0];

    // OpenAI-compatible Hermes chat relay on the same loopback bridge (zero CORS/PNA setup!)
    if (pathname === "/v1/models" && req.method === "GET") {
      res.writeHead(200, { ...headers, "content-type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: [{ id: "hermes-agent", object: "model", owned_by: "hermes-local-bridge" }],
        })
      );
      return;
    }

    if ((pathname === "/v1/chat/completions" || pathname === "/chat") && req.method === "POST") {
      if (!tokenValid()) {
        res.writeHead(403, { ...headers, "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid or missing pairing token" }));
        return;
      }
      readJsonBody(req)
        .then(async (body) => {
          const payload = await hermesRelay.handleChatCompletion(body, req.headers || {});
          res.writeHead(200, { ...headers, "content-type": "application/json" });
          res.end(JSON.stringify(payload));
        })
        .catch((err) => {
          const msg = err && err.message ? err.message : String(err);
          const code = msg === "Invalid JSON" ? 400 : 502;
          res.writeHead(code, { ...headers, "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: msg } }));
        });
      return;
    }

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
    if (req.method === "DELETE") {
      res.writeHead(204, headers);
      res.end();
      return;
    }
    if (req.method === "GET") {
      const accept = String((req.headers && req.headers.accept) || "").toLowerCase();
      if (accept.includes("text/event-stream") && !accept.includes("application/json")) {
        res.writeHead(405, { ...headers, Allow: "POST, DELETE, OPTIONS" });
        res.end();
        return;
      }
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
      res.writeHead(405, { ...headers, Allow: "GET, POST, DELETE, OPTIONS" });
      res.end();
      return;
    }
    readJsonBody(req)
      .then(async (msg) => {
        const reply = await handleRpcMessage(msg);
        if (!reply) {
          res.writeHead(202, headers);
          res.end();
          return;
        }
        res.writeHead(200, { ...headers, "content-type": "application/json" });
        res.end(JSON.stringify(reply));
      })
      .catch(() => {
        res.writeHead(400, { ...headers, "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32700, message: "Invalid JSON" } }));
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
        getHealthExtras: async () => ({
          chatUrl: true,
          hermes: hermesRelay ? await hermesRelay.status() : null,
        }),
      });

  hermesRelay = createHermesRelay({
    getBoardContext: () => ({ connectedBoards: bridge.listClients() }),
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
      if (cli.subcommand === "hermes") {
        if (!cli.noInstall) {
          const installRes = installHermesPlugin({
            pkgRoot: __dirname,
            mcpUrl: httpMcpUrl,
            token: cli.token,
          });
          console.error(`[emd-mcp] Hermes plugin synced -> ${installRes.pluginDir}`);
          if (installRes.enabled) {
            console.error(`[emd-mcp] Hermes plugin 'eventmodeling' enabled${installRes.validated ? " & validated" : ""}.`);
          } else if (!installRes.hermesFound) {
            console.error(
              `[emd-mcp] Local Hermes CLI was not detected automatically (plugin files written to ${installRes.pluginDir}).`
            );
          } else if (installRes.enableOutput) {
            console.error(`[emd-mcp] hermes plugins enable: ${installRes.enableOutput}`);
          }
          if (installRes.configOverrideWarning) {
            console.error(`[emd-mcp] ${installRes.configOverrideWarning}`);
          }
        }
        const tokParam = cli.token ? `&mcpToken=${encodeURIComponent(cli.token)}` : "";
        console.error("");
        console.error("  Event Modeling <-> Local Hermes bridge is READY!");
        console.error(`  1. Open https://eventmodeling.ai  (click AI -> Connect Hermes)`);
        console.error(`     Or direct link: https://eventmodeling.ai/?mcp=${encodeURIComponent(wsUrl)}${tokParam}`);
        console.error(`  2. Chat right inside eventmodeling.ai (or in Hermes) to edit live.`);
        console.error("");
      }
    } catch (err) {
      console.error(`[emd-mcp] bridge failed to bind port ${port}: ${err.message}`);
      if (cli.subcommand === "hermes") {
        process.exit(1);
      }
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
