import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { spawn } from "node:child_process";
import readline from "node:readline";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { createWsBridge } from "./ws-bridge.mjs";
import {
  createHermesRelay,
  deriveSessionName,
  exportPortablePlugin,
  installHermesPlugin,
  parseHermesStreamJsonOutput,
} from "./hermes-bridge.mjs";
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

const require = createRequire(import.meta.url);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverPath = path.join(__dirname, "server.mjs");

function startMcpClient(extraEnv = {}, cliArgs = []) {
  const proc = spawn(process.execPath, [serverPath, ...cliArgs], {
    env: { ...process.env, EMD_MCP_NO_BRIDGE: "1", ...extraEnv },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const rl = readline.createInterface({ input: proc.stdout });
  const pending = new Map();
  const notifications = [];
  let nextId = 1;

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    if (msg.id != null && pending.has(msg.id)) {
      const { resolve } = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg);
    } else if (msg.id == null && msg.method) {
      notifications.push(msg);
    }
  });

  function request(method, params) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP request timed out: ${method}`));
      }, 5000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  function notify(method, params) {
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  async function close() {
    rl.close();
    proc.stdin.end();
    await new Promise((resolve) => proc.once("exit", resolve));
  }

  return { request, notify, notifications, proc, close };
}

test("MCP stdio server initialize, tools/list, and offline board reports", async () => {
  const client = startMcpClient();
  try {
    const init = await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test", version: "1.0.0" },
    });
    assert.equal(init.result.serverInfo.name, "emd-mcp");
    assert.match(init.result.instructions, /Event Sourcing ONLY/i);
    assert.match(init.result.instructions, /3NF/);
    assert.match(init.result.instructions, /Deletion Test/i);
    client.notify("notifications/initialized", {});

    const skillRes = await client.request("resources/read", { uri: "emd://skill/event-modeling" });
    assert.match(skillRes.result.contents[0].text, /transaction log/i);

    const listed = await client.request("tools/list", {});
    const toolNames = listed.result.tools.map((t) => t.name);
    for (const expected of [
      "get_ast",
      "get_board_html",
      "list_workflows",
      "list_slices",
      "list_users",
      "list_services",
      "list_cards",
      "list_joins",
      "get_property_flow",
      "get_view_prefs",
      "get_hover_lock",
      "analyze_board",
      "export_ast",
      "set_view_prefs",
      "set_hover_lock",
      "focus_locked_instance",
      "open_rmo_replayer",
      "seek_rmo_replayer",
      "scroll_connector_end",
      "compile_emd",
      "edit_set_board_title",
      "edit_add_workflow",
      "edit_rename_workflow",
      "edit_add_user",
      "edit_add_service",
      "edit_rename_lane",
      "edit_add_slice",
      "edit_remove_slice",
      "edit_add_card",
      "edit_update_card",
      "edit_remove_card",
      "edit_add_join",
      "edit_set_joins",
      "edit_add_map",
      "list_boards",
      "select_board",
      "list_events",
      "list_branches",
      "seek_history",
      "fork_branch",
      "switch_branch",
      "undo",
      "redo",
      "add_command_slice",
      "add_read_model_slice",
      "add_processor_unit",
    ]) {
      assert.ok(toolNames.includes(expected), `Missing tool: ${expected}`);
    }
    assert.ok(!toolNames.includes("export_diagram"), "MCP should not depend on or expose export_diagram");

    const ch01Path = path.join(repoRoot, "projects", "illustrations", "chapter01.emd.html");
    const wflRes = await client.request("tools/call", {
      name: "list_workflows",
      arguments: { filePath: ch01Path },
    });
    const wfls = JSON.parse(wflRes.result.content[0].text);
    assert.equal(wfls.length, 1);
    assert.equal(wfls[0].goal, "Finish a todo");

    const joinsRes = await client.request("tools/call", {
      name: "list_joins",
      arguments: { filePath: ch01Path },
    });
    const joins = JSON.parse(joinsRes.result.content[0].text);
    assert.equal(joins.length, 5);

    const flowRes = await client.request("tools/call", {
      name: "get_property_flow",
      arguments: { filePath: ch01Path, prop: "todoId" },
    });
    const flow = JSON.parse(flowRes.result.content[0].text);
    assert.ok(flow.nodes.length >= 4);
    assert.ok(flow.edges.length >= 3);

    const unconfPath = path.join(
      repoRoot,
      "projects",
      "unconference-organizer",
      "unconference-organizer.emd.html"
    );
    const slicesRes = await client.request("tools/call", {
      name: "list_slices",
      arguments: { filePath: unconfPath },
    });
    const slices = JSON.parse(slicesRes.result.content[0].text);
    assert.equal(slices.length, 72);

    const analyzeOffline = await client.request("tools/call", {
      name: "analyze_board",
      arguments: { filePath: ch01Path },
    });
    const analyzeReport = JSON.parse(analyzeOffline.result.content[0].text);
    assert.ok(Array.isArray(analyzeReport.issues));
    assert.ok(typeof analyzeReport.issueCount === "number");

    const astRes = await client.request("tools/call", {
      name: "get_ast",
      arguments: { filePath: unconfPath },
    });
    assert.match(astRes.result.content[0].text, /# EMD: Unconference organizer/);

    const compileRes = await client.request("tools/call", {
      name: "compile_emd",
      arguments: {
        emdPath: path.join(repoRoot, "projects", "illustrations", "EMD.md"),
      },
    });
    assert.match(compileRes.result.content[0].text, /<main class="emd" style="--slices: 5"/);

    // Cross-service 2-slice PRO unit: RMO TODO -> PRO -> COM -> EVT across Billing -> Fulfillment
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "emd-mcp-pro-"));
    try {
      const proHtmlPath = path.join(tmpDir, "pro-cross-svc.emd.html");
      const proMd = [
        "# EMD: PRO Cross-Service",
        "",
        "**USRs:** System (Automation)",
        "**SVCs:** Billing, Fulfillment",
        "",
        "**WFLs:**",
        "- WFL1 Cross-service dispatch: SLC1-SLC3",
        "",
        "**Arrows between SLCs:**",
        "- EVT Order Paid (SLC1) → RMO Pending Shipments (SLC2)",
        "",
        "**Diagram:**",
        "",
        "| | SLC1 | SLC2 | SLC3 |",
        "|---|---|---|---|",
        "| **WFL** | WFL1 Cross-service dispatch | WFL1 | WFL1 |",
        "| **UBA: System (Automation)** | | PRO Auto Dispatch | PRO Auto Dispatch |",
        "| **MBA** | COM Pay Order | RMO Pending Shipments | COM Dispatch Order |",
        "| **LBA: Billing** | EVT Order Paid | | |",
        "| **LBA: Fulfillment** | | | EVT Shipment Dispatched |",
        "",
        "**Properties:**",
        "",
        "**SLC1 (COM slice)**",
        "- COM Pay Order: orderId = O-1",
        "- EVT Order Paid (Billing): orderId = O-1",
        "",
        "**SLC2 (RMO slice)**",
        "- RMO Pending Shipments (Billing): orderId = O-1",
        "",
        "**SLC3 (COM slice)**",
        "- COM Dispatch Order: orderId = O-1",
        "- EVT Shipment Dispatched (Fulfillment): orderId = O-1",
      ].join("\n");
      const proCompile = await client.request("tools/call", {
        name: "compile_emd",
        arguments: { emdMarkdown: proMd, outputPath: proHtmlPath },
      });
      assert.equal(JSON.parse(proCompile.result.content[0].text).ok, true);
      const compiledHtml = fs.readFileSync(proHtmlPath, "utf8");
      assert.match(compiledHtml, /pro-dock-left/);
      assert.match(compiledHtml, /pro-dock-right/);

      const cardsRes = await client.request("tools/call", {
        name: "list_cards",
        arguments: { filePath: proHtmlPath },
      });
      const cards = JSON.parse(cardsRes.result.content[0].text);
      const proCards = cards.filter((c) => c.kind === "PRO");
      assert.equal(proCards.length, 2);
      assert.ok(cards.some((c) => c.kind === "EVT" && c.lane === "fulfillment"));

      const proFlowRes = await client.request("tools/call", {
        name: "get_property_flow",
        arguments: { filePath: proHtmlPath, prop: "orderId" },
      });
      const proFlow = JSON.parse(proFlowRes.result.content[0].text);
      assert.ok(proFlow.nodes.some((n) => n.kind === "RMO"));
      assert.ok(proFlow.nodes.some((n) => n.kind === "COM"));
      assert.ok(proFlow.nodes.some((n) => n.kind === "EVT" && n.title === "Shipment Dispatched"));
      assert.ok(proFlow.edges.length >= 2);

      const proAnalyze = await client.request("tools/call", {
        name: "analyze_board",
        arguments: { filePath: proHtmlPath },
      });
      const proReport = JSON.parse(proAnalyze.result.content[0].text);
      assert.equal(proReport.ok, true);
      assert.equal(proReport.issueCount, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  } finally {
    await client.close();
  }
});

test("WS bridge dispatches live board RPC actions and reports end-to-end", async () => {
  const bridge = createWsBridge({ port: 0 });
  const { host, port } = await bridge.start();
  let ws;
  try {
    ws = new WebSocket(`ws://${host}:${port}/ws`);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", reject, { once: true });
    });

    ws.send(JSON.stringify({ type: "hello", title: "Live Test Board", url: "http://local/test" }));

    let prefs = { scale: 1, fade: 0.2, tile: 16 };
    let lock = null;
    let replay = { open: false, cardId: null, step: -1, total: 0 };
    let liveTitle = "Live Test Board";

    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      let result = null;
      if (msg.method === "set_view_prefs") {
        prefs = { ...prefs, ...msg.params };
        result = prefs;
      } else if (msg.method === "get_view_prefs") {
        result = prefs;
      } else if (msg.method === "set_hover_lock") {
        lock = msg.params.clear
          ? null
          : { locked: true, label: msg.params.cardId, index: 0, count: 2 };
        result = lock;
      } else if (msg.method === "get_hover_lock") {
        result = lock;
      } else if (msg.method === "focus_locked_instance") {
        if (lock) lock.index = (lock.index + (msg.params.dir || 1) + lock.count) % lock.count;
        result = lock;
      } else if (msg.method === "open_rmo_replayer") {
        replay = { open: true, cardId: msg.params.cardId, step: 0, total: 5 };
        result = replay;
      } else if (msg.method === "seek_rmo_replayer") {
        replay = { ...replay, step: msg.params.step };
        result = replay;
      } else if (msg.method === "scroll_connector_end") {
        result = { scrolled: true, cardId: msg.params.cardId };
      } else if (msg.method === "edit_set_board_title") {
        liveTitle = msg.params.title;
        result = { title: liveTitle };
      } else if (msg.method === "edit_update_card") {
        result = { cardId: msg.params.cardId, updatedEvents: 2 };
      } else if (msg.method === "analyze_board") {
        result = { ok: true, issueCount: 0, issues: [] };
      }
      ws.send(JSON.stringify({ id: msg.id, result }));
    });

    // Wait briefly for hello to register
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(bridge.clientCount(), 1);

    const updated = await bridge.call("set_view_prefs", { scale: 1.5, tile: 12 });
    assert.equal(updated.scale, 1.5);
    assert.equal((await bridge.call("get_view_prefs")).tile, 12);

    const locked = await bridge.call("set_hover_lock", { cardId: "rmo-open-todos" });
    assert.equal(locked.locked, true);
    assert.equal((await bridge.call("focus_locked_instance", { dir: 1 })).index, 1);
    assert.equal(await bridge.call("set_hover_lock", { clear: true }), null);

    const rep = await bridge.call("open_rmo_replayer", { cardId: "rmo-agenda" });
    assert.equal(rep.open, true);
    assert.equal((await bridge.call("seek_rmo_replayer", { step: 3 })).step, 3);

    const scr = await bridge.call("scroll_connector_end", { cardId: "evt-1" });
    assert.equal(scr.scrolled, true);

    const renamed = await bridge.call("edit_set_board_title", { title: "Hermes Live EMD" });
    assert.equal(renamed.title, "Hermes Live EMD");
    const updatedCard = await bridge.call("edit_update_card", {
      cardId: "evt-1",
      title: "Payment Captured",
      props: [{ name: "amount", value: "$5" }],
    });
    assert.equal(updatedCard.cardId, "evt-1");
    const analyzed = await bridge.call("analyze_board", {});
    assert.equal(analyzed.ok, true);
  } finally {
    if (ws && ws.readyState === WebSocket.OPEN) ws.close();
    await bridge.close();
  }
});

