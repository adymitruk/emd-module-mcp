/**
 * Event-sourced EMD HTML Builder.
 * Projects a stream of domain events into board state and canonical HTML,
 * and optionally boots empty <main class="emd"> boards from embedded JSON
 * events or an EMD.md source.
 *
 * Dual-mode: window.emdBuilder (browser) + module.exports (Node.js).
 */
(function () {
  const PRO_GEAR_PATH =
    "M39.10 20.51 L44.74 20.71 L44.74 27.29 L39.10 27.49 L37.14 32.21 L40.99 36.34 L36.34 40.99 L32.21 37.14 L27.49 39.10 L27.29 44.74 L20.71 44.74 L20.51 39.10 L15.79 37.14 L11.66 40.99 L7.01 36.34 L10.86 32.21 L8.90 27.49 L3.26 27.29 L3.26 20.71 L8.90 20.51 L10.86 15.79 L7.01 11.66 L11.66 7.01 L15.79 10.86 L20.51 8.90 L20.71 3.26 L27.29 3.26 L27.49 8.90 L32.21 10.86 L36.34 7.01 L40.99 11.66 L37.14 15.79 Z M24 17 A7 7 0 1 0 24 31 A7 7 0 1 0 24 17 Z";

  const PRO_GEAR_SVG =
    '<svg class="gear" viewBox="0 0 24 24" aria-hidden="true">' +
    '<path fill="currentColor" d="M19.14 12.94c.04-.31.06-.63.06-.94s-.02-.63-.06-.94l2.03-1.58a.5.5 0 0 0 .12-.64l-1.92-3.32a.5.5 0 0 0-.6-.22l-2.39.96a7.03 7.03 0 0 0-1.63-.94l-.36-2.54A.5.5 0 0 0 13.9 2h-3.8a.5.5 0 0 0-.49.42l-.36 2.54c-.59.24-1.13.55-1.63.94l-2.39-.96a.5.5 0 0 0-.6.22L2.71 8.48a.5.5 0 0 0 .12.64l2.03 1.58c-.04.31-.06.63-.06.94s.02.63.06.94l-2.03 1.58a.5.5 0 0 0-.12.64l1.92 3.32c.13.22.39.31.6.22l2.39-.96c.5.39 1.04.7 1.63.94l.36 2.54c.05.24.26.42.49.42h3.8c.23 0 .44-.18.49-.42l.36-2.54c.59-.24 1.13-.55 1.63-.94l2.39.96c.22.09.47 0 .6-.22l1.92-3.32a.5.5 0 0 0-.12-.64l-2.03-1.58zM12 15.5A3.5 3.5 0 1 1 12 8.5a3.5 3.5 0 0 1 0 7z"/>' +
    "</svg>";

  const PRO_HALF_LEFT_SVG =
    '<svg class="gear gear-half gear-half-left" viewBox="0 0 24 48" aria-hidden="true">' +
    '<path fill="currentColor" fill-rule="evenodd" d="' + PRO_GEAR_PATH + '"/>' +
    "</svg>";

  const PRO_HALF_RIGHT_SVG =
    '<svg class="gear gear-half gear-half-right" viewBox="24 0 24 48" aria-hidden="true">' +
    '<path fill="currentColor" fill-rule="evenodd" d="' + PRO_GEAR_PATH + '"/>' +
    "</svg>";

  function findProPairs(state) {
    const cards = Object.values(state.cardsById || {});
    const pairs = [];
    const slices = Math.max(0, state.slices || 0);
    for (let s = 1; s < slices; s += 1) {
      const rmo = cards.find((c) => c.slc === s && c.band === "mba" && c.kind === "rmo");
      const com = cards.find((c) => c.slc === s + 1 && c.band === "mba" && c.kind === "com");
      if (!rmo || !com) continue;
      cards
        .filter((c) => c.slc === s && c.band === "uba" && c.kind === "pro")
        .forEach((leftPro) => {
          const rightPro = cards.find(
            (c) => c.slc === s + 1 && c.band === "uba" && c.kind === "pro" && c.lane === leftPro.lane
          );
          if (rightPro) {
            pairs.push({
              leftSlc: s,
              rightSlc: s + 1,
              lane: leftPro.lane,
              leftProId: leftPro.id,
              rightProId: rightPro.id,
              rmoId: rmo.id,
              comId: com.id,
            });
          }
        });
    }
    return pairs;
  }

  function isProSeam(state, insertAt) {
    return findProPairs(state).some((p) => p.rightSlc === insertAt);
  }

  /** Formats 1-based global slice index into `"W.S"` when owned by a workflow, else `"<slc>"`. */
  function sliceLabel(slc, wfls) {
    const n = Number(slc) || 0;
    if (n < 1 || !Array.isArray(wfls) || !wfls.length) return String(slc);
    for (let i = 0; i < wfls.length; i += 1) {
      const w = wfls[i];
      if (w && w.end >= w.start && n >= w.start && n <= w.end) {
        const wn = w.n != null ? w.n : i + 1;
        return wn + "." + (n - w.start + 1);
      }
    }
    return String(n);
  }

  function ensureDefaultProLane(state) {
    const hit = (state.usrs || []).find((u) => {
      const l = String(u.lane || "").toLowerCase();
      const n = String(u.name || "").toLowerCase();
      return l === "system" || n.includes("automation") || n.includes("system");
    });
    if (hit) return hit.lane;
    const lane = uniqueLaneKey(state.usrs, "system");
    state.usrs.push({ name: "System (Automation)", lane });
    return lane;
  }

  function rmoSvcViolations(state) {
    const svcNameByLane = new Map((state.svcs || []).map((s) => [s.lane, s.name || s.lane]));
    const byRmo = new Map();
    (state.joins || []).forEach((pair) => {
      const idx = String(pair).indexOf(":");
      if (idx <= 0) return;
      const fromId = pair.slice(0, idx).trim();
      const toId = pair.slice(idx + 1).trim();
      const src = state.cardsById[fromId];
      const dst = state.cardsById[toId];
      if (!src || !dst || src.kind !== "evt" || dst.kind !== "rmo" || !src.lane) return;
      if (!byRmo.has(dst.id)) byRmo.set(dst.id, new Set());
      byRmo.get(dst.id).add(src.lane);
    });
    const out = new Map();
    byRmo.forEach((lanes, rmoId) => {
      if (lanes.size > 1) {
        out.set(
          rmoId,
          [...lanes].map((l) => svcNameByLane.get(l) || l).sort()
        );
      }
    });
    return out;
  }

  function escHtml(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function kebab(str) {
    const out = String(str || "")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "");
    return out || "item";
  }

  function laneKeyOf(label) {
    const base = String(label || "").replace(/\s*\(.*$/, "").trim();
    return kebab(base || label);
  }

  function uniqueCardId(state, prefix, title) {
    const base = prefix + "-" + kebab(title);
    if (!state.cardsById[base]) return base;
    let n = 2;
    while (state.cardsById[base + "-" + n]) n += 1;
    return base + "-" + n;
  }

  function uniqueLaneKey(list, base) {
    const used = new Set(list.map((l) => l.lane));
    if (!used.has(base)) return base;
    let n = 2;
    while (used.has(base + "-" + n)) n += 1;
    return base + "-" + n;
  }

  function createEmptyState() {
    return {
      title: "EMD",
      usrs: [], // [{ name, lane }]
      svcs: [], // [{ name, lane }]
      wfls: [], // [{ n, goal, start, end }]
      slices: 0,
      sliceTypes: {}, // slc -> "com"|"rmo"|"nav"|"err"|"pro"|"blank"
      cardsById: {}, // id -> { id, slc, band, lane, kind, title, props, collections, wire, emdGwtId }
      autoPairedEvts: {}, // evtId -> true for implicit EVT created when a COM is added
      maps: [], // [{ slc, text }]
      joins: [], // ["fromId:toId"]
      gwts: [], // [{ slc, id, isEmd, rmoId, cards }]
      snapshotHtml: null,
    };
  }

  function cloneState(s) {
    return JSON.parse(JSON.stringify(s));
  }

  function applyEvent(state, ev) {
    if (!ev || typeof ev !== "object") return state;
    if (ev.type === "BoardSnapshotRecorded") {
      state.snapshotHtml = ev.html || null;
      return state;
    }
    state.snapshotHtml = null;

    switch (ev.type) {
      case "BoardTitleSet": {
        state.title = String(ev.title || "EMD");
        break;
      }
      case "UserAdded": {
        const name = String(ev.name || "User (Role)").trim();
        const desired = ev.lane ? String(ev.lane) : laneKeyOf(name);
        if (!state.usrs.some((u) => u.lane === desired && u.name === name)) {
          const lane = state.usrs.some((u) => u.lane === desired)
            ? uniqueLaneKey(state.usrs, desired)
            : desired;
          state.usrs.push({ name, lane });
        }
        break;
      }
      case "ServiceAdded": {
        const name = String(ev.name || "Service").trim();
        const desired = ev.lane ? String(ev.lane) : laneKeyOf(name);
        if (!state.svcs.some((s) => s.lane === desired && s.name === name)) {
          const lane = state.svcs.some((s) => s.lane === desired)
            ? uniqueLaneKey(state.svcs, desired)
            : desired;
          state.svcs.push({ name, lane });
        }
        break;
      }
      case "LaneRenamed": {
        const list = ev.band === "svc" ? state.svcs : state.usrs;
        const item = list.find((l) => l.lane === ev.lane);
        if (item) item.name = String(ev.name || item.name);
        break;
      }
      case "WorkflowAdded": {
        const start = state.slices + 1;
        state.wfls.push({
          n: state.wfls.length + 1,
          goal: String(ev.goal || "New workflow"),
          start,
          end: start - 1, // empty until first SliceAdded
        });
        break;
      }
      case "WorkflowRenamed": {
        const w = state.wfls[ev.wflIndex];
        if (w) w.goal = String(ev.goal || w.goal);
        break;
      }
      case "SliceAdded": {
        const count = state.slices;
        const wfl =
          ev.wflIndex != null && state.wfls[ev.wflIndex]
            ? state.wfls[ev.wflIndex]
            : state.wfls[state.wfls.length - 1];
        let at = Number.isFinite(ev.at) ? ev.at : count + 1;
        if (at < 1) at = 1;
        if (at > count + 1) at = count + 1;
        if (isProSeam(state, at)) {
          at = Math.min(count + 1, at + 1);
        }

        const st = ev.sliceType || "blank";
        const isProUnit = st === "pro" && !!ev.autoPlaceholder;
        const insertCount = isProUnit ? 2 : 1;

        // Shift existing slices >= at
        if (at <= count) {
          const nextTypes = {};
          Object.keys(state.sliceTypes).forEach((k) => {
            const n = parseInt(k, 10);
            nextTypes[n >= at ? n + insertCount : n] = state.sliceTypes[k];
          });
          state.sliceTypes = nextTypes;

          Object.values(state.cardsById).forEach((c) => {
            if (c.slc >= at) c.slc += insertCount;
          });
          state.maps.forEach((m) => {
            if (m.slc >= at) m.slc += insertCount;
          });
          state.gwts.forEach((g) => {
            if (g.slc >= at) g.slc += insertCount;
          });
          state.wfls.forEach((w) => {
            if (w === wfl) return;
            if (w.end < w.start) {
              // Empty trailing/subsequent workflow anchored at w.start
              if (w.start >= at) {
                w.start += insertCount;
                w.end = w.start - 1;
              }
              return;
            }
            if (w.start >= at) w.start += insertCount;
            if (w.end >= at) w.end += insertCount;
          });
        } else {
          // Appending at count + 1 must still push empty workflows listed after targetWfl
          const targetIdx = wfl ? state.wfls.indexOf(wfl) : -1;
          state.wfls.forEach((w, idx) => {
            if (w === wfl || idx <= targetIdx) return;
            if (w.end < w.start && w.start >= at) {
              w.start += insertCount;
              w.end = w.start - 1;
            }
          });
        }

        state.slices = count + insertCount;
        if (isProUnit) {
          state.sliceTypes[at] = "rmo";
          state.sliceTypes[at + 1] = "com";
        } else {
          state.sliceTypes[at] = st;
        }

        if (wfl) {
          if (wfl.end < wfl.start) {
            wfl.start = at;
            wfl.end = at + insertCount - 1;
          } else {
            if (at < wfl.start) wfl.start = at;
            wfl.end += insertCount;
          }
        }

        if (isProUnit) {
          const proLane = ensureDefaultProLane(state);
          if (!state.svcs.length) state.svcs.push({ name: "Service", lane: "service" });
          const svcLane = state.svcs[0].lane;
          const leftProId = uniqueCardId(state, "pro", "Processor");
          state.cardsById[leftProId] = {
            id: leftProId,
            slc: at,
            band: "uba",
            lane: proLane,
            kind: "pro",
            title: "Processor",
            props: [],
            collections: [],
            wire: null,
          };
          const rmoId = uniqueCardId(state, "rmo", "Processor TODO");
          state.cardsById[rmoId] = {
            id: rmoId,
            slc: at,
            band: "mba",
            lane: "",
            kind: "rmo",
            title: "Processor TODO",
            props: [{ name: "taskId", value: "T-1" }],
            collections: [],
            wire: null,
          };
          const rightProId = uniqueCardId(state, "pro", "Processor");
          state.cardsById[rightProId] = {
            id: rightProId,
            slc: at + 1,
            band: "uba",
            lane: proLane,
            kind: "pro",
            title: "Processor",
            props: [],
            collections: [],
            wire: null,
          };
          const comId = uniqueCardId(state, "com", "Process Task");
          state.cardsById[comId] = {
            id: comId,
            slc: at + 1,
            band: "mba",
            lane: "",
            kind: "com",
            title: "Process Task",
            props: [{ name: "taskId", value: "T-1" }],
            collections: [],
            wire: null,
          };
          const evtId = uniqueCardId(state, "evt", "Task Processed");
          state.cardsById[evtId] = {
            id: evtId,
            slc: at + 1,
            band: "lba",
            lane: svcLane,
            kind: "evt",
            title: "Task Processed",
            props: [{ name: "taskId", value: "T-1" }],
            collections: [],
            wire: null,
          };
        } else if (ev.autoPlaceholder && st !== "blank") {
          if (!state.usrs.length) state.usrs.push({ name: "User (Role)", lane: "user" });
          const usrLane = state.usrs[0].lane;
          if (st === "com" || st === "err") {
            if (!state.svcs.length) state.svcs.push({ name: "Service", lane: "service" });
            const svcLane = state.svcs[0].lane;
            const ubaId = uniqueCardId(state, "scr", "Screen");
            state.cardsById[ubaId] = {
              id: ubaId,
              slc: at,
              band: "uba",
              lane: usrLane,
              kind: "scr",
              title: "Screen",
              props: [],
              collections: [],
              wire: { type: "col", children: [{ type: "heading", text: "Heading" }] },
            };
            const comId = uniqueCardId(state, "com", "Command");
            state.cardsById[comId] = {
              id: comId,
              slc: at,
              band: "mba",
              lane: "",
              kind: "com",
              title: "Command",
              props: [{ name: "name", value: "value" }],
              collections: [],
              wire: null,
            };
            const lbaKind = st === "err" ? "err" : "evt";
            const lbaTitle = st === "err" ? "Error" : "Event";
            const lbaId = uniqueCardId(state, lbaKind, lbaTitle);
            state.cardsById[lbaId] = {
              id: lbaId,
              slc: at,
              band: "lba",
              lane: svcLane,
              kind: lbaKind,
              title: lbaTitle,
              props: [{ name: "name", value: "value" }],
              collections: [],
              wire: null,
            };
          } else if (st === "rmo") {
            const scrId = uniqueCardId(state, "scr", "Screen");
            state.cardsById[scrId] = {
              id: scrId,
              slc: at,
              band: "uba",
              lane: usrLane,
              kind: "scr",
              title: "Screen",
              props: [],
              collections: [],
              wire: { type: "col", children: [{ type: "heading", text: "Heading" }] },
            };
            const rmoId = uniqueCardId(state, "rmo", "Read model");
            state.cardsById[rmoId] = {
              id: rmoId,
              slc: at,
              band: "mba",
              lane: "",
              kind: "rmo",
              title: "Read model",
              props: [{ name: "name", value: "value" }],
              collections: [],
              wire: null,
            };
          } else if (st === "nav") {
            const scrId = uniqueCardId(state, "scr", "Screen");
            state.cardsById[scrId] = {
              id: scrId,
              slc: at,
              band: "uba",
              lane: usrLane,
              kind: "scr",
              title: "Screen",
              props: [],
              collections: [],
              wire: { type: "col", children: [{ type: "heading", text: "Heading" }] },
            };
          }
        }
        break;
      }
      case "SliceRemoved": {
        const slc = Number(ev.slc);
        if (!Number.isFinite(slc) || slc < 1 || slc > state.slices) break;
        const removedIds = new Set();
        Object.values(state.cardsById).forEach((c) => {
          if (c.slc === slc) removedIds.add(c.id);
        });
        removedIds.forEach((id) => {
          delete state.cardsById[id];
          if (state.autoPairedEvts) delete state.autoPairedEvts[id];
        });
        Object.values(state.cardsById).forEach((c) => {
          if (c.slc > slc) c.slc -= 1;
        });

        const nextTypes = {};
        Object.keys(state.sliceTypes).forEach((k) => {
          const n = parseInt(k, 10);
          if (n === slc) return;
          nextTypes[n > slc ? n - 1 : n] = state.sliceTypes[k];
        });
        state.sliceTypes = nextTypes;

        state.maps = state.maps
          .filter((m) => m.slc !== slc)
          .map((m) => (m.slc > slc ? { ...m, slc: m.slc - 1 } : m));
        state.gwts = state.gwts
          .filter((g) => g.slc !== slc)
          .map((g) => (g.slc > slc ? { ...g, slc: g.slc - 1 } : g));
        state.joins = state.joins.filter((pair) => {
          const [a, b] = pair.split(":");
          return !removedIds.has(a) && !removedIds.has(b);
        });
        state.wfls = state.wfls
          .map((w) => {
            if (slc < w.start) return { ...w, start: w.start - 1, end: w.end - 1 };
            if (slc <= w.end) return { ...w, end: w.end - 1 };
            return w;
          })
          .filter((w) => w.end >= w.start);
        state.slices = Math.max(0, state.slices - 1);
        break;
      }
      case "CardAdded": {
        const kind = ev.kind || "com";
        const id = ev.id || uniqueCardId(state, kind, ev.title || "Card");
        const slc = Number(ev.slc) || 1;
        const band = ev.band || (kind === "scr" || kind === "pro" ? "uba" : kind === "evt" || kind === "err" ? "lba" : "mba");
        if (!state.autoPairedEvts) state.autoPairedEvts = {};
        if (band === "lba") {
          Object.values(state.cardsById).forEach((c) => {
            if (c.slc === slc && c.band === "lba" && state.autoPairedEvts[c.id]) {
              delete state.cardsById[c.id];
              delete state.autoPairedEvts[c.id];
            }
          });
        }
        delete state.autoPairedEvts[id];
        state.cardsById[id] = {
          id,
          slc,
          band,
          lane: ev.lane || "",
          kind,
          title: String(ev.title || ""),
          props: Array.isArray(ev.props) ? ev.props : [],
          collections: Array.isArray(ev.collections) ? ev.collections : [],
          wire: ev.wire || null,
          emdGwtId: ev.emdGwtId || "",
        };
        if (band === "mba" && (kind === "com" || kind === "rmo")) {
          if (!state.sliceTypes[slc] || state.sliceTypes[slc] === "blank") {
            state.sliceTypes[slc] = kind;
          }
        }
        // Event modeling rule: adding a Command automatically adds its paired Event in LBA.
        if (band === "mba" && kind === "com") {
          const hasLba = Object.values(state.cardsById).some((c) => c.slc === slc && c.band === "lba");
          if (!hasLba) {
            if (!state.svcs.length) state.svcs.push({ name: "Service", lane: "service" });
            const svcLane = state.svcs[0].lane;
            const comTitle = String(ev.title || "").trim();
            const evtTitle = !comTitle || /^command$/i.test(comTitle) ? "Event" : comTitle + " Event";
            const evtId = uniqueCardId(state, "evt", evtTitle);
            state.autoPairedEvts[evtId] = true;
            state.cardsById[evtId] = {
              id: evtId,
              slc,
              band: "lba",
              lane: svcLane,
              kind: "evt",
              title: evtTitle,
              props: [],
              collections: [],
              wire: null,
              emdGwtId: "",
            };
          }
        }
        break;
      }
      case "CardRemoved": {
        const id = ev.cardId;
        if (state.autoPairedEvts) delete state.autoPairedEvts[id];
        delete state.cardsById[id];
        state.joins = state.joins.filter((pair) => {
          const [a, b] = pair.split(":");
          return a !== id && b !== id;
        });
        break;
      }
      case "CardRenamed": {
        if (state.autoPairedEvts) delete state.autoPairedEvts[ev.cardId];
        const c = state.cardsById[ev.cardId];
        if (c) {
          c.title = String(ev.title || "");
          if (c.kind === "pro") {
            const pair = findProPairs(state).find(
              (p) => p.leftProId === c.id || p.rightProId === c.id
            );
            if (pair) {
              const partnerId = pair.leftProId === c.id ? pair.rightProId : pair.leftProId;
              if (state.cardsById[partnerId]) state.cardsById[partnerId].title = c.title;
            }
          }
        }
        break;
      }
      case "EventRenamed": {
        const newT = String(ev.newTitle || "").trim();
        if (!newT) break;
        let oldT = String(ev.oldTitle || "").trim();
        if (!oldT && ev.cardId && state.cardsById[ev.cardId]) {
          oldT = String(state.cardsById[ev.cardId].title || "").trim();
        }
        if (ev.cardId) {
          if (state.autoPairedEvts) delete state.autoPairedEvts[ev.cardId];
          if (state.cardsById[ev.cardId]) state.cardsById[ev.cardId].title = newT;
        }
        const propagate = ev.propagate !== false;
        if (propagate && oldT) {
          Object.values(state.cardsById || {}).forEach((c) => {
            if (c && c.kind === "evt" && String(c.title || "").trim() === oldT) {
              c.title = newT;
            }
          });
          (state.gwts || []).forEach((g) => {
            (g.cards || []).forEach((gc) => {
              if (gc && gc.kind === "evt" && String(gc.title || "").trim() === oldT) {
                gc.title = newT;
              }
            });
          });
        }
        break;
      }
      case "PropertyRenamed": {
        const oldT = String(ev.oldName || "").trim();
        const newT = String(ev.newName || "").trim();
        if (!oldT || !newT || oldT === newT) break;
        if (ev.propagated) {
          Object.values(state.cardsById || {}).forEach((c) => {
            if (!c) return;
            (c.props || []).forEach((p) => {
              if (p && String(p.name || "").trim() === oldT) p.name = newT;
            });
            renamePropInCollections(c.collections, oldT, newT);
            if (c.wire) renamePropInWire(c.wire, oldT, newT);
          });
          (state.maps || []).forEach((m) => {
            const rewritten = renamePropInMapText(m && m.text, oldT, newT);
            if (rewritten != null) m.text = rewritten;
          });
          (state.gwts || []).forEach((g) => {
            (g.cards || []).forEach((gc) => {
              if (!gc) return;
              (gc.props || []).forEach((p) => {
                if (p && String(p.name || "").trim() === oldT) p.name = newT;
              });
              renamePropInCollections(gc.collections, oldT, newT);
            });
          });
        } else if (ev.cardId && state.cardsById[ev.cardId]) {
          if (state.autoPairedEvts) delete state.autoPairedEvts[ev.cardId];
          const c = state.cardsById[ev.cardId];
          (c.props || []).forEach((p) => {
            if (p && String(p.name || "").trim() === oldT) p.name = newT;
          });
          renamePropInCollections(c.collections, oldT, newT);
          if (c.kind === "pro") {
            const pair = findProPairs(state).find(
              (p) => p.leftProId === c.id || p.rightProId === c.id
            );
            if (pair) {
              const partnerId = pair.leftProId === c.id ? pair.rightProId : pair.leftProId;
              const partner = state.cardsById[partnerId];
              if (partner) {
                (partner.props || []).forEach((p) => {
                  if (p && String(p.name || "").trim() === oldT) p.name = newT;
                });
                renamePropInCollections(partner.collections, oldT, newT);
              }
            }
          }
        }
        break;
      }
      case "CardMovedLane": {
        if (state.autoPairedEvts) delete state.autoPairedEvts[ev.cardId];
        const c = state.cardsById[ev.cardId];
        if (c) {
          const nextLane = String(ev.lane || "");
          if (c.kind === "pro") {
            const pair = findProPairs(state).find(
              (p) => p.leftProId === c.id || p.rightProId === c.id
            );
            c.lane = nextLane;
            if (pair) {
              const partnerId = pair.leftProId === c.id ? pair.rightProId : pair.leftProId;
              if (state.cardsById[partnerId]) state.cardsById[partnerId].lane = nextLane;
            }
          } else {
            c.lane = nextLane;
          }
        }
        break;
      }
      case "CardPropsSet": {
        if (state.autoPairedEvts) delete state.autoPairedEvts[ev.cardId];
        const c = state.cardsById[ev.cardId];
        if (c) {
          const nextProps = Array.isArray(ev.props) ? ev.props : [];
          c.props = nextProps;
          if (c.kind === "pro") {
            const pair = findProPairs(state).find(
              (p) => p.leftProId === c.id || p.rightProId === c.id
            );
            if (pair) {
              const partnerId = pair.leftProId === c.id ? pair.rightProId : pair.leftProId;
              if (state.cardsById[partnerId]) state.cardsById[partnerId].props = nextProps;
            }
          }
        }
        break;
      }
      case "CardCollectionsSet": {
        if (state.autoPairedEvts) delete state.autoPairedEvts[ev.cardId];
        const c = state.cardsById[ev.cardId];
        if (c) c.collections = Array.isArray(ev.collections) ? ev.collections : [];
        break;
      }
      case "ScreenWireSet": {
        const c = state.cardsById[ev.cardId];
        if (c) c.wire = ev.wire || null;
        break;
      }
      case "MapAdded": {
        state.maps.push({ slc: Number(ev.slc) || 1, text: String(ev.text || "") });
        break;
      }
      case "JoinAdded": {
        const pair = ev.fromId + ":" + ev.toId;
        if (ev.fromId && ev.toId && !state.joins.includes(pair)) {
          state.joins.push(pair);
        }
        break;
      }
      case "JoinsSet": {
        const targetId = String(ev.targetId || "");
        const srcIds = Array.isArray(ev.sourceIds) ? ev.sourceIds : [];
        state.joins = state.joins.filter((p) => p.split(":")[1] !== targetId);
        srcIds.forEach((s) => {
          const pair = s + ":" + targetId;
          if (!state.joins.includes(pair)) state.joins.push(pair);
        });
        break;
      }
      case "GwtTimelineAdded": {
        const tlId = ev.id || (ev.isEmd && ev.rmoId ? "emd-gwt-" + ev.rmoId : "");
        state.gwts.push({
          slc: Number(ev.slc) || 1,
          id: tlId,
          isEmd: !!ev.isEmd,
          rmoId: ev.rmoId || "",
          cards: Array.isArray(ev.cards) ? ev.cards : [],
        });
        if (ev.isEmd && ev.rmoId && state.cardsById[ev.rmoId]) {
          state.cardsById[ev.rmoId].emdGwtId = tlId;
        }
        break;
      }
    }
    return state;
  }

  function projectEvents(events, upToCount) {
    const list = Array.isArray(events) ? events : [];
    const limit = upToCount == null ? list.length : Math.max(0, Math.min(upToCount, list.length));
    const state = createEmptyState();
    for (let i = 0; i < limit; i += 1) {
      applyEvent(state, list[i]);
    }
    return state;
  }

  function renderPropsHtml(props) {
    if (!props || !props.length) return "";
    return (
      '<dl class="props">' +
      props.map((p) => "<div><dt>" + escHtml(p.name) + "</dt><dd>" + escHtml(p.value) + "</dd></div>").join("") +
      "</dl>"
    );
  }

  function renderCollectionsHtml(collections) {
    if (!collections || !collections.length) return "";
    const multi = collections.length > 1;
    const tables = collections
      .map((col) => {
        const cap = col.caption && (multi || col.showCaption !== false) ? "<caption>" + escHtml(col.caption) + "</caption>" : "";
        const ths = (col.headers || []).map((h) => "<th>" + escHtml(h) + "</th>").join("");
        const trs = (col.rows || [])
          .map((row) => {
            const tds = row
              .map((cell, i) => {
                const prop = cell && cell.name ? cell.name : col.headers && col.headers[i] ? col.headers[i] : "";
                const val = cell && typeof cell === "object" ? cell.value : cell;
                const propAttr = prop ? ' data-prop="' + escHtml(prop) + '"' : "";
                return "<td" + propAttr + ">" + escHtml(val) + "</td>";
              })
              .join("");
            return "<tr>" + tds + "</tr>";
          })
          .join("");
        return '<table class="collection">' + cap + "<thead><tr>" + ths + "</tr></thead><tbody>" + trs + "</tbody></table>";
      })
      .join("");
    return '<div class="props">' + tables + "</div>";
  }

  function renderWireNode(node) {
    if (!node) return "";
    if (typeof node === "string") return escHtml(node);
    if (Array.isArray(node)) return node.map(renderWireNode).join("");

    switch (node.type) {
      case "col":
        return '<div class="col">' + (node.children || []).map(renderWireNode).join("") + "</div>";
      case "row":
        return (
          '<div class="row' +
          (node.align === "end" ? " end" : "") +
          '">' +
          (node.children || []).map(renderWireNode).join("") +
          "</div>"
        );
      case "area":
        return (
          '<fieldset class="area"><legend>' +
          escHtml(node.legend || "") +
          "</legend>" +
          (node.children || []).map(renderWireNode).join("") +
          "</fieldset>"
        );
      case "group": {
        const lgAttr =
          node.dataProp || node.dataClass
            ? '<span' +
              (node.dataClass ? ' class="' + escHtml(node.dataClass) + '"' : "") +
              (node.dataProp ? ' data-prop="' + escHtml(node.dataProp) + '"' : "") +
              ">" +
              escHtml(node.legend || "") +
              "</span>"
            : escHtml(node.legend || "");
        return (
          '<fieldset class="group"><legend>' +
          lgAttr +
          "</legend>" +
          (node.children || []).map(renderWireNode).join("") +
          "</fieldset>"
        );
      }
      case "heading":
        return '<p class="heading">' + escHtml(node.text || "") + "</p>";
      case "label": {
        const span =
          node.dataProp || node.dataClass
            ? "<span" +
              (node.dataClass ? ' class="' + escHtml(node.dataClass) + '"' : "") +
              (node.dataProp ? ' data-prop="' + escHtml(node.dataProp) + '"' : "") +
              ">" +
              escHtml(node.text || "") +
              "</span>"
            : escHtml(node.text || "");
        return '<p class="label">' + (node.caption ? escHtml(node.caption) + " " : "") + span + "</p>";
      }
      case "text":
      case "date": {
        const cls = node.type === "date" ? "date" : "text";
        const iCls = node.dataClass ? ' class="' + escHtml(node.dataClass) + '"' : "";
        const iProp = node.dataProp ? ' data-prop="' + escHtml(node.dataProp) + '"' : "";
        const ro = node.readonly === false ? "" : " readonly";
        return (
          '<label class="' +
          cls +
          '">' +
          (node.caption ? escHtml(node.caption) + " " : "") +
          "<input" +
          iCls +
          iProp +
          ' value="' +
          escHtml(node.value || "") +
          '"' +
          ro +
          "></label>"
        );
      }
      case "dropdown": {
        const sCls = node.dataClass ? ' class="' + escHtml(node.dataClass) + '"' : "";
        const sProp = node.dataProp ? ' data-prop="' + escHtml(node.dataProp) + '"' : "";
        const opts = (node.options && node.options.length ? node.options : [node.selected || ""])
          .map((o) => {
            const sel = o === node.selected ? " selected" : "";
            return "<option" + sel + ">" + escHtml(o) + "</option>";
          })
          .join("");
        return (
          '<label class="dropdown">' +
          (node.caption ? escHtml(node.caption) + " " : "") +
          "<select" +
          sCls +
          sProp +
          " disabled>" +
          opts +
          "</select></label>"
        );
      }
      case "radio": {
        const rCls = node.dataClass ? ' class="' + escHtml(node.dataClass) + '"' : "";
        const rProp = node.dataProp ? ' data-prop="' + escHtml(node.dataProp) + '"' : "";
        const chk = node.checked ? " checked" : "";
        const val = node.value != null ? ' value="' + escHtml(node.value) + '"' : "";
        const name = node.name ? ' name="' + escHtml(node.name) + '"' : "";
        const input =
          '<input type="radio"' +
          rCls +
          rProp +
          name +
          val +
          chk +
          " disabled>";
        return (
          '<label class="radio">' +
          (node.label ? renderWireNode(node.label) + " " : "") +
          input +
          "</label>"
        );
      }
      case "span": {
        const cls = node.dataClass ? ' class="' + escHtml(node.dataClass) + '"' : "";
        const prop = node.dataProp ? ' data-prop="' + escHtml(node.dataProp) + '"' : "";
        return "<span" + cls + prop + ">" + escHtml(node.text || "") + "</span>";
      }
      case "button": {
        const cls = node.dataClass ? ' class="' + escHtml(node.dataClass) + '"' : "";
        const prop = node.dataProp ? ' data-prop="' + escHtml(node.dataProp) + '"' : "";
        return '<button type="button"' + cls + prop + ">" + escHtml(node.text || "Action") + "</button>";
      }
      case "table": {
        const ths = (node.headers || [])
          .map((h) => "<th>" + renderWireNode(h) + "</th>")
          .join("");
        const trs = (node.rows || [])
          .map((row) => {
            const tds = row
              .map((cell) => {
                if (cell && typeof cell === "object" && cell.cellType) {
                  const cls = cell.dataClass ? ' class="' + escHtml(cell.dataClass) + '"' : "";
                  const prop = cell.dataProp ? ' data-prop="' + escHtml(cell.dataProp) + '"' : "";
                  return "<td" + cls + prop + ">" + renderWireNode(cell.content) + "</td>";
                }
                if (cell && typeof cell === "object" && cell.type) {
                  return "<td>" + renderWireNode(cell) + "</td>";
                }
                if (cell && typeof cell === "object") {
                  const cls = cell.dataClass ? ' class="' + escHtml(cell.dataClass) + '"' : "";
                  const prop = cell.dataProp ? ' data-prop="' + escHtml(cell.dataProp) + '"' : "";
                  return "<td" + cls + prop + ">" + escHtml(cell.text ?? cell.value ?? "") + "</td>";
                }
                return "<td>" + escHtml(cell) + "</td>";
              })
              .join("");
            return "<tr>" + tds + "</tr>";
          })
          .join("");
        return "<table><thead><tr>" + ths + "</tr></thead><tbody>" + trs + "</tbody></table>";
      }
      default:
        return "";
    }
  }

  function renderCardArticle(card) {
    if (card.kind === "pro") {
      return '<article class="pro" id="' + escHtml(card.id) + '"><h2>' + escHtml(card.title) + "</h2>" + PRO_GEAR_SVG + "</article>";
    }
    if (card.kind === "scr") {
      const inner = card.wire
        ? '<div class="wire">' + renderWireNode(card.wire) + "</div>"
        : '<div class="wire"><div class="col"><p class="heading">' + escHtml(card.title) + "</p></div></div>";
      return '<article class="scr" id="' + escHtml(card.id) + '"><h2>' + escHtml(card.title) + "</h2>" + inner + "</article>";
    }
    const gwtAttr = card.emdGwtId ? ' data-emd-gwt="' + escHtml(card.emdGwtId) + '"' : "";
    return (
      '<article class="' +
      escHtml(card.kind) +
      '"' +
      gwtAttr +
      ' id="' +
      escHtml(card.id) +
      '"><h2>' +
      escHtml(card.title) +
      "</h2>" +
      renderPropsHtml(card.props) +
      renderCollectionsHtml(card.collections) +
      "</article>"
    );
  }

  function renderStateToBoardHtml(state) {
    if (state.snapshotHtml) return state.snapshotHtml;

    const slices = Math.max(0, state.slices || 0);
    if (slices === 0) {
      return (
        '<main class="emd" style="--slices: 0" data-joins="">\n' +
        '  <div class="sheet">\n' +
        '  <div class="board">\n' +
        '    <div class="cell lane emd-corner"></div>\n' +
        "  </div>\n" +
        "  </div>\n" +
        "</main>"
      );
    }

    const cards = Object.values(state.cardsById);
    const incomingRmoToScr = new Set();
    const incomingErrToScr = new Set();
    state.joins.forEach((pair) => {
      const idx = String(pair).indexOf(":");
      if (idx <= 0) return;
      const fromId = pair.slice(0, idx).trim();
      const toId = pair.slice(idx + 1).trim();
      const src = state.cardsById[fromId];
      const dst = state.cardsById[toId];
      if (!src || !dst || !(src.slc < dst.slc)) return;
      if (src.kind === "rmo") incomingRmoToScr.add(toId);
      else if (src.kind === "err") incomingErrToScr.add(toId);
    });

    const GAP_SHAFT = '<div class="gap"><div class="arr v"><div class="shaft"></div></div></div>';
    const GAP_UP = '<div class="gap"><div class="arr v"><div class="tile arrow-up"></div><div class="shaft"></div></div></div>';
    const GAP_DOWN = '<div class="gap"><div class="arr v"><div class="shaft"></div><div class="tile arrow-down"></div></div></div>';

    const proPairs = findProPairs(state);
    const proLeftSlices = new Set(proPairs.map((p) => p.leftSlc));
    const svcViolations = rmoSvcViolations(state);
    const sliceKind = {};
    const topActiveUbaIdx = {};
    const bottomActiveLbaIdx = {};

    function ubaGapModeForCell(s, cellCards) {
      if (sliceKind[s] === "com") return "shaft";
      if (sliceKind[s] === "rmo") {
        if (proLeftSlices.has(s) && cellCards.some((c) => c.kind === "pro")) return "shaft";
        return "up";
      }
      if (cellCards.some((c) => incomingRmoToScr.has(c.id))) return "up";
      if (cellCards.some((c) => incomingErrToScr.has(c.id))) return "shaft";
      return "none";
    }

    for (let s = 1; s <= slices; s += 1) {
      const mbaCards = cards.filter((c) => c.slc === s && c.band === "mba");
      if (mbaCards.some((c) => c.kind === "com")) sliceKind[s] = "com";
      else if (mbaCards.some((c) => c.kind === "rmo")) sliceKind[s] = "rmo";
      else sliceKind[s] = "nav";

      let topUba = -1;
      for (let uIdx = 0; uIdx < state.usrs.length; uIdx += 1) {
        const usr = state.usrs[uIdx];
        const cellCards = cards.filter((c) => c.slc === s && c.band === "uba" && c.lane === usr.lane);
        if (cellCards.length && ubaGapModeForCell(s, cellCards) !== "none") {
          topUba = uIdx;
          break;
        }
      }
      topActiveUbaIdx[s] = topUba;

      let bottomLba = -1;
      if (sliceKind[s] === "com") {
        for (let svcIdx = state.svcs.length - 1; svcIdx >= 0; svcIdx -= 1) {
          const svc = state.svcs[svcIdx];
          if (cards.some((c) => c.slc === s && c.band === "lba" && c.lane === svc.lane)) {
            bottomLba = svcIdx;
            break;
          }
        }
      }
      bottomActiveLbaIdx[s] = bottomLba;
    }

    const chunks = [];
    chunks.push('<div class="sheet">');
    chunks.push('<div class="board">');
    chunks.push('<div class="cell lane emd-corner"></div>');

    // WFL row
    const activeWfls = state.wfls.filter((w) => w.end >= w.start);
    if (activeWfls.length) {
      let cursor = 1;
      const ordered = [...activeWfls].sort((a, b) => a.start - b.start);
      ordered.forEach((w) => {
        const span = Math.max(1, w.end - w.start + 1);
        while (cursor < w.start) {
          chunks.push('<div class="cell wfl" data-slc="' + cursor + '"></div>');
          cursor += 1;
        }
        const spanStyle = span > 1 ? ' style="grid-column: span ' + span + '"' : "";
        chunks.push(
          '<div class="cell wfl" data-slc="' +
            w.start +
            '" data-span="' +
            span +
            '"' +
            spanStyle +
            "><span>" +
            escHtml(w.goal) +
            "</span></div>"
        );
        cursor = w.start + span;
      });
      while (cursor <= slices) {
        chunks.push('<div class="cell wfl" data-slc="' + cursor + '"></div>');
        cursor += 1;
      }
    } else {
      chunks.push(
        '<div class="cell wfl" data-slc="1" data-span="' +
          slices +
          '" style="grid-column: span ' +
          slices +
          '"><span>' +
          escHtml(state.title) +
          "</span></div>"
      );
    }

    // UBA rows
    state.usrs.forEach((usr, uIdx) => {
      chunks.push('<div class="cell lane open">' + escHtml(usr.name) + "</div>");
      for (let s = 1; s <= slices; s += 1) {
        const cellCards = cards.filter((c) => c.slc === s && c.band === "uba" && c.lane === usr.lane);
        if (!cellCards.length) {
          const passThrough = topActiveUbaIdx[s] >= 0 && uIdx > topActiveUbaIdx[s] ? GAP_SHAFT : "";
          chunks.push('<div class="cell uba" data-slc="' + s + '" data-lane="' + escHtml(usr.lane) + '">' + passThrough + "</div>");
          continue;
        }
        const inner = cellCards
          .map((c) => {
            if (c.kind === "pro") {
              const pair = proPairs.find((p) => p.leftProId === c.id || p.rightProId === c.id);
              if (pair) {
                const isRight = pair.rightProId === c.id;
                const pairAttr = escHtml(pair.leftProId + ":" + pair.rightProId);
                const leftCard = state.cardsById[pair.leftProId];
                const rightCard = state.cardsById[pair.rightProId];
                const proProps =
                  (leftCard && leftCard.props && leftCard.props.length ? leftCard.props : null) ||
                  (rightCard && rightCard.props && rightCard.props.length ? rightCard.props : null) ||
                  [];
                if (proProps.length) {
                  if (!isRight) {
                    return (
                      '<div class="pro-dock pro-dock-left has-pro-card" data-pro-pair="' + pairAttr + '">' +
                      '<article class="pro pro-card pro-half-left" id="' + escHtml(c.id) + '">' +
                      "<h2>" + escHtml(c.title) + "</h2>" +
                      renderPropsHtml(proProps) +
                      "</article>" +
                      '<div class="pro-gear-row">' +
                      '<div class="pro-route-left"><div class="tile turn-br"></div><div class="arr h"><div class="shaft"></div><div class="tile arrow-right"></div></div></div>' +
                      PRO_HALF_LEFT_SVG +
                      "</div>" +
                      "</div>"
                    );
                  }
                  return (
                    '<div class="pro-dock pro-dock-right has-pro-card" data-pro-pair="' + pairAttr + '">' +
                    '<article class="pro pro-card-ghost pro-half-right" id="' + escHtml(c.id) + '"><h2>' + escHtml(c.title) + "</h2></article>" +
                    '<div class="pro-gear-row">' +
                    PRO_HALF_RIGHT_SVG +
                    '<div class="pro-route-right"><div class="arr h"><div class="shaft"></div></div><div class="tile turn-bl"></div></div>' +
                    "</div>" +
                    "</div>"
                  );
                }
                if (!isRight) {
                  return (
                    '<div class="pro-dock pro-dock-left" data-pro-pair="' + pairAttr + '">' +
                    '<div class="pro-route-left"><div class="tile turn-br"></div><div class="arr h"><div class="shaft"></div><div class="tile arrow-right"></div></div></div>' +
                    '<article class="pro pro-half-left" id="' + escHtml(c.id) + '"><h2>' + escHtml(c.title) + "</h2>" + PRO_HALF_LEFT_SVG + "</article>" +
                    "</div>"
                  );
                }
                return (
                  '<div class="pro-dock pro-dock-right" data-pro-pair="' + pairAttr + '">' +
                  '<article class="pro pro-half-right" id="' + escHtml(c.id) + '"><h2>' + escHtml(c.title) + "</h2>" + PRO_HALF_RIGHT_SVG + "</article>" +
                  '<div class="pro-route-right"><div class="arr h"><div class="shaft"></div></div><div class="tile turn-bl"></div></div>' +
                  "</div>"
                );
              }
            }
            return renderCardArticle(c);
          })
          .join("");
        const mode = ubaGapModeForCell(s, cellCards);
        const gap = mode === "up" ? GAP_UP : mode === "shaft" ? GAP_SHAFT : "";
        chunks.push('<div class="cell uba" data-slc="' + s + '" data-lane="' + escHtml(usr.lane) + '">' + inner + gap + "</div>");
      }
    });

    // Upper connector band
    chunks.push('<div class="cell lane open"></div>');
    for (let s = 1; s <= slices; s += 1) {
      chunks.push('<div class="cell connector connector-upper" data-slc="' + s + '"></div>');
    }

    // MBA row
    chunks.push('<div class="cell lane open"></div>');
    for (let s = 1; s <= slices; s += 1) {
      const cellCards = cards.filter((c) => c.slc === s && c.band === "mba");
      const slcMaps = state.maps.filter((m) => m.slc === s);
      if (!cellCards.length) {
        chunks.push('<div class="cell mba" data-slc="' + s + '"></div>');
        continue;
      }
      const mapsHtml = slcMaps
        .map((m) => '<p class="map">' + escHtml(m.text.replace(/^MAP\s+/i, "")) + "</p>")
        .join("");
      const hasUba = cards.some((c) => c.slc === s && c.band === "uba");
      const hasLba = cards.some((c) => c.slc === s && c.band === "lba");
      const inner = cellCards
        .map((c, idx) => {
          const cardMapHtml = idx === cellCards.length - 1 ? mapsHtml : "";
          if (c.kind === "com") {
            return (
              (hasUba ? GAP_DOWN : '<div class="gap"></div>') +
              renderCardArticle(c) +
              cardMapHtml +
              (hasLba ? GAP_SHAFT : '<div class="gap"></div>')
            );
          }
          const warnHtml =
            c.kind === "rmo" && svcViolations.has(c.id)
              ? '<p class="emd-svc-warn" title="RMOs may only project EVTs from one SVC; use a PRO to cross services: ' +
                escHtml(svcViolations.get(c.id).join(", ")) +
                '">⚠ Multi-SVC (' +
                escHtml(svcViolations.get(c.id).join(" / ")) +
                ")</p>"
              : "";
          return (
            (hasUba ? GAP_SHAFT : '<div class="gap"></div>') +
            renderCardArticle(c) +
            warnHtml +
            cardMapHtml +
            '<div class="gap"></div>'
          );
        })
        .join("");
      chunks.push('<div class="cell mba" data-slc="' + s + '">' + inner + "</div>");
    }

    // Lower connector band
    chunks.push('<div class="cell lane open"></div>');
    for (let s = 1; s <= slices; s += 1) {
      chunks.push('<div class="cell connector" data-slc="' + s + '"></div>');
    }

    // LBA rows
    state.svcs.forEach((svc, svcIdx) => {
      const isHead = svcIdx === 0;
      const isFoot = svcIdx === state.svcs.length - 1;
      if (isHead) {
        chunks.push(
          '<div class="cell lane open lba-head"><div class="lba-head-gap" aria-hidden="true"></div><div class="lba-head-label">' +
            escHtml(svc.name) +
            "</div></div>"
        );
      } else {
        chunks.push('<div class="cell lane open' + (isFoot ? " foot" : "") + '">' + escHtml(svc.name) + "</div>");
      }
      for (let s = 1; s <= slices; s += 1) {
        const cellCards = cards.filter((c) => c.slc === s && c.band === "lba" && c.lane === svc.lane);
        const footCls = isFoot ? " foot" : "";
        if (!cellCards.length) {
          const passThrough = bottomActiveLbaIdx[s] >= 0 && svcIdx < bottomActiveLbaIdx[s] ? GAP_SHAFT : "";
          chunks.push('<div class="cell lba' + footCls + '" data-slc="' + s + '" data-lane="' + escHtml(svc.lane) + '">' + passThrough + "</div>");
          continue;
        }
        const hasCom = cards.some((c) => c.slc === s && c.band === "mba" && c.kind === "com");
        const inner = cellCards
          .map(
            (c) =>
              (hasCom ? GAP_DOWN : '<div class="gap"></div>') +
              renderCardArticle(c)
          )
          .join("");
        chunks.push('<div class="cell lba' + footCls + '" data-slc="' + s + '" data-lane="' + escHtml(svc.lane) + '">' + inner + "</div>");
      }
    });

    // GWT row
    chunks.push('<div class="cell lane open">GWT</div>');
    for (let s = 1; s <= slices; s += 1) {
      const slcGwts = state.gwts.filter((g) => g.slc === s);
      if (!slcGwts.length) {
        chunks.push('<div class="cell gwt" data-slc="' + s + '"></div>');
        continue;
      }
      const tls = slcGwts
        .map((g) => {
          const lbl = g.isEmd ? '<div class="emd-gwt-label">EMD GWT</div>' : "";
          const cls = g.isEmd ? "timeline emd-gwt" : "timeline";
          const idAttr = g.id ? ' id="' + escHtml(g.id) + '"' : "";
          const body = g.cards
            .map((c, ci) => {
              const cardHtml =
                '<article class="' +
                escHtml(c.kind) +
                '"><h2>' +
                escHtml(c.title) +
                "</h2>" +
                renderPropsHtml(c.props) +
                renderCollectionsHtml(c.collections) +
                "</article>";
              return (ci > 0 ? '<div class="arr v"><div class="shaft"></div><div class="tile arrow-down"></div></div>' : "") + cardHtml;
            })
            .join("");
          return lbl + '<div class="' + cls + '"' + idAttr + ">" + body + "</div>";
        })
        .join("");
      chunks.push('<div class="cell gwt" data-slc="' + s + '">' + tls + "</div>");
    }

    chunks.push("</div>");
    chunks.push("</div>");

    return (
      '<main class="emd" style="--slices: ' +
      slices +
      '" data-joins="' +
      escHtml(state.joins.join(",")) +
      '">\n' +
      chunks.join("\n") +
      "\n</main>"
    );
  }

  function renderEventsToRoot(root, events, upToCount) {
    if (!root) return "";
    const state = projectEvents(events, upToCount);
    const html = renderStateToBoardHtml(state);
    if (typeof document !== "undefined") {
      const wrap = document.createElement("div");
      wrap.innerHTML = html;
      const next = wrap.querySelector("main.emd");
      if (next) {
        const wasEditing = root.classList.contains("emd-editing");
        [...root.attributes].forEach((a) => root.removeAttribute(a.name));
        [...next.attributes].forEach((a) => root.setAttribute(a.name, a.value));
        root.replaceChildren(...[...next.childNodes].map((n) => document.importNode(n, true)));
        if (wasEditing) root.classList.add("emd-editing");
        if (state.title && state.title !== "EMD") document.title = state.title;
        if (window.emdSettings && typeof window.emdSettings.mount === "function") {
          window.emdSettings.mount();
        }
        if (window.emdConnectors && typeof window.emdConnectors.bind === "function") {
          window.emdConnectors.bind(root);
        }
        if (window.emdModules && typeof window.emdModules.rebind === "function") {
          window.emdModules.rebind();
        }
      }
    }
    return html;
  }

  function describeEvent(ev) {
    if (!ev || typeof ev !== "object") return "Step";
    switch (ev.type) {
      case "BoardTitleSet":
        return "Title: " + ev.title;
      case "UserAdded":
        return "Add user: " + ev.name;
      case "ServiceAdded":
        return "Add service: " + ev.name;
      case "WorkflowAdded":
        return "Add workflow: " + ev.goal;
      case "WorkflowRenamed":
        return "Rename workflow: " + ev.goal;
      case "LaneRenamed":
        return "Rename lane: " + ev.name;
      case "SliceAdded":
        return "Add slice" + (ev.sliceType ? " (" + String(ev.sliceType).toUpperCase() + ")" : "");
      case "SliceRemoved":
        return "Remove SLC" + ev.slc;
      case "CardAdded":
        return "Add " + String(ev.kind || "").toUpperCase() + " " + (ev.title || "");
      case "CardRemoved":
        return "Remove card " + ev.cardId;
      case "CardRenamed":
        return "Rename card: " + ev.title;
      case "EventRenamed":
        return "Rename event: " + ev.newTitle;
      case "PropertyRenamed":
        return (ev.propagated ? "Rename property everywhere: " : "Rename property: ") + ev.oldName + " → " + ev.newName;
      case "CardMovedLane":
        return "Move card to " + ev.lane;
      case "CardPropsSet":
        return "Set properties on " + ev.cardId;
      case "CardCollectionsSet":
        return "Set collections on " + ev.cardId;
      case "ScreenWireSet":
        return "Build screen " + ev.cardId;
      case "MapAdded":
        return "Add MAP (SLC" + ev.slc + ")";
      case "JoinAdded":
        return "Join " + ev.fromId + " → " + ev.toId;
      case "JoinsSet":
        return "Update joins → " + ev.targetId;
      case "GwtTimelineAdded":
        return (ev.isEmd ? "Add EMD GWT" : "Add GWT") + " (SLC" + ev.slc + ")";
      case "BoardSnapshotRecorded":
        return "Edit board";
      default:
        return ev.type || "Step";
    }
  }

  async function bootStaticEventStream() {
    if (typeof document === "undefined") return;
    const root = document.querySelector("main.emd");
    if (!root) return;
    const slices = parseInt(root.style.getPropertyValue("--slices") || "0", 10) || 0;
    if (slices > 0) return;

    const scriptTag = document.getElementById("emd-events");
    let events = null;
    if (scriptTag && scriptTag.textContent.trim()) {
      try {
        const parsed = JSON.parse(scriptTag.textContent);
        events = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.events) ? parsed.events : null;
      } catch (_) {}
    } else if (root.dataset.eventsSrc) {
      try {
        const res = await fetch(root.dataset.eventsSrc, { cache: "no-store" });
        if (res.ok) {
          const parsed = await res.json();
          events = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.events) ? parsed.events : null;
        }
      } catch (_) {}
    } else if (root.dataset.emdSrc && window.emdCompile && typeof window.emdCompile.emdToEvents === "function") {
      try {
        const res = await fetch(root.dataset.emdSrc, { cache: "no-store" });
        if (res.ok) {
          events = window.emdCompile.emdToEvents(await res.text());
        }
      } catch (_) {}
    }

    if (events && events.length) {
      renderEventsToRoot(root, events);
    }
  }

  function escCss(s) {
    if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(s);
    return String(s).replace(/([^a-zA-Z0-9_-])/g, "\\$1");
  }

  function makeGapEl(mode) {
    const gap = document.createElement("div");
    gap.className = "gap";
    if (mode === "shaft") {
      gap.innerHTML = '<div class="arr v"><div class="shaft"></div></div>';
    } else if (mode === "up") {
      gap.innerHTML = '<div class="arr v"><div class="tile arrow-up"></div><div class="shaft"></div></div>';
    } else if (mode === "down") {
      gap.innerHTML = '<div class="arr v"><div class="shaft"></div><div class="tile arrow-down"></div></div>';
    }
    return gap;
  }

  function gapModeOf(gapEl) {
    if (!gapEl) return "none";
    const arr = gapEl.querySelector(":scope > .arr.v");
    if (!arr) return "empty";
    const hasUp = !!arr.querySelector(":scope > .tile.arrow-up");
    const hasDown = !!arr.querySelector(":scope > .tile.arrow-down");
    const hasShaft = !!arr.querySelector(":scope > .shaft");
    if (hasUp && hasShaft) return "up";
    if (hasDown && hasShaft) return "down";
    if (hasShaft) return "shaft";
    return "empty";
  }

  function setTrailingGap(cell, mode) {
    const directGaps = [...cell.children].filter((ch) => ch.classList && ch.classList.contains("gap"));
    if (mode === "none") {
      directGaps.forEach((g) => g.remove());
      return;
    }
    const lastChild = cell.lastElementChild;
    if (directGaps.length === 1 && lastChild === directGaps[0] && gapModeOf(directGaps[0]) === mode) {
      return;
    }
    directGaps.forEach((g) => g.remove());
    cell.appendChild(makeGapEl(mode));
  }

  function reconcileCorridors(root) {
    if (!root || typeof root.querySelector !== "function") return false;
    const board = root.querySelector(".board");
    if (!board) return false;

    const joinsAttr = root.getAttribute("data-joins") || "";
    const incomingRmoToScr = new Set();
    const incomingErrToScr = new Set();
    joinsAttr.split(",").forEach((pair) => {
      const idx = pair.indexOf(":");
      if (idx <= 0) return;
      const fromId = pair.slice(0, idx).trim();
      const toId = pair.slice(idx + 1).trim();
      if (!fromId || !toId) return;
      const src =
        board.querySelector("#" + escCss(fromId)) ||
        (typeof document !== "undefined" ? document.getElementById(fromId) : null);
      if (!src) return;
      if (src.classList.contains("rmo")) incomingRmoToScr.add(toId);
      else if (src.classList.contains("err")) incomingErrToScr.add(toId);
    });

    const ubaBySlc = new Map();
    const mbaBySlc = new Map();
    const lbaBySlc = new Map();
    const sliceNums = new Set();

    [...board.children].forEach((cell) => {
      if (!cell || !cell.classList || !cell.dataset || !cell.dataset.slc) return;
      const slc = parseInt(cell.dataset.slc, 10);
      if (!Number.isFinite(slc) || slc < 1) return;
      sliceNums.add(slc);
      if (cell.classList.contains("uba")) {
        if (!ubaBySlc.has(slc)) ubaBySlc.set(slc, []);
        ubaBySlc.get(slc).push(cell);
      } else if (cell.classList.contains("mba")) {
        mbaBySlc.set(slc, cell);
      } else if (cell.classList.contains("lba")) {
        if (!lbaBySlc.has(slc)) lbaBySlc.set(slc, []);
        lbaBySlc.get(slc).push(cell);
      }
    });

    sliceNums.forEach((slc) => {
      const mba = mbaBySlc.get(slc) || null;
      if (mba && mba.querySelector(":scope > .emd-edit-type")) return;

      const mbaArt = mba ? mba.querySelector(":scope > article.com, :scope > article.rmo") : null;
      if (mba && mbaArt) {
        const directGaps = [...mba.children].filter((ch) => ch.classList && ch.classList.contains("gap"));
        const lowerGap = directGaps.length >= 2 ? directGaps[directGaps.length - 1] : null;
        if (lowerGap) {
          const mapNodes = [...mba.children].filter(
            (ch) =>
              (ch.tagName === "P" && ch.classList.contains("map")) ||
              (ch.classList.contains("emd-edit-part") && ch.querySelector(":scope > p.map"))
          );
          mapNodes.forEach((mn) => {
            if (lowerGap.compareDocumentPosition(mn) & 4) {
              // mn follows lowerGap -> move before lowerGap
              lowerGap.before(mn);
            }
          });
        }
      }

      const mbaHasCom = !!(mba && mba.querySelector(":scope > article.com"));
      const mbaHasRmo = !!(mba && mba.querySelector(":scope > article.rmo"));

      const ubaCells = ubaBySlc.get(slc) || [];
      let topActiveUba = -1;
      ubaCells.forEach((cell, idx) => {
        const hasGearDock = !!cell.querySelector(":scope > .gear-dock");
        if (hasGearDock) {
          if (topActiveUba < 0) topActiveUba = idx;
          return;
        }
        const proDock = cell.querySelector(":scope > .pro-dock");
        if (proDock) {
          const hasHalf = !!proDock.querySelector("article.pro");
          if (hasHalf) {
            setTrailingGap(cell, "shaft");
            if (topActiveUba < 0) topActiveUba = idx;
          }
          return;
        }
        const arts = [...cell.children].filter(
          (ch) => ch.tagName === "ARTICLE" && (ch.classList.contains("scr") || ch.classList.contains("pro"))
        );
        if (!arts.length) return;
        let mode = "none";
        if (mbaHasCom) mode = "shaft";
        else if (mbaHasRmo) mode = "up";
        else if (arts.some((a) => a.id && incomingRmoToScr.has(a.id))) mode = "up";
        else if (arts.some((a) => a.id && incomingErrToScr.has(a.id))) mode = "shaft";
        setTrailingGap(cell, mode);
        if (mode !== "none" && topActiveUba < 0) topActiveUba = idx;
      });

      ubaCells.forEach((cell, idx) => {
        if (cell.querySelector(":scope > article, :scope > .gear-dock, :scope > .pro-dock")) return;
        if (topActiveUba >= 0 && idx > topActiveUba) {
          setTrailingGap(cell, "shaft");
        } else if (cell.childNodes.length) {
          cell.replaceChildren();
        }
      });

      const lbaCells = lbaBySlc.get(slc) || [];
      let bottomActiveLba = -1;
      for (let i = lbaCells.length - 1; i >= 0; i -= 1) {
        if (lbaCells[i].querySelector(":scope > article.evt, :scope > article.err")) {
          bottomActiveLba = i;
          break;
        }
      }
      lbaCells.forEach((cell, idx) => {
        if (cell.querySelector(":scope > article")) return;
        if (bottomActiveLba >= 0 && idx < bottomActiveLba) {
          setTrailingGap(cell, "shaft");
        } else if (cell.childNodes.length) {
          cell.replaceChildren();
        }
      });
    });

    return true;
  }

  function collectWireProps(node, out) {
    if (!node || typeof node !== "object") return;
    if (node.dataProp && String(node.dataProp).trim()) {
      out.add(String(node.dataProp).trim());
    }
    if (Array.isArray(node.children)) node.children.forEach((c) => collectWireProps(c, out));
    if (node.type === "table") {
      (node.headers || []).forEach((h) => collectTableCellProps(h, out));
      (node.rows || []).forEach((row) => (row || []).forEach((c) => collectTableCellProps(c, out)));
    }
  }

  function collectTableCellProps(cell, out) {
    if (!cell || typeof cell !== "object") return;
    if (cell.dataProp && String(cell.dataProp).trim()) out.add(String(cell.dataProp).trim());
    if (cell.content) collectTableCellProps(cell.content, out);
    if (cell.type) collectWireProps(cell, out);
  }

  function collectCollectionsProps(cols, out) {
    (cols || []).forEach((col) => {
      (col && col.headers ? col.headers : []).forEach((h) => {
        if (String(h || "").trim()) out.add(String(h).trim());
      });
      (col && col.rows ? col.rows : []).forEach((row) => {
        (row || []).forEach((cell) => {
          if (cell && typeof cell === "object" && cell.name && String(cell.name).trim()) {
            out.add(String(cell.name).trim());
          }
        });
      });
    });
  }

  function cardPropNames(card) {
    const out = new Set();
    if (!card) return out;
    (card.props || []).forEach((p) => {
      if (p && String(p.name || "").trim()) out.add(String(p.name).trim());
    });
    collectCollectionsProps(card.collections, out);
    if (card.wire) collectWireProps(card.wire, out);
    return out;
  }

  function parseMapRulesText(text) {
    const out = [];
    String(text || "")
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean)
      .forEach((chunk) => {
        const arrow = chunk.includes("→") ? "→" : chunk.includes("->") ? "->" : "";
        if (!arrow) return;
        const idx = chunk.indexOf(arrow);
        let left = chunk.slice(0, idx).trim();
        const right = chunk.slice(idx + arrow.length).trim();
        const colon = left.indexOf(":");
        if (colon >= 0) left = left.slice(colon + 1).trim();
        const splitList = (s) => s.split(",").map((x) => x.trim()).filter(Boolean);
        const ins = splitList(left);
        const outs = splitList(right);
        if (ins.length && outs.length) out.push([ins, outs]);
      });
    return out;
  }

  function renamePropInTableCell(cell, oldT, newT) {
    if (!cell || typeof cell !== "object") return 0;
    let count = 0;
    if (cell.dataProp && String(cell.dataProp).trim() === oldT) {
      cell.dataProp = newT;
      count += 1;
    }
    if (cell.content) count += renamePropInTableCell(cell.content, oldT, newT);
    if (cell.type) count += renamePropInWire(cell, oldT, newT);
    return count;
  }

  function renamePropInWire(node, oldName, newName) {
    const oldT = String(oldName || "").trim();
    const newT = String(newName || "").trim();
    if (!node || typeof node !== "object" || !oldT || !newT) return 0;
    let count = 0;
    if (node.dataProp && String(node.dataProp).trim() === oldT) {
      node.dataProp = newT;
      count += 1;
    }
    if (Array.isArray(node.children)) {
      node.children.forEach((c) => { count += renamePropInWire(c, oldT, newT); });
    }
    if (node.type === "table") {
      (node.headers || []).forEach((h) => { count += renamePropInTableCell(h, oldT, newT); });
      (node.rows || []).forEach((row) => {
        (row || []).forEach((cell) => { count += renamePropInTableCell(cell, oldT, newT); });
      });
    }
    return count;
  }

  function renamePropInCollections(cols, oldName, newName) {
    const oldT = String(oldName || "").trim();
    const newT = String(newName || "").trim();
    if (!Array.isArray(cols) || !oldT || !newT) return 0;
    let count = 0;
    cols.forEach((col) => {
      if (col && Array.isArray(col.headers)) {
        col.headers = col.headers.map((h) => {
          if (String(h || "").trim() === oldT) {
            count += 1;
            return newT;
          }
          return h;
        });
      }
      if (col && Array.isArray(col.rows)) {
        col.rows.forEach((row) => {
          (row || []).forEach((cell) => {
            if (cell && typeof cell === "object" && String(cell.name || "").trim() === oldT) {
              cell.name = newT;
              count += 1;
            }
          });
        });
      }
    });
    return count;
  }

  function renamePropInMapText(text, oldName, newName) {
    const oldT = String(oldName || "").trim();
    const newT = String(newName || "").trim();
    if (!oldT || !newT) return null;
    let changed = false;
    const out = [];
    String(text || "")
      .split(";")
      .forEach((raw) => {
        const t = raw.trim();
        if (!t) return;
        const arrow = t.includes("→") ? "→" : t.includes("->") ? "->" : "";
        if (!arrow) {
          out.push(t);
          return;
        }
        const idx = t.indexOf(arrow);
        const lhsFull = t.slice(0, idx);
        const rhsRaw = t.slice(idx + arrow.length);
        const colon = lhsFull.indexOf(":");
        const prefix = colon >= 0 ? lhsFull.slice(0, colon).trim() : null;
        const lhsProps = colon >= 0 ? lhsFull.slice(colon + 1) : lhsFull;
        const rw = (s) =>
          s
            .split(",")
            .map((tok) => {
              const x = tok.trim();
              if (x === oldT) {
                changed = true;
                return newT;
              }
              return x;
            })
            .filter(Boolean)
            .join(", ");
        const lNew = rw(lhsProps);
        const rNew = rw(rhsRaw);
        out.push(prefix ? `${prefix}: ${lNew} ${arrow} ${rNew}` : `${lNew} ${arrow} ${rNew}`);
      });
    return changed ? out.join("; ") : null;
  }

  function stateHasPropAnywhere(state, propName) {
    const target = String(propName || "").trim();
    if (!target || !state) return false;
    const cards = Object.values(state.cardsById || {});
    for (const c of cards) {
      if (cardPropNames(c).has(target)) return true;
    }
    for (const m of state.maps || []) {
      for (const [ins, outs] of parseMapRulesText(m && m.text)) {
        if (ins.includes(target) || outs.includes(target)) return true;
      }
    }
    for (const g of state.gwts || []) {
      for (const gc of (g && g.cards) || []) {
        if ((gc.props || []).some((p) => p && String(p.name || "").trim() === target)) return true;
        const cp = new Set();
        collectCollectionsProps(gc.collections, cp);
        if (cp.has(target)) return true;
      }
    }
    return false;
  }

  function analyzePropertyRename(state, cardId, oldName, newName) {
    const oldT = String(oldName || "").trim();
    const newT = String(newName || "").trim();
    if (!oldT || !newT || oldT === newT) {
      return {
        oldName: oldT,
        newName: newT,
        oldNameUnique: false,
        newNameUnique: false,
        propagated: false,
        reason: "Old and new property names must be non-empty and different.",
        affectedCards: 0,
        affectedWireframes: 0,
        affectedMaps: 0,
        affectedGwts: 0,
      };
    }

    const allCards = Object.values((state && state.cardsById) || {});
    const carriers = allCards.filter((c) => c && cardPropNames(c).has(oldT));
    let oldNameUnique = true;
    if (carriers.length > 1) {
      const posById = new Map(carriers.map((c, idx) => [c.id, idx]));
      const parent = carriers.map((_, i) => i);
      const find = (x) => (parent[x] === x ? x : (parent[x] = find(parent[x])));
      const union = (a, b) => {
        const ra = find(a);
        const rb = find(b);
        if (ra !== rb) parent[rb] = ra;
      };
      const bySlc = new Map();
      const byTitle = new Map();
      carriers.forEach((c, idx) => {
        if (bySlc.has(c.slc)) union(idx, bySlc.get(c.slc));
        else bySlc.set(c.slc, idx);
        const t = String(c.title || "").trim();
        if (t) {
          const tk = `${c.kind}::${t}`;
          if (byTitle.has(tk)) union(idx, byTitle.get(tk));
          else byTitle.set(tk, idx);
        }
      });
      (state.joins || []).forEach((pair) => {
        const [f, t] = String(pair || "").split(":");
        if (posById.has(f) && posById.has(t)) union(posById.get(f), posById.get(t));
      });
      findProPairs(state).forEach((pair) => {
        if (posById.has(pair.leftProId) && posById.has(pair.rightProId)) {
          union(posById.get(pair.leftProId), posById.get(pair.rightProId));
        }
      });
      const evtRoots = new Set();
      const allRoots = new Set();
      carriers.forEach((c, idx) => {
        const r = find(idx);
        allRoots.add(r);
        if (c.kind === "evt") evtRoots.add(r);
      });
      oldNameUnique = (evtRoots.size ? evtRoots.size : allRoots.size) <= 1;
    }

    const newNameUnique = !stateHasPropAnywhere(state, newT);
    const propagated = oldNameUnique && newNameUnique;
    let reason = "";
    if (propagated) {
      reason = `'${oldT}' and '${newT}' are both unique in the Event Model — propagating everywhere.`;
    } else if (!oldNameUnique && !newNameUnique) {
      reason = `Renamed on ${cardId} only: '${oldT}' appears in multiple disconnected lineages and '${newT}' already exists in the EMD.`;
    } else if (!oldNameUnique) {
      reason = `Renamed on ${cardId} only: '${oldT}' is not unique across the Event Model (used in multiple disconnected EVT lineages).`;
    } else {
      reason = `Renamed on ${cardId} only: '${newT}' already exists elsewhere in the Event Model.`;
    }

    let affectedCards = 0;
    let affectedWireframes = 0;
    let affectedMaps = 0;
    let affectedGwts = 0;
    if (propagated) {
      allCards.forEach((c) => {
        const cp = new Set();
        collectCollectionsProps(c.collections, cp);
        if ((c.props || []).some((p) => p && String(p.name || "").trim() === oldT) || cp.has(oldT)) {
          affectedCards += 1;
        }
        const wp = new Set();
        if (c.wire) collectWireProps(c.wire, wp);
        if (wp.has(oldT)) affectedWireframes += 1;
      });
      (state.maps || []).forEach((m) => {
        if (renamePropInMapText(m && m.text, oldT, newT) != null) affectedMaps += 1;
      });
      (state.gwts || []).forEach((g) => {
        const has = ((g && g.cards) || []).some((gc) => {
          if ((gc.props || []).some((p) => p && String(p.name || "").trim() === oldT)) return true;
          const cp = new Set();
          collectCollectionsProps(gc.collections, cp);
          return cp.has(oldT);
        });
        if (has) affectedGwts += 1;
      });
    } else if (cardId && state && state.cardsById && state.cardsById[cardId]) {
      affectedCards = 1;
    }

    return {
      oldName: oldT,
      newName: newT,
      oldNameUnique,
      newNameUnique,
      propagated,
      reason,
      affectedCards,
      affectedWireframes,
      affectedMaps,
      affectedGwts,
    };
  }

  function wireSearchEntries(node, out) {
    if (!node || typeof node !== "object") return;
    if (node.type === "table") {
      (node.headers || []).forEach((h) => tableCellSearchEntries(h, out));
      (node.rows || []).forEach((r) => (r || []).forEach((c) => tableCellSearchEntries(c, out)));
      return;
    }
    const dprop = String(node.dataProp || "").trim();
    const textParts = [node.caption, node.legend, node.text, node.value, node.selected]
      .concat(Array.isArray(node.options) ? node.options : [])
      .filter(Boolean)
      .map((s) => String(s).trim());
    const blob = textParts.join(" ");
    const val = String(node.value || node.text || node.selected || "").trim();
    if (dprop || blob) out.push([dprop, val, blob]);
    if (Array.isArray(node.children)) node.children.forEach((c) => wireSearchEntries(c, out));
  }

  function tableCellSearchEntries(cell, out) {
    if (!cell || typeof cell !== "object") {
      if (typeof cell === "string" && cell.trim()) out.push(["", cell.trim(), cell.trim()]);
      return;
    }
    if (cell.type) {
      wireSearchEntries(cell, out);
      return;
    }
    const dprop = String(cell.dataProp || "").trim();
    const val = String(cell.text || cell.value || "").trim();
    if (cell.content) {
      const inner = [];
      tableCellSearchEntries(cell.content, inner);
      if (inner.length) {
        inner.forEach(([p, v, d]) => out.push([p || dprop, v, d]));
        return;
      }
    }
    if (dprop || val) out.push([dprop, val, val || dprop]);
  }

  function searchBoardState(state, query) {
    const q = String(query || "").trim().toLowerCase();
    if (!q || !state) return [];
    const matches = [];
    const seen = new Set();
    const add = (m) => {
      const k = `${m.matchKind}|${m.cardId || ""}|${m.prop || ""}|${m.value || ""}|${m.slc}`;
      if (seen.has(k)) return;
      seen.add(k);
      matches.push(m);
    };

    (state.wfls || []).forEach((w, wIdx) => {
      if (String(w.goal || "").toLowerCase().includes(q)) {
        const slc = Math.max(1, Number(w.start) || 1);
        add({
          matchKind: "workflow",
          slc,
          wflIndex: wIdx,
          label: `WFL${w.n}: ${w.goal}`,
          matchText: w.goal,
        });
      }
    });
    (state.usrs || []).forEach((u) => {
      if (String(u.name || "").toLowerCase().includes(q)) {
        add({ matchKind: "lane", slc: 0, band: "usr", lane: u.lane, label: `USR: ${u.name}`, matchText: u.name });
      }
    });
    (state.svcs || []).forEach((s) => {
      if (String(s.name || "").toLowerCase().includes(q)) {
        add({ matchKind: "lane", slc: 0, band: "svc", lane: s.lane, label: `SVC: ${s.name}`, matchText: s.name });
      }
    });

    Object.values(state.cardsById || {}).forEach((card) => {
      if (!card) return;
      const kindU = String(card.kind || "").toUpperCase();
      if (String(card.title || "").toLowerCase().includes(q)) {
        add({
          matchKind: "card",
          slc: card.slc,
          cardId: card.id,
          cardKind: card.kind,
          cardTitle: card.title,
          band: card.band,
          lane: card.lane,
          label: `${kindU} ${card.title} (SLC${sliceLabel(card.slc, state.wfls || [])})`,
          matchText: card.title,
        });
      }
      (card.props || []).forEach((p) => {
        const pn = String((p && p.name) || "");
        const pv = String((p && p.value) || "");
        if (pn.toLowerCase().includes(q) || pv.toLowerCase().includes(q)) {
          add({
            matchKind: "prop",
            slc: card.slc,
            cardId: card.id,
            cardKind: card.kind,
            cardTitle: card.title,
            prop: pn,
            value: pv,
            band: card.band,
            lane: card.lane,
            label: pv.trim() ? `${card.title}: ${pn} = ${pv} · ${kindU}` : `${card.title}: ${pn} · ${kindU}`,
            matchText: `${pn} ${pv}`,
          });
        }
      });
      (card.collections || []).forEach((col) => {
        if (String((col && col.caption) || "").toLowerCase().includes(q)) {
          add({
            matchKind: "card",
            slc: card.slc,
            cardId: card.id,
            cardKind: card.kind,
            cardTitle: card.title,
            label: `${kindU} ${card.title}: ${col.caption}`,
            matchText: col.caption,
          });
        }
        ((col && col.rows) || []).forEach((row) => {
          (row || []).forEach((cell, ci) => {
            const pname = String(
              (cell && typeof cell === "object" && cell.name) || (col.headers && col.headers[ci]) || ""
            ).trim();
            const val = String(cell && typeof cell === "object" ? cell.value || "" : cell || "").trim();
            if (pname.toLowerCase().includes(q) || val.toLowerCase().includes(q)) {
              if (pname) {
                add({
                  matchKind: "prop",
                  slc: card.slc,
                  cardId: card.id,
                  cardKind: card.kind,
                  cardTitle: card.title,
                  prop: pname,
                  value: val,
                  label: `${card.title}: ${pname} = ${val} · ${kindU}`,
                  matchText: `${pname} ${val}`,
                });
              }
            }
          });
        });
      });
      if (card.wire) {
        const entries = [];
        wireSearchEntries(card.wire, entries);
        entries.forEach(([dprop, dval, blob]) => {
          if (dprop.toLowerCase().includes(q) || dval.toLowerCase().includes(q) || blob.toLowerCase().includes(q)) {
            if (dprop) {
              add({
                matchKind: "prop",
                slc: card.slc,
                cardId: card.id,
                cardKind: card.kind,
                cardTitle: card.title,
                prop: dprop,
                value: dval,
                label: dval ? `${card.title}: ${dprop} = ${dval} · SCR` : `${card.title}: ${dprop} · SCR`,
                matchText: blob,
              });
            } else {
              add({
                matchKind: "card",
                slc: card.slc,
                cardId: card.id,
                cardKind: card.kind,
                cardTitle: card.title,
                label: `SCR ${card.title} (${blob})`,
                matchText: blob,
              });
            }
          }
        });
      }
    });

    (state.maps || []).forEach((m) => {
      if (String((m && m.text) || "").toLowerCase().includes(q)) {
        add({
          matchKind: "map",
          slc: m.slc,
          label: `MAP (SLC${sliceLabel(m.slc, state.wfls || [])}): ${m.text}`,
          matchText: m.text,
        });
      }
    });

    (state.gwts || []).forEach((g) => {
      ((g && g.cards) || []).forEach((gc) => {
        const hit =
          String((gc && gc.title) || "").toLowerCase().includes(q) ||
          ((gc && gc.props) || []).some(
            (p) =>
              String((p && p.name) || "").toLowerCase().includes(q) ||
              String((p && p.value) || "").toLowerCase().includes(q)
          );
        if (hit) {
          add({
            matchKind: "gwt",
            slc: g.slc,
            cardKind: gc.kind,
            cardTitle: gc.title,
            label: `GWT (SLC${sliceLabel(g.slc, state.wfls || [])}) ${gc.title}`,
            matchText: gc.title,
          });
        }
      });
    });

    matches.sort((a, b) => (Number(a.slc) || 0) - (Number(b.slc) || 0));
    return matches;
  }

  const api = {
    createEmptyState,
    applyEvent,
    projectEvents,
    renderStateToBoardHtml,
    renderEventsToRoot,
    renderWireNode,
    reconcileCorridors,
    findProPairs,
    isProSeam,
    sliceLabel,
    ensureDefaultProLane,
    rmoSvcViolations,
    analyzePropertyRename,
    renamePropInWire,
    renamePropInCollections,
    renamePropInMapText,
    searchBoardState,
    PRO_HALF_LEFT_SVG,
    PRO_HALF_RIGHT_SVG,
    describeEvent,
    kebab,
    laneKeyOf,
  };

  if (typeof window !== "undefined") {
    window.emdBuilder = api;
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", bootStaticEventStream);
    } else {
      bootStaticEventStream();
    }
  }
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})();
