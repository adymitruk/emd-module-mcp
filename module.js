/**
 * Browser/Electron bridge module for the EMD MCP server.
 * Silently connects to ws://127.0.0.1:4789/ws (override via localStorage['emd-mcp-url'])
 * and forwards MCP JSON-RPC calls to window.emd / window.emdEdit.
 */
(function () {
  const host = window.emdModules;
  if (!host) return;

  let session = null;

  function bridgeUrl() {
    try {
      return localStorage.getItem("emd-mcp-url") || "ws://127.0.0.1:4789/ws";
    } catch (_) {
      return "ws://127.0.0.1:4789/ws";
    }
  }

  function dispatch(method, params) {
    const p = params && typeof params === "object" ? params : {};
    const api = window.emd;
    if (!api) throw new Error("window.emd runtime API is not available yet.");

    switch (method) {
      case "get_ast":
        return api.getAst();
      case "get_board_html":
        return api.getBoardHtml();
      case "export_ast":
        return api.exportAst({ download: !!p.download });
      case "list_workflows":
        return api.listWorkflows();
      case "list_slices":
        return api.listSlices();
      case "list_users":
        return api.listUsers();
      case "list_services":
        return api.listServices();
      case "list_cards":
        return api.listCards(p);
      case "list_joins":
        return api.listJoins();
      case "get_property_flow":
        return api.getPropertyFlow(p);
      case "get_view_prefs":
        return api.getViewPrefs();
      case "set_view_prefs":
        return api.setViewPrefs(p);
      case "get_hover_lock":
        return api.getHoverLock();
      case "set_hover_lock":
        return api.setHoverLock(p);
      case "focus_locked_instance":
        return api.focusLockedInstance(p);
      case "open_rmo_replayer":
        return api.openRmoReplayer(p);
      case "seek_rmo_replayer":
        return api.seekRmoReplayer(p);
      case "scroll_connector_end":
        return api.scrollConnectorEnd(p);
      case "edit_add_workflow": {
        const edit = window.emdEdit;
        if (!edit || !edit.session) throw new Error("Edit module is not active.");
        edit.rebindRoot();
        const { board, root } = edit.session;
        edit.beginDraft();
        const at = edit.insertColumn(board, root, edit.sliceCount(root) + 1, {
          newWfl: true,
          goal: p.goal || "New workflow",
        });
        if (at == null) {
          edit.endDraft(false);
          throw new Error("Failed to add workflow.");
        }
        edit.markTemplate(board, at);
        edit.commitNow();
        edit.afterPaint();
        return { slc: at, goal: p.goal || "New workflow" };
      }
      case "edit_add_slice": {
        const edit = window.emdEdit;
        if (!edit || !edit.session) throw new Error("Edit module is not active.");
        edit.rebindRoot();
        const { board, root } = edit.session;
        const wfls = edit.wflList(board);
        const wflIndex = Number.isFinite(Number(p.wflIndex)) ? Number(p.wflIndex) : Math.max(0, wfls.length - 1);
        const owner = wfls[wflIndex] || null;
        const requestedAt = Number.isFinite(Number(p.at)) ? Number(p.at) : null;
        if (requestedAt != null && edit.isProSeam && edit.isProSeam(board, requestedAt)) {
          throw new Error("Cannot insert a slice between the two halves of a locked PRO unit.");
        }
        const st = p.type ? String(p.type).toLowerCase() : null;
        if (st === "pro" && edit.canUsePureEvents && edit.canUsePureEvents()) {
          const insertAt =
            requestedAt != null
              ? requestedAt
              : owner
                ? (parseInt(owner.dataset.slc, 10) || 1) + (parseInt(owner.dataset.span || "1", 10) || 1)
                : edit.sliceCount(root) + 1;
          const evs = [];
          let targetWflIdx = wflIndex;
          if (!owner) {
            targetWflIdx = 0;
            evs.push({ type: "WorkflowAdded", goal: "New workflow" });
          }
          evs.push({
            type: "SliceAdded",
            wflIndex: targetWflIdx,
            sliceType: "pro",
            at: insertAt,
            autoPlaceholder: true,
          });
          edit.appendEvents(evs);
          edit.placeOverlays();
          edit.afterPaint();
          return { slc: insertAt, rightSlc: insertAt + 1, type: "pro" };
        }
        edit.beginDraft();
        const at = owner
          ? edit.insertColumn(
              board,
              root,
              requestedAt != null ? requestedAt : (parseInt(owner.dataset.slc, 10) || 1) + (parseInt(owner.dataset.span || "1", 10) || 1),
              { ownerWfl: owner }
            )
          : edit.insertColumn(board, root, edit.sliceCount(root) + 1, { newWfl: true, goal: "New workflow" });
        if (at == null) {
          edit.endDraft(false);
          throw new Error("Failed to insert slice.");
        }
        if (st) {
          edit.applyType(board, root, at, st);
        } else {
          edit.markTemplate(board, at);
        }
        edit.commitNow();
        edit.retileNow();
        edit.afterPaint();
        return st === "pro" ? { slc: at, rightSlc: at + 1, type: "pro" } : { slc: at, type: st };
      }
      case "edit_set_joins": {
        const edit = window.emdEdit;
        if (!edit || !edit.session) throw new Error("Edit module is not active.");
        edit.rebindRoot();
        const target = document.getElementById(String(p.targetId || ""));
        if (!target) throw new Error("Target card not found: " + p.targetId);
        const srcIds = Array.isArray(p.sourceIds) ? p.sourceIds.map(String) : [];
        if (target.classList.contains("rmo")) edit.setRmoJoins(target, srcIds);
        else if (target.classList.contains("scr")) edit.setScrJoins(target, srcIds);
        else throw new Error("Target card must be an RMO or SCR.");
        edit.commitNow();
        return { targetId: target.id, sourceIds: srcIds };
      }
      default:
        throw new Error("Unknown MCP bridge method: " + method);
    }
  }

  function connect() {
    if (!session || session.stopped) return;
    if (typeof WebSocket !== "function") return;
    let ws;
    try {
      ws = new WebSocket(bridgeUrl());
    } catch (_) {
      scheduleReconnect();
      return;
    }
    session.ws = ws;

    ws.addEventListener("open", () => {
      if (!session || session.stopped) {
        ws.close();
        return;
      }
      session.delayMs = 1500;
      try {
        ws.send(JSON.stringify({ type: "hello", title: document.title, url: location.href }));
      } catch (_) {}
    });

    ws.addEventListener("message", (event) => {
      let msg;
      try {
        msg = JSON.parse(String(event.data || ""));
      } catch (_) {
        return;
      }
      if (!msg || msg.id == null || !msg.method) return;
      try {
        const result = dispatch(msg.method, msg.params);
        ws.send(JSON.stringify({ id: msg.id, result }));
      } catch (err) {
        ws.send(
          JSON.stringify({
            id: msg.id,
            error: { message: err && err.message ? err.message : String(err) },
          })
        );
      }
    });

    const onEnd = () => {
      if (session && session.ws === ws) session.ws = null;
      scheduleReconnect();
    };
    ws.addEventListener("close", onEnd);
    ws.addEventListener("error", () => {
      // Quiet backoff — MCP server may not be running locally.
    });
  }

  function scheduleReconnect() {
    if (!session || session.stopped || session.timer) return;
    const wait = session.delayMs;
    session.delayMs = Math.min(15000, Math.round(session.delayMs * 1.6));
    session.timer = setTimeout(() => {
      if (!session) return;
      session.timer = 0;
      connect();
    }, wait);
  }

  function install() {
    if (session) return;
    session = { stopped: false, ws: null, timer: 0, delayMs: 1500 };
    connect();
  }

  function uninstall() {
    if (!session) return;
    session.stopped = true;
    if (session.timer) clearTimeout(session.timer);
    if (session.ws) {
      try {
        session.ws.close();
      } catch (_) {}
    }
    session = null;
  }

  host.register({ id: "mcp", install, uninstall });
})();