test("MCP tools/list gates edit_* and analyze_board on optional live capabilities", async () => {
  const wsPort = 14891 + Math.floor(Math.random() * 500);
  const client = startMcpClient({ EMD_MCP_NO_BRIDGE: "0", EMD_MCP_PORT: String(wsPort) });
  let ws;
  let registeredPlugin = null;
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for WS bridge bind")), 5000);
      client.proc.stderr.on("data", (chunk) => {
        if (String(chunk).includes(`:${wsPort}`)) {
          clearTimeout(timer);
          resolve();
        }
      });
    });

    const init = await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "cap-test", version: "1.0.0" },
    });
    assert.equal(init.result.capabilities.tools.listChanged, true);
    client.notify("notifications/initialized", {});

    ws = new WebSocket(`ws://127.0.0.1:${wsPort}/ws`);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", reject, { once: true });
    });

    // Connect with edit and analyzer disabled
    ws.send(
      JSON.stringify({
        type: "hello",
        title: "Cap Board",
        capabilities: { edit: false, analyzer: false, ai: true },
      })
    );
    await new Promise((r) => setTimeout(r, 80));

    let listRes = await client.request("tools/list", {});
    let names = listRes.result.tools.map((t) => t.name);
    assert.ok(names.includes("get_ast"));
    assert.ok(!names.includes("edit_add_slice"), "edit_* must be hidden when edit is disabled");
    assert.ok(!names.includes("analyze_board"), "analyze_board must be hidden when analyzer is disabled");
    assert.ok(!names.includes("export_diagram"), "export_diagram must not be present");

    // Attempting disabled edit or analyzer call fails cleanly
    const blockedEdit = await client.request("tools/call", {
      name: "edit_set_board_title",
      arguments: { title: "Should Fail" },
    });
    assert.equal(blockedEdit.result.isError, true);

    // Enable analyzer only
    const beforeNotes = client.notifications.length;
    ws.send(
      JSON.stringify({
        type: "capabilities",
        capabilities: { edit: false, analyzer: true, ai: true },
      })
    );
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(
      client.notifications.slice(beforeNotes).some((n) => n.method === "notifications/tools/list_changed"),
      "expected tools/list_changed notification"
    );

    listRes = await client.request("tools/list", {});
    names = listRes.result.tools.map((t) => t.name);
    assert.ok(names.includes("analyze_board"));
    assert.ok(!names.includes("edit_add_slice"));

    // Enable edit too
    ws.send(
      JSON.stringify({
        type: "capabilities",
        capabilities: { edit: true, analyzer: true, ai: true },
      })
    );
    await new Promise((r) => setTimeout(r, 80));
    listRes = await client.request("tools/list", {});
    names = listRes.result.tools.map((t) => t.name);
    assert.ok(names.includes("edit_add_slice"));
    assert.ok(names.includes("analyze_board"));
    assert.ok(names.includes("add_command_slice"));
  } finally {
    if (ws && ws.readyState === WebSocket.OPEN) ws.close();
    await client.close();
  }
});

