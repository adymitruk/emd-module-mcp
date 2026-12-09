import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { spawn } from "node:child_process";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

import { createWsBridge } from "./ws-bridge.mjs";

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
    client.notify("notifications/initialized", {});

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
      "export_diagram",
      "add_command_slice",
      "add_read_model_slice",
      "add_processor_unit",
    ]) {
      assert.ok(toolNames.includes(expected), `Missing tool: ${expected}`);
    }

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
    assert.equal(slices.length, 64);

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

    // Connect with edit, analyzer, and export disabled
    ws.send(
      JSON.stringify({
        type: "hello",
        title: "Cap Board",
        capabilities: { edit: false, analyzer: false, export: false, ai: true },
      })
    );
    await new Promise((r) => setTimeout(r, 80));

    let listRes = await client.request("tools/list", {});
    let names = listRes.result.tools.map((t) => t.name);
    assert.ok(names.includes("get_ast"));
    assert.ok(!names.includes("edit_add_slice"), "edit_* must be hidden when edit is disabled");
    assert.ok(!names.includes("analyze_board"), "analyze_board must be hidden when analyzer is disabled");
    assert.ok(!names.includes("export_diagram"), "export_diagram must be hidden when export is disabled");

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
        capabilities: { edit: false, analyzer: true, export: true, ai: true },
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
    assert.ok(names.includes("export_diagram"));
    assert.ok(!names.includes("edit_add_slice"));

    // Enable edit too
    ws.send(
      JSON.stringify({
        type: "capabilities",
        capabilities: { edit: true, analyzer: true, export: true, ai: true },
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

    ws1.send(JSON.stringify({ type: "hello", title: "Alpha Browser", client: "browser", capabilities: { edit: true, analyzer: true, export: true } }));
    ws2.send(JSON.stringify({ type: "hello", title: "Alpha Desktop", client: "emd-desktop", capabilities: { edit: true, analyzer: true, export: true } }));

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

    // Offline export_diagram test
    const ch01Path = path.join(repoRoot, "projects", "illustrations", "chapter01.emd.html");
    const expRes = await postMcp("tools/call", {
      name: "export_diagram",
      arguments: { format: "mermaid", filePath: ch01Path },
    });
    const expJson = JSON.parse(expRes.result.content[0].text);
    assert.equal(expJson.format, "mermaid");
    assert.match(expJson.content, /flowchart/);
  } finally {
    if (ws1 && ws1.readyState === WebSocket.OPEN) ws1.close();
    if (ws2 && ws2.readyState === WebSocket.OPEN) ws2.close();
    await procA.close();
    // Verify session file cleanup ran on close
    assert.equal(fs.readdirSync(sessDir).length, 0);
    fs.rmSync(sessDir, { recursive: true, force: true });
  }
});