test("Per-EMD process supports Streamable HTTP /mcp, multi-board routing, resources/prompts, and session fallback", async () => {
  const sessDir = fs.mkdtempSync(path.join(os.tmpdir(), "emd-mcp-sessions-"));
  const portA = 15200 + Math.floor(Math.random() * 500);
  const procA = startMcpClient(
    { EMD_MCP_NO_BRIDGE: "0", EMD_MCP_SESSIONS_DIR: sessDir },
    ["--port", String(portA), "--project", "alpha", "--token", "secret-123"]
  );
  let ws1;
  let ws2;
  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("Timed out waiting for procA")), 5000);
      procA.proc.stderr.on("data", (d) => {
        if (String(d).includes(`:${portA}`)) {
          clearTimeout(t);
          resolve();
        }
      });
    });

    // Session file written for procA
    const files = fs.readdirSync(sessDir);
    assert.equal(files.length, 1);
    const sessJson = JSON.parse(fs.readFileSync(path.join(sessDir, files[0]), "utf8"));
    assert.equal(sessJson.project, "alpha");
    assert.equal(sessJson.requiresToken, true);
    assert.equal(sessJson.httpMcpUrl, `http://127.0.0.1:${portA}/mcp`);

    // Connect two boards (HTML + Rust desktop) with pairing token
    ws1 = new WebSocket(`ws://127.0.0.1:${portA}/ws?token=secret-123`);
    ws2 = new WebSocket(`ws://127.0.0.1:${portA}/ws?token=secret-123`);
    await Promise.all([
      new Promise((r, rej) => {
        ws1.addEventListener("open", r, { once: true });
        ws1.addEventListener("error", rej, { once: true });
      }),
      new Promise((r, rej) => {
        ws2.addEventListener("open", r, { once: true });
        ws2.addEventListener("error", rej, { once: true });
      }),
    ]);

    ws1.send(JSON.stringify({ type: "hello", title: "Alpha Browser", client: "browser", capabilities: { edit: true, analyzer: true } }));
    ws2.send(JSON.stringify({ type: "hello", title: "Alpha Desktop", client: "emd-desktop", capabilities: { edit: true, analyzer: true } }));

    ws1.addEventListener("message", (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.id != null) ws1.send(JSON.stringify({ id: m.id, result: { from: "browser", method: m.method } }));
    });
    ws2.addEventListener("message", (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.id != null) ws2.send(JSON.stringify({ id: m.id, result: { from: "desktop", method: m.method } }));
    });
    await new Promise((r) => setTimeout(r, 80));

    // Streamable HTTP /mcp without token must return 403
    const unauth = await fetch(`http://127.0.0.1:${portA}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    assert.equal(unauth.status, 403);

    // Streamable HTTP /mcp with token works end-to-end
    const postMcp = async (method, params) => {
      const r = await fetch(`http://127.0.0.1:${portA}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer secret-123",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 99, method, params }),
      });
      assert.equal(r.status, 200);
      return r.json();
    };

    const boardsRes = await postMcp("tools/call", { name: "list_boards", arguments: {} });
    const boards = JSON.parse(boardsRes.result.content[0].text);
    assert.equal(boards.length, 2);
    const browserBoard = boards.find((b) => b.client === "browser");
    const desktopBoard = boards.find((b) => b.client === "emd-desktop");
    assert.ok(browserBoard && desktopBoard);

    // Target explicit boardId for Browser vs Desktop
    const rBrowser = await postMcp("tools/call", {
      name: "list_branches",
      arguments: { boardId: browserBoard.boardId },
    });
    assert.equal(JSON.parse(rBrowser.result.content[0].text).from, "browser");

    // Select desktopBoard as default and call without boardId
    await postMcp("tools/call", {
      name: "select_board",
      arguments: { boardId: desktopBoard.boardId },
    });
    const rDesktop = await postMcp("tools/call", {
      name: "add_command_slice",
      arguments: { commandTitle: "Pay Fee" },
    });
    assert.equal(JSON.parse(rDesktop.result.content[0].text).from, "desktop");

    // Resources & Prompts over Streamable HTTP
    const resList = await postMcp("resources/list", {});
    assert.ok(resList.result.resources.some((r) => r.uri === "emd://rules/event-modeling"));
    const rulesRead = await postMcp("resources/read", { uri: "emd://rules/event-modeling" });
    assert.ok(rulesRead.result.contents[0].text.length > 20);

    const promptList = await postMcp("prompts/list", {});
    assert.ok(promptList.result.prompts.some((p) => p.name === "audit-information-correctness"));
    const promptGet = await postMcp("prompts/get", { name: "design-cross-service-processor", arguments: { fromService: "Billing", toService: "Shipping" } });
    assert.match(promptGet.result.messages[0].content.text, /Billing/);
  } finally {
    if (ws1 && ws1.readyState === WebSocket.OPEN) ws1.close();
    if (ws2 && ws2.readyState === WebSocket.OPEN) ws2.close();
    await procA.close();
    // Verify session file cleanup ran on close
    assert.equal(fs.readdirSync(sessDir).length, 0);
    fs.rmSync(sessDir, { recursive: true, force: true });
  }
});

test("E2E Todo App workflow via create_board, live module.js macros, strict validation, analyze_board (0 issues), and save_board", async () => {
  const builder = require(path.join(repoRoot, "diagram", "builder.js"));
  const analyzerCore = require(path.join(repoRoot, "modules", "analyzer", "core.js"));
  const moduleSrc = fs.readFileSync(path.join(__dirname, "module.js"), "utf8");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "emd-mcp-e2e-"));
  const boardFile = path.join(tmpDir, "todo-model.emd.html");
  const savedFile = path.join(tmpDir, "todo-saved.emd.html");
  const wsPort = 15800 + Math.floor(Math.random() * 400);
  const client = startMcpClient({ EMD_MCP_NO_BRIDGE: "0", EMD_MCP_PORT: String(wsPort) });
  let ws;
  let registeredPlugin = null;
  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("Timed out waiting for E2E WS bridge")), 5000);
      client.proc.stderr.on("data", (d) => {
        if (String(d).includes(`:${wsPort}`)) {
          clearTimeout(t);
          resolve();
        }
      });
    });

    await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "e2e-todo", version: "1.0.0" },
    });
    client.notify("notifications/initialized", {});

    // 1. Create pure-events board via create_board
    const created = await client.request("tools/call", {
      name: "create_board",
      arguments: {
        filePath: boardFile,
        title: "Todo App",
        users: ["Owner"],
        services: ["Todos"],
      },
    });
    const createdJson = JSON.parse(created.result.content[0].text);
    assert.equal(createdJson.ok, true);
    assert.equal(createdJson.pureEvents, true);
    const createdHtml = fs.readFileSync(boardFile, "utf8");
    const mSeed = createdHtml.match(/<script[^>]*id=["']emd-events["'][^>]*>([\s\S]*?)<\/script>/i);
    assert.ok(mSeed, "create_board must embed #emd-events");
    const seedEvents = JSON.parse(mSeed[1]);

    // Also verify compile_emd({ embedEvents: true }) embeds #emd-events
    const compWithEvents = await client.request("tools/call", {
      name: "compile_emd",
      arguments: { emdMarkdown: "# EMD: Quick\n\n**WFLs:**\n- WFL1 Go: SLC1.1–SLC1.1\n", embedEvents: true },
    });
    assert.match(compWithEvents.result.content[0].text, /id="emd-events"/);

    // 2. Boot real modules/mcp/module.js in a headless DOM/runtime sandbox backed by builder.js + analyzer/core.js
    const usedIds = (st) => new Set(Object.keys(st.cardsById || {}));
    const head = { id: "main", name: "main", events: seedEvents.slice() };
    const currentHtml = () => {
      const st = builder.projectEvents(head.events.slice(0, edit.session.cursor));
      const inner = builder.renderStateToBoardHtml(st);
      return `<!DOCTYPE html><html><head><title>${st.title}</title></head><body>${inner}</body></html>`;
    };
    const listeners = new Map();
    const edit = {
      session: { board: {}, root: { dataset: {} }, cursor: head.events.length, history: { headId: "main", heads: [head] } },
      rebindRoot() {},
      canUsePureEvents() {
        return true;
      },
      currentHead() {
        return head;
      },
      appendEvents(evs) {
        head.events.push(...evs);
        edit.session.cursor = head.events.length;
      },
      placeOverlays() {},
      afterPaint() {},
      sliceCount() {
        return builder.projectEvents(head.events.slice(0, edit.session.cursor)).slices;
      },
      uniqueId(_board, kind, title) {
        const st = builder.projectEvents(head.events.slice(0, edit.session.cursor));
        const existing = usedIds(st);
        const base = `${kind}-${builder.kebab(title)}`;
        if (!existing.has(base)) return base;
        let n = 2;
        while (existing.has(`${base}-${n}`)) n += 1;
        return `${base}-${n}`;
      },
    };
    const sandbox = {
      console,
      URL,
      URLSearchParams,
      CustomEvent: class CustomEvent {
        constructor(type) {
          this.type = type;
        }
      },
      location: { href: "http://local/todo-model.emd.html", search: `?mcp=ws://127.0.0.1:${wsPort}/ws` },
      localStorage: { getItem: () => null },
      document: {
        title: "Todo App",
        querySelector: () => null,
        getElementById: (id) => {
          const st = builder.projectEvents(head.events.slice(0, edit.session.cursor));
          return st.cardsById[id] ? { id } : null;
        },
      },
      WebSocket: class HarnessWs {
        constructor(url) {
          this.readyState = 0;
          ws = new WebSocket(url);
          ws.addEventListener("open", () => {
            this.readyState = 1;
            this.emit("open", {});
          });
          ws.addEventListener("message", (ev) => this.emit("message", { data: ev.data }));
          ws.addEventListener("close", () => {
            this.readyState = 3;
            this.emit("close", {});
          });
        }
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type).push(fn);
        }
        emit(type, ev) {
          for (const fn of listeners.get(type) || []) fn(ev);
        }
        send(data) {
          ws.send(data);
        }
        close() {
          ws.close();
        }
      },
      setTimeout,
      clearTimeout,
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {},
      emdBuilder: builder,
      emdEdit: edit,
      emdAnalyzer: {
        analyze() {
          const st = builder.projectEvents(head.events.slice(0, edit.session.cursor));
          return analyzerCore.analyzeState(analyzerCore.stateToAnalyzerInput(st));
        },
      },
      emdModules: {
        // Intentionally leave visual "edit" UI module disabled — MCP must work cleanly without edit clutter.
        isEnabled: (id) => id === "analyzer",
        register: (p) => {
          registeredPlugin = p;
        },
      },
      emd: {
        getAst: () => getAst(currentHtml()),
        getBoardHtml: () => getBoardHtml(currentHtml()),
        exportAst: () => getAst(currentHtml()),
        listWorkflows: () => listWorkflows(currentHtml()),
        listSlices: () => listSlices(currentHtml()),
        listUsers: () => listUsers(currentHtml()),
        listServices: () => listServices(currentHtml()),
        listCards: (f) => listCards(currentHtml(), f),
        listJoins: () => listJoins(currentHtml()),
        getPropertyFlow: (f) => getPropertyFlow(currentHtml(), f),
      },
    };
    sandbox.window = sandbox;
    sandbox.WebSocket.OPEN = 1;
    vm.runInNewContext(moduleSrc, sandbox);
    assert.ok(registeredPlugin && typeof registeredPlugin.install === "function");
    registeredPlugin.install();
    await new Promise((r) => setTimeout(r, 80));

    // Verify tool description for edit_remove_card specifies cardId
    const toolsList = await client.request("tools/list", {});
    const rmCardDef = toolsList.result.tools.find((t) => t.name === "edit_remove_card");
    assert.match(rmCardDef.description, /cardId/);

    const callTool = async (toolName, toolArgs) => {
      const r = await client.request("tools/call", { name: toolName, arguments: toolArgs });
      return { isError: !!r.result.isError, text: r.result.content[0].text, json: !r.result.isError ? JSON.parse(r.result.content[0].text) : null };
    };

    // 3. Create 4 workflows upfront (exact Hermes sequence that previously broke!)
    const goals = ["Add a todo", "Finish a todo", "Reopen a todo", "Delete a todo"];
    for (let i = 0; i < goals.length; i += 1) {
      const w = await callTool("edit_add_workflow", { goal: goals[i] });
      assert.equal(w.json.wflIndex, i);
    }
    // Q20: Seeded/empty workflows are visible immediately before slice 1 exists
    const seededWfls = await callTool("list_workflows", {});
    assert.equal(seededWfls.json.length, 4);
    assert.deepEqual(seededWfls.json.map((w) => w.goal), goals);

    // Offline seeded create_board Q20 check
    const seededBoardFile = path.join(tmpDir, "seeded.emd.html");
    await callTool("create_board", {
      filePath: seededBoardFile,
      title: "Seeded Check",
      users: ["Admin"],
      services: ["Auth"],
      workflows: ["Onboard"],
    });
    const offSeedWfl = await callTool("list_workflows", { filePath: seededBoardFile });
    const offSeedUsr = await callTool("list_users", { filePath: seededBoardFile });
    const offSeedSvc = await callTool("list_services", { filePath: seededBoardFile });
    assert.equal(offSeedWfl.json.length, 1);
    assert.equal(offSeedWfl.json[0].goal, "Onboard");
    assert.equal(offSeedUsr.json.length, 1);
    assert.equal(offSeedSvc.json.length, 1);

    // WFL 0: Add a todo
    const c1 = await callTool("add_command_slice", {
      wflIndex: 0,
      userLane: "owner",
      serviceLane: "todos",
      screenTitle: "Todo List",
      commandTitle: "Add Todo",
      eventTitle: "Todo Added",
      props: [
        { name: "todoId", value: "T-1" },
        { name: "title", value: "Buy milk" },
      ],
      screenFields: [
        { name: "todoId", value: "T-1" },
        { name: "title", value: "Buy milk" },
      ],
      gwt: [{ given: [], when: { title: "Add Todo", props: [{ name: "title", value: "Buy milk" }] }, then: { title: "Todo Added" } }],
    });
    assert.equal(c1.json.slc, 1);
    assert.equal(c1.json.slcLabel, "1.1");
    const r1 = await callTool("add_read_model_slice", {
      wflIndex: 0,
      userLane: "owner",
      screenTitle: "Todo List",
      rmoTitle: "Open Todos",
      sourceEventIds: [c1.json.evtId],
      props: [
        { name: "todoId", value: "T-1" },
        { name: "title", value: "Buy milk" },
      ],
    });
    assert.equal(r1.json.slc, 2);
    assert.equal(r1.json.slcLabel, "1.2");

    // WFL 1: Finish a todo
    const c2 = await callTool("add_command_slice", {
      wflIndex: 1,
      userLane: "owner",
      serviceLane: "todos",
      screenTitle: "Todo List",
      commandTitle: "Complete Todo",
      eventTitle: "Todo Completed",
      props: [{ name: "todoId", value: "T-1" }],
      screenFields: [{ name: "todoId", value: "T-1" }],
    });
    assert.equal(c2.json.slc, 3);
    assert.equal(c2.json.slcLabel, "2.1");
    const r2 = await callTool("add_read_model_slice", {
      wflIndex: 1,
      userLane: "owner",
      screenTitle: "Todo List",
      rmoTitle: "Done Todos",
      sourceEventIds: [c1.json.evtId, c2.json.evtId],
      props: [
        { name: "todoId", value: "T-1" },
        { name: "title", value: "Buy milk" },
      ],
    });
    assert.equal(r2.json.slc, 4);
    assert.equal(r2.json.slcLabel, "2.2");

    // WFL 2: Reopen a todo
    const c3 = await callTool("add_command_slice", {
      wflIndex: 2,
      userLane: "owner",
      serviceLane: "todos",
      screenTitle: "Todo List",
      commandTitle: "Reopen Todo",
      eventTitle: "Todo Reopened",
      props: [{ name: "todoId", value: "T-1" }],
      screenFields: [{ name: "todoId", value: "T-1" }],
    });
    assert.equal(c3.json.slc, 5);
    assert.equal(c3.json.slcLabel, "3.1");
    const r3 = await callTool("add_read_model_slice", {
      wflIndex: 2,
      userLane: "owner",
      screenTitle: "Todo List",
      rmoTitle: "Open Todos",
      sourceEventIds: [c1.json.evtId, c2.json.evtId, c3.json.evtId],
      props: [
        { name: "todoId", value: "T-1" },
        { name: "title", value: "Buy milk" },
      ],
    });
    assert.equal(r3.json.slc, 6);
    assert.equal(r3.json.slcLabel, "3.2");

    // WFL 3: Delete a todo
    const c4 = await callTool("add_command_slice", {
      wflIndex: 3,
      userLane: "owner",
      serviceLane: "todos",
      screenTitle: "Todo List",
      commandTitle: "Delete Todo",
      eventTitle: "Todo Deleted",
      props: [{ name: "todoId", value: "T-1" }],
      screenFields: [{ name: "todoId", value: "T-1" }],
    });
    assert.equal(c4.json.slc, 7);
    assert.equal(c4.json.slcLabel, "4.1");
    const r4 = await callTool("add_read_model_slice", {
      wflIndex: 3,
      userLane: "owner",
      screenTitle: "Todo List",
      rmoTitle: "Open Todos",
      sourceEventIds: [c1.json.evtId, c4.json.evtId],
      props: [{ name: "todoId", value: "T-1" }],
    });
    assert.equal(r4.json.slc, 8);
    assert.equal(r4.json.slcLabel, "4.2");

    // Verify reads with waitForCursor
    const wflRes = await callTool("list_workflows", { waitForCursor: r4.json.appliedCursor });
    assert.equal(wflRes.json.length, 4);
    assert.deepEqual(
      wflRes.json.map((w) => `${w.startLabel}-${w.endLabel}`),
      ["1.1-1.2", "2.1-2.2", "3.1-3.2", "4.1-4.2"]
    );

    const joinsRes = await callTool("list_joins", { waitForCursor: r4.json.appliedCursor });
    assert.equal(joinsRes.json.length, 8);
    for (const j of joinsRes.json) {
      assert.equal(j.band, "lower", `Expected canonical lower (evt->rmo) join, got ${j.band}`);
      assert.ok(j.fromId.startsWith("evt-"), `Expected EVT source, got ${j.fromId}`);
      assert.ok(j.toId.startsWith("rmo-"), `Expected RMO target, got ${j.toId}`);
      assert.ok(j.fromSlc < j.toSlc, "Join must flow strictly left -> right");
    }

    // Zero Information Correctness issues!
    const icRes = await callTool("analyze_board", { waitForCursor: r4.json.appliedCursor });
    assert.equal(icRes.json.issueCount, 0, JSON.stringify(icRes.json.issues, null, 2));

    // Attach GWT timeline to existing slice via edit_add_gwt (Q17) & verify RMO SCR label node in get_ast (Q9)
    const r5Label = await callTool("edit_add_card", { slc: 1, kind: "err", title: "Invalid Title" });
    assert.ok(r5Label.json.appliedCursor);
    const badScrProps = await callTool("edit_add_card", {
      slc: 2,
      kind: "scr",
      title: "Bad SCR",
      props: [{ name: "title", value: "Buy milk" }],
    });
    assert.equal(badScrProps.isError, true, "Q8: SCR card with props must error cleanly");
    assert.match(badScrProps.text, /wireframe/i);

    const gwtRes = await callTool("edit_add_gwt", {
      slc: 2,
      gwt: [{ given: "Todo Added", when: "Load Open Todos", then: { title: "Open Todos Listed" } }],
    });
    assert.equal(gwtRes.json.slc, 2);
    assert.equal(gwtRes.json.cardCount, 3);

    const astRes = await client.request("tools/call", { name: "get_ast", arguments: { waitForCursor: gwtRes.json.appliedCursor } });
    assert.match(astRes.result.content[0].text, /SLC1\.1/);
    assert.match(astRes.result.content[0].text, /SLC4\.2/);
    assert.match(astRes.result.content[0].text, /GWT timeline/);
    assert.match(astRes.result.content[0].text, /SCR Todo List/);

    // 4. Negative strict validation checks
    const badWfl = await callTool("add_command_slice", { wflIndex: 99, commandTitle: "Bad" });
    assert.equal(badWfl.isError, true);
    assert.match(badWfl.text, /out of range/i);

    const badWithinJoin = await callTool("edit_add_join", { fromId: c1.json.scrId, toId: c1.json.comId });
    assert.equal(badWithinJoin.isError, true);
    assert.match(badWithinJoin.text, /EVT->RMO/i);

    const badSameSliceJoin = await callTool("edit_add_join", { fromId: r1.json.rmoId, toId: r1.json.scrId });
    assert.equal(badSameSliceJoin.isError, true);

    const badBackwardJoin = await callTool("edit_add_join", { fromId: c2.json.evtId, toId: r1.json.rmoId });
    assert.equal(badBackwardJoin.isError, true);
    assert.match(badBackwardJoin.text, /left -> right/i);

    const badOccupiedStrict = await callTool("add_read_model_slice", { wflIndex: 0, at: 1, strict: true, rmoTitle: "Collide" });
    assert.equal(badOccupiedStrict.isError, true);
    assert.match(badOccupiedStrict.text, /occupied/i);

    await callTool("edit_add_service", { name: "Billing" });
    const cBill = await callTool("add_command_slice", {
      wflIndex: 0,
      serviceLane: "billing",
      commandTitle: "Bill Owner",
      eventTitle: "Owner Billed",
      props: [{ name: "fee", value: "$1" }],
      screenFields: [{ name: "fee", value: "$1" }],
    });
    const badMultiSvc = await callTool("edit_add_join", { fromId: cBill.json.evtId, toId: r2.json.rmoId });
    assert.equal(badMultiSvc.isError, true);
    assert.match(badMultiSvc.text, /one SVC/i);

    // Q19: Multiple scenario objects in gwt[] produce separate timelines
    const multiGwt = await callTool("edit_add_gwt", {
      slc: 1,
      gwt: [
        { given: "User Ready", when: "Add Todo", then: "Todo Added" },
        { given: "User Ready", when: "Add Blank Todo", then: { kind: "err", title: "Title Required" } },
        { given: "Limit Reached", when: "Add Todo", then: { kind: "err", title: "Too Many Todos" } },
      ],
    });
    assert.equal(multiGwt.json.timelineCount, 3);
    assert.equal(multiGwt.json.cardCount, 9);
    assert.ok(multiGwt.json.appliedCursor);

    // Q25: comProps vs evtProps keeps transient/secret inputs off persisted EVTs
    const cAuth = await callTool("add_command_slice", {
      wflIndex: 0,
      userLane: "owner",
      serviceLane: "billing",
      commandTitle: "Authenticate Billing",
      eventTitle: "Billing Authenticated",
      comProps: [
        { name: "accountId", value: "AC-1" },
        { name: "password", value: "super-secret" },
      ],
      evtProps: [{ name: "accountId", value: "AC-1" }],
      screenFields: [
        { name: "accountId", value: "AC-1" },
        { name: "password", value: "super-secret" },
      ],
    });
    assert.ok(cAuth.json.appliedCursor);
    const cardsAuth = await callTool("list_cards", { slc: cAuth.json.slc, waitForCursor: cAuth.json.appliedCursor });
    const comAuth = cardsAuth.json.find((c) => c.id === cAuth.json.comId);
    const evtAuth = cardsAuth.json.find((c) => c.id === cAuth.json.evtId);
    assert.ok(comAuth.props.some((pr) => pr.name === "password"), "COM should retain password");
    assert.ok(!evtAuth.props.some((pr) => pr.name === "password"), "EVT must never leak password");

    // 5. Save persisted pure-events board and verify offline inspect
    const saved = await callTool("save_board", { filePath: savedFile });
    assert.equal(saved.json.ok, true);
    assert.ok(saved.json.eventCount >= cAuth.json.appliedCursor);
    assert.match(saved.json.viewerUrl, /^https:\/\/eventmodeling\.ai\/emd\/#events-gz=/);
    const offlineCheck = await callTool("analyze_board", { filePath: savedFile });
    assert.equal(offlineCheck.json.issueCount, 0, JSON.stringify(offlineCheck.json.issues));
  } finally {
    if (registeredPlugin && typeof registeredPlugin.uninstall === "function") {
      registeredPlugin.uninstall();
    }
    if (ws && ws.readyState === WebSocket.OPEN) ws.close();
    await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Headless local event-sourced board flow records build log, catches 3NF EVT violation, forks history, and saves viewerUrl", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "emd-mcp-headless-"));
  const outHtml = path.join(tmpDir, "headless-todo.emd.html");
  const client = startMcpClient({ EMD_MCP_NO_BRIDGE: "1" });
  const callTool = async (name, args) => {
    const res = await client.request("tools/call", { name, arguments: args });
    const text = res.result && res.result.content && res.result.content[0] ? res.result.content[0].text : "";
    let json = null;
    try {
      json = JSON.parse(text);
    } catch (_) {}
    return { isError: !!res.result?.isError, text, json };
  };

  try {
    await client.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "headless", version: "1.0.0" } });
    client.notify("notifications/initialized", {});

    // compile_emd ALWAYS embeds #emd-events even without explicit flag
    const compiled = await callTool("compile_emd", {
      emdMarkdown: "# EMD: Quick\n\n**WFLs:**\n- WFL1 Go: SLC1.1–SLC1.1\n",
    });
    assert.match(compiled.text, /id="emd-events"/);

    const created = await callTool("create_board", {
      filePath: outHtml,
      title: "Headless Todos",
      users: ["Owner"],
      services: ["Todos"],
      workflows: ["Add", "Finish"],
    });
    assert.equal(created.json.ok, true);
    assert.ok(created.json.boardId.startsWith("local-"));
    assert.match(created.json.viewerUrl, /#events-gz=/);

    const c1 = await callTool("add_command_slice", {
      boardId: created.json.boardId,
      wflIndex: 0,
      commandTitle: "Add Todo",
      eventTitle: "Todo Added",
      props: [
        { name: "todoId", value: "T-1" },
        { name: "title", value: "Milk" },
      ],
      screenFields: [{ name: "title", value: "Milk" }],
    });
    assert.equal(c1.json.slc, 1);

    // Intentionally repeat 'title' onto Todo Completed (violates 3NF)
    const c2Bad = await callTool("add_command_slice", {
      boardId: created.json.boardId,
      wflIndex: 1,
      commandTitle: "Complete Todo",
      eventTitle: "Todo Completed",
      props: [
        { name: "todoId", value: "T-1" },
        { name: "title", value: "Milk" },
      ],
      screenFields: [{ name: "title", value: "Milk" }],
    });
    const badCheck = await callTool("analyze_board", { boardId: created.json.boardId });
    assert.ok(badCheck.json.issues.some((i) => i.kind === "redundant-evt-property"), "must flag redundant title on EVT");

    // Strip redundant prop on EVT so only decision (todoId) remains
    await callTool("edit_update_card", {
      boardId: created.json.boardId,
      cardId: c2Bad.json.evtId,
      props: [{ name: "todoId", value: "T-1" }],
    });
    const cleanCheck = await callTool("analyze_board", { boardId: created.json.boardId });
    assert.equal(cleanCheck.json.issueCount, 0, JSON.stringify(cleanCheck.json.issues));

    // Scrub history & fork cleanly
    const evsRes = await callTool("list_events", { boardId: created.json.boardId });
    assert.ok(evsRes.json.total >= 12);
    await callTool("seek_history", { boardId: created.json.boardId, cursor: created.json.cursor });
    const forked = await callTool("fork_branch", { boardId: created.json.boardId, name: "experiment" });
    assert.equal(forked.json.name, "experiment");
    await callTool("switch_branch", { boardId: created.json.boardId, headId: "main" });

    const saved = await callTool("save_board", { boardId: created.json.boardId, filePath: outHtml });
    assert.equal(saved.json.ok, true);
    assert.ok(saved.json.eventCount >= 12);
    assert.match(saved.json.viewerUrl, /^https:\/\/eventmodeling\.ai\/emd\/#events-gz=/);
    const savedHtml = fs.readFileSync(outHtml, "utf8");
    assert.match(savedHtml, /id="emd-events"/);
  } finally {
    await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("MCP search_board, edit_rename_event, and edit_rename_property with uniqueness guards", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "emd-rename-"));
  const outHtml = path.join(tmpDir, "rename.emd.html");
  const client = startMcpClient({ EMD_MCP_NO_BRIDGE: "1" });
  async function callTool(name, args) {
    const res = await client.request("tools/call", { name, arguments: args });
    assert.ok(!res.result.isError, `${name} failed: ${res.result.content[0].text}`);
    const text = res.result.content[0].text;
    try {
      return { text, json: JSON.parse(text) };
    } catch {
      return { text, json: null };
    }
  }
  try {
    await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "rename-test", version: "1.0.0" },
    });
    client.notify("notifications/initialized", {});

    const created = await callTool("create_board", {
      filePath: outHtml,
      title: "Rename Spec",
      users: ["Owner"],
      services: ["Todos", "Notes"],
      workflows: ["Create", "List", "Notes"],
    });
    const boardId = created.json.boardId;

    const c1 = await callTool("add_command_slice", {
      boardId,
      wflIndex: 0,
      commandTitle: "Add Todo",
      eventTitle: "Todo Added",
      props: [
        { name: "todoId", value: "T-1" },
        { name: "title", value: "Milk" },
      ],
      screenFields: [{ name: "title", value: "Milk" }],
    });
    const r1 = await callTool("add_read_model_slice", {
      boardId,
      wflIndex: 1,
      rmoTitle: "Open Todos",
      props: [
        { name: "todoId", value: "T-1" },
        { name: "title", value: "Milk" },
      ],
      sourceEventIds: [c1.json.evtId],
    });
    assert.ok(r1.json.rmoId);
    await callTool("edit_add_gwt", {
      boardId,
      slc: c1.json.slc,
      given: [],
      when: [{ kind: "COM", title: "Add Todo", props: [{ name: "todoId", value: "T-1" }] }],
      then: [{ kind: "EVT", title: "Todo Added", props: [{ name: "todoId", value: "T-1" }] }],
    });

    // Unrelated workflow/service slice reusing 'title' AND a different 'noteLabel'
    const c2 = await callTool("add_command_slice", {
      boardId,
      wflIndex: 2,
      service: "Notes",
      commandTitle: "Create Note",
      eventTitle: "Note Created",
      props: [
        { name: "noteId", value: "N-1" },
        { name: "sharedTag", value: "urgent" },
      ],
      screenFields: [
        { name: "noteId", value: "N-1" },
        { name: "sharedTag", value: "urgent" },
      ],
    });

    // 1. search_board on local board
    const sRes = await callTool("search_board", { boardId, query: "todoId" });
    assert.ok(sRes.json.count >= 3, `expected >= 3 hits for todoId, got ${sRes.json.count}`);

    // 2. Rename EVT title + verify in AST
    const evRen = await callTool("edit_rename_event", {
      boardId,
      cardId: c1.json.evtId,
      newTitle: "Task Added",
    });
    assert.equal(evRen.json.oldTitle, "Todo Added");
    assert.equal(evRen.json.newTitle, "Task Added");
    const ast1 = await callTool("get_ast", { boardId });
    assert.match(ast1.text, /EVT Task Added/);

    // 3. Unique property rename todoId -> taskId propagates across COM, EVT, RMO, GWT, with 0 analyzer issues
    const pRen = await callTool("edit_rename_property", {
      boardId,
      cardId: c1.json.evtId,
      oldName: "todoId",
      newName: "taskId",
    });
    assert.equal(pRen.json.propagated, true, JSON.stringify(pRen.json));
    const ast2 = await callTool("get_ast", { boardId });
    assert.match(ast2.text, /taskId/);
    assert.ok(!ast2.text.includes("todoId"), "todoId must be replaced across entire EMD");
    const checkClean = await callTool("analyze_board", { boardId });
    assert.equal(checkClean.json.issueCount, 0, JSON.stringify(checkClean.json.issues));

    // 4. Collision guard: renaming 'taskId' -> 'noteId' (already exists) stays local (propagated: false)
    const pCollide = await callTool("edit_rename_property", {
      boardId,
      cardId: c1.json.comId,
      oldName: "taskId",
      newName: "noteId",
    });
    assert.equal(pCollide.json.propagated, false);

    // 5. Rename event on Note + save + test offline search_board
    await callTool("save_board", { boardId, filePath: outHtml });
    const offSearch = await callTool("search_board", { filePath: outHtml, query: "Task Added" });
    assert.ok(offSearch.json.count >= 1, "offline search_board must find renamed EVT");

    // 6. Export live board & offline .emd.html / .emd.md to .pptx for Google Slides/Drawings
    const livePptx = path.join(tmpDir, "live.pptx");
    const liveExp = await callTool("export_pptx", { boardId, outputPath: livePptx });
    assert.equal(liveExp.json.ok, true);
    assert.equal(liveExp.json.outputPath, livePptx);
    assert.ok(liveExp.json.bytes > 2000 && liveExp.json.widthPx >= 640 && liveExp.json.heightPx >= 360);
    const liveBuf = fs.readFileSync(livePptx);
    assert.equal(liveBuf[0], 0x50);
    assert.equal(liveBuf[1], 0x4b);
    assert.ok(liveBuf.toString("utf8").includes("ppt/slides/slide1.xml"));

    const htmlPptx = path.join(tmpDir, "from-html.pptx");
    const htmlExp = await callTool("export_pptx", { filePath: outHtml, outputPath: htmlPptx });
    assert.equal(htmlExp.json.ok, true);
    assert.ok(fs.readFileSync(htmlPptx).toString("utf8").includes("Task Added"));

    const mdPptx = path.join(tmpDir, "unconf.pptx");
    const mdExp = await callTool("export_pptx", {
      filePath: path.join(repoRoot, "projects/unconference-organizer/EMD.md"),
      outputPath: mdPptx,
    });
    assert.equal(mdExp.json.ok, true);
    assert.ok(mdExp.json.bytes > 10000);

    // Offline .events.json export
    const evPath = path.join(tmpDir, "events.json");
    const expEvs = await callTool("export_events", { boardId });
    fs.writeFileSync(evPath, JSON.stringify(expEvs.json.events), "utf8");
    const jsonPptx = path.join(tmpDir, "from-events.pptx");
    const jsonExp = await callTool("export_pptx", { filePath: evPath, outputPath: jsonPptx });
    assert.equal(jsonExp.json.ok, true);
    assert.ok(fs.readFileSync(jsonPptx).toString("utf8").includes("ppt/slides/slide1.xml"));
    assert.ok(!fs.readFileSync(jsonPptx).toString("utf8").includes("<a:tbl"));

    // Confirm export_pptx is listed in tools/list with outputPath/filePath/boardId/waitForCursor
    const toolsRes = await client.request("tools/list", {});
    const pptxTool = toolsRes.result.tools.find((t) => t.name === "export_pptx");
    assert.ok(pptxTool, "export_pptx must be registered in tools/list");
    for (const k of ["outputPath", "filePath", "boardId", "waitForCursor"]) {
      assert.ok(pptxTool.inputSchema.properties[k], `export_pptx schema missing ${k}`);
    }
    assert.ok(c2.json.evtId);
  } finally {
    await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("MCP export_pptx decodes pptxBase64 from live WS board", async () => {
  const wsPort = 15200 + Math.floor(Math.random() * 500);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "emd-live-pptx-"));
  const outPptx = path.join(tmpDir, "live-ws.pptx");
  const client = startMcpClient({ EMD_MCP_NO_BRIDGE: "0", EMD_MCP_PORT: String(wsPort) });
  let ws;
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for WS bind")), 5000);
      client.proc.stderr.on("data", (chunk) => {
        if (String(chunk).includes(`:${wsPort}`)) {
          clearTimeout(timer);
          resolve();
        }
      });
    });

    await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "pptx-ws-test", version: "1.0.0" },
    });
    client.notify("notifications/initialized", {});

    ws = new WebSocket(`ws://127.0.0.1:${wsPort}/ws`);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    ws.send(
      JSON.stringify({
        type: "hello",
        title: "Rust WASM Mock",
        capabilities: { edit: true, analyzer: true, ai: false, export: true },
      })
    );
    await new Promise((r) => setTimeout(r, 60));

    const dummyPayload = Buffer.from("PK\x03\x04pptx-from-rust-wasm");
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.method === "export_pptx") {
        ws.send(
          JSON.stringify({
            id: msg.id,
            result: {
              pptxBase64: dummyPayload.toString("base64"),
              bytes: dummyPayload.length,
              widthPx: 1440,
              heightPx: 720,
            },
          })
        );
      }
    });

    const callRes = await client.request("tools/call", {
      name: "export_pptx",
      arguments: { outputPath: outPptx },
    });
    assert.ok(!callRes.result.isError, callRes.result.content[0].text);
    const parsed = JSON.parse(callRes.result.content[0].text);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.outputPath, outPptx);
    assert.equal(parsed.bytes, dummyPayload.length);
    assert.equal(parsed.widthPx, 1440);
    assert.equal(parsed.heightPx, 720);
    assert.deepEqual(fs.readFileSync(outPptx), dummyPayload);
  } finally {
    if (ws && ws.readyState === WebSocket.OPEN) ws.close();
    await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Hermes portable Agent Plugin installer, exporter, and stream-json parser", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "emd-hermes-plugin-"));
  try {
    const fakeHermesHome = path.join(tmpDir, "hermes-home");
    const installed = installHermesPlugin({
      pkgRoot: __dirname,
      hermesHome: fakeHermesHome,
      mcpUrl: "http://127.0.0.1:4789/mcp",
      token: "pair-secret",
      localHermes: null,
      runEnable: false,
    });

    const pluginJson = JSON.parse(fs.readFileSync(path.join(installed.pluginDir, "plugin.json"), "utf8"));
    assert.equal(pluginJson.$schema, "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json");
    assert.equal(pluginJson.name, "eventmodeling");

    const mcpJson = JSON.parse(fs.readFileSync(path.join(installed.pluginDir, "mcp.json"), "utf8"));
    assert.deepEqual(Object.keys(mcpJson).sort(), ["$schema", "mcpServers"]);
    assert.equal(mcpJson.$schema, "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json");
    assert.equal(mcpJson.mcpServers.emd.type, "streamable-http");
    assert.equal(mcpJson.mcpServers.emd.url, "http://127.0.0.1:4789/mcp");
    assert.equal(mcpJson.mcpServers.emd.headers.Authorization, "Bearer pair-secret");

    const skillMd = fs.readFileSync(
      path.join(installed.pluginDir, "skills", "event-modeling", "SKILL.md"),
      "utf8"
    );
    assert.match(skillMd, /^---\nname: event-modeling\n/);

    // Standalone portable export
    const exportDir = path.join(tmpDir, "exported");
    exportPortablePlugin({ pkgRoot: __dirname, destDir: exportDir });
    assert.ok(fs.existsSync(path.join(exportDir, "plugin.json")));
    assert.ok(fs.existsSync(path.join(exportDir, "mcp.json")));
    assert.ok(fs.existsSync(path.join(exportDir, "server.mjs")));
    assert.ok(fs.existsSync(path.join(exportDir, "skills", "event-modeling", "SKILL.md")));

    // Stream-json parser & deterministic session names
    const parsed = parseHermesStreamJsonOutput(
      [
        JSON.stringify({ type: "tool_call", name: "mcp__emd__edit_add_workflow", session_id: "sess-1" }),
        JSON.stringify({ type: "final", content: "Added bike rental workflows.", session_id: "sess-1" }),
      ].join("\n")
    );
    assert.equal(parsed.content, "Added bike rental workflows.");
    assert.equal(parsed.sessionId, "sess-1");
    assert.deepEqual(parsed.toolCalls, ["mcp__emd__edit_add_workflow"]);

    const s1 = deriveSessionName([{ role: "user", content: "add workflows for bike rental" }]);
    const s2 = deriveSessionName([
      { role: "user", content: "add workflows for bike rental" },
      { role: "assistant", content: "done" },
      { role: "user", content: "add admin setup slices" },
    ]);
    assert.equal(s1, s2);

    // Relay with mocked CLI runner
    let seenPrompt = "";
    const relay = createHermesRelay({
      hermesHome: fakeHermesHome,
      getBoardContext: () => ({ connectedBoards: [{ boardId: "board-1", title: "Bike Rental" }] }),
      cliRunner: async ({ prompt, sessionName }) => {
        seenPrompt = prompt;
        return { content: "Workflows created!", sessionId: sessionName, toolCalls: ["mcp__emd__edit_add_workflow"] };
      },
    });
    const completion = await relay.handleChatCompletion({
      model: "hermes-agent",
      messages: [{ role: "user", content: "add workflows for my bike rental" }],
    });
    assert.match(seenPrompt, /Bike Rental/);
    assert.match(seenPrompt, /add workflows for my bike rental/);
    assert.equal(completion.choices[0].message.content, "Workflows created!");
    assert.equal(completion.emd_bridge.mode, "cli");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("HTTP bridge serves Streamable HTTP /mcp, /health hermes status, /v1/models, and /v1/chat/completions", async () => {
  const proc = spawn(
    process.execPath,
    [serverPath, "hermes", "--no-install", "--port", "0"],
    {
      env: { ...process.env, EMD_HERMES_BIN: process.execPath },
      stdio: ["pipe", "pipe", "pipe"],
    }
  );
  let stderrBuf = "";
  const listenPort = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for bridge start: ${stderrBuf}`)), 5000);
    proc.stderr.on("data", (c) => {
      stderrBuf += c.toString("utf8");
      const m = stderrBuf.match(/ws:\/\/127\.0\.0\.1:(\d+)\/ws/);
      if (m) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Bridge exited early (${code}): ${stderrBuf}`));
    });
  });

  try {
    // 1. /health includes PNA header + hermes status for https://eventmodeling.ai
    const healthRes = await fetch(`http://127.0.0.1:${listenPort}/health`, {
      headers: { Origin: "https://eventmodeling.ai" },
    });
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get("access-control-allow-origin"), "https://eventmodeling.ai");
    assert.equal(healthRes.headers.get("access-control-allow-private-network"), "true");
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.chatUrl, true);
    assert.equal(typeof health.hermes.available, "boolean");

    // 2. /v1/models lists hermes-agent
    const modelsRes = await fetch(`http://127.0.0.1:${listenPort}/v1/models`, {
      headers: { Origin: "http://127.0.0.1:8123" },
    });
    assert.equal(modelsRes.status, 200);
    const models = await modelsRes.json();
    assert.equal(models.data[0].id, "hermes-agent");

    // 3. Streamable HTTP /mcp: initialize + GET SSE probe returns 405 + DELETE returns 204
    const initRes = await fetch(`http://127.0.0.1:${listenPort}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
      }),
    });
    assert.equal(initRes.status, 200);
    const initJson = await initRes.json();
    assert.equal(initJson.result.serverInfo.name, "emd-mcp");

    const sseRes = await fetch(`http://127.0.0.1:${listenPort}/mcp`, {
      method: "GET",
      headers: { Accept: "text/event-stream" },
    });
    assert.equal(sseRes.status, 405);

    const delRes = await fetch(`http://127.0.0.1:${listenPort}/mcp`, { method: "DELETE" });
    assert.equal(delRes.status, 204);
  } finally {
    proc.kill("SIGTERM");
    await new Promise((resolve) => proc.once("exit", resolve));
  }
});
