/**
 * Core Event Model Information Correctness Analyzer.
 * Walks the value chain left to right to detect unsourced values and broken connectors.
 *
 * Dual-mode: window.emdAnalyzerCore (browser) + module.exports (Node.js).
 */
(function () {
  function parseMapRules(text) {
    const chunks = String(text || "")
      .split(";")
      .map((c) => c.trim())
      .filter(Boolean);
    const rules = [];
    for (const chunk of chunks) {
      const raw = chunk.replace(/\s+/g, " ").trim();
      let idx = raw.indexOf("→");
      let sepLen = 1;
      if (idx < 0) {
        idx = raw.indexOf("->");
        sepLen = 2;
      }
      if (idx < 0) continue;
      let left = raw.slice(0, idx).trim();
      const right = raw.slice(idx + sepLen).trim();
      const colon = left.indexOf(":");
      if (colon >= 0) left = left.slice(colon + 1).trim();
      const split = (s) =>
        s
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean);
      const inputs = split(left);
      const outputs = split(right);
      if (inputs.length && outputs.length) rules.push({ inputs, outputs });
    }
    return rules;
  }

  function parseMapNote(text) {
    const rules = parseMapRules(text);
    if (!rules.length) return { inputs: [], outputs: [] };
    return {
      inputs: [...new Set(rules.flatMap((r) => r.inputs))],
      outputs: [...new Set(rules.flatMap((r) => r.outputs))],
    };
  }

  function isMintedIdProp(prop) {
    const p = String(prop || "").trim();
    return (
      p === "id" ||
      p.endsWith("Id") ||
      p.endsWith("Token") ||
      p.endsWith("_id") ||
      p.endsWith("_token")
    );
  }

  function isEvtKeyProp(prop) {
    const p = String(prop || "").trim();
    if (!p || p.toLowerCase() === "errorcode" || p.toLowerCase() === "error_code") return false;
    return isMintedIdProp(p) || p === "poNumber" || p.endsWith("Number") || p === "sku" || p === "room";
  }

  function isDerivableEvtPropName(prop) {
    const norm = String(prop || "").trim().toLowerCase().replace(/[_-]/g, "");
    if (!norm || isEvtKeyProp(prop)) return false;
    const exact = new Set([
      "status",
      "state",
      "completed",
      "iscompleted",
      "done",
      "isdone",
      "paid",
      "ispaid",
      "deleted",
      "isdeleted",
      "cancelled",
      "iscancelled",
      "canceled",
      "iscanceled",
      "active",
      "isactive",
      "closed",
      "isclosed",
      "open",
      "isopen",
      "valid",
      "isvalid",
      "count",
      "total",
      "subtotal",
      "grandtotal",
      "runningtotal",
      "balance",
      "votecount",
      "itemcount",
      "totalamount",
      "totalprice",
      "score",
      "length",
      "snakelength",
      "alive",
      "isalive",
    ]);
    if (exact.has(norm)) return true;
    if (
      (norm.endsWith("count") || norm.endsWith("total") || norm.endsWith("balance")) &&
      norm !== "discount" &&
      norm !== "account"
    ) {
      return true;
    }
    return false;
  }

  function primaryKeySiteOfEvt(card) {
    const sites = Array.isArray(card && card.sites) ? card.sites : [];
    return sites.find((s) => isEvtKeyProp(s.prop) && String(s.value || "").trim() !== "") || null;
  }

  function normSvcLane(lane) {
    return String(lane || "").trim().toLowerCase();
  }

  function isErrDiagnosticProp(prop) {
    const p = String(prop || "").trim().toLowerCase();
    return p === "message" || p === "error" || p === "reason" || p === "code" || p === "detail";
  }

  function applyMapOutputs(mapTexts, sourceNames) {
    const out = new Set();
    if (!mapTexts) return out;
    const list = Array.isArray(mapTexts) ? mapTexts : [mapTexts];
    for (const txt of list) {
      for (const { inputs, outputs } of parseMapRules(txt)) {
        if (!inputs.length || !outputs.length) continue;
        if (inputs.some((inp) => sourceNames.has(inp))) {
          outputs.forEach((o) => out.add(o));
        }
      }
    }
    return out;
  }

  function siteMatches(sources, mapOutputs, prop, value) {
    if (mapOutputs.has(prop)) return true;
    const val = String(value == null ? "" : value).trim();
    if (!val) {
      return sources.some((s) => s.prop === prop);
    }
    return sources.some((s) => s.prop === prop && (!s.value || s.value === val));
  }

  function siteKey(cardId, prop, value) {
    return `${cardId}\0${prop}\0${String(value == null ? "" : value).trim()}`;
  }

  function findProPairs(cards, slices) {
    const pairs = [];
    for (let s = 1; s < slices; s += 1) {
      const rmo = cards.find((c) => c.slc === s && c.band === "mba" && c.kind === "rmo");
      const com = cards.find((c) => c.slc === s + 1 && c.band === "mba" && c.kind === "com");
      if (!rmo || !com) continue;
      const leftPros = cards.filter((c) => c.slc === s && c.band === "uba" && c.kind === "pro");
      for (const lp of leftPros) {
        const rp = cards.find(
          (c) => c.slc === s + 1 && c.band === "uba" && c.kind === "pro" && c.lane === lp.lane
        );
        if (rp) {
          pairs.push({
            leftSlc: s,
            rightSlc: s + 1,
            lane: lp.lane || "",
            leftProId: lp.id,
            rightProId: rp.id,
            rmoId: rmo.id,
            comId: com.id,
          });
        }
      }
    }
    return pairs;
  }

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

  /**
   * Analyze normalized board input:
   * {
   *   slices: number,
   *   wfls?: [{ n, start, end, goal }],
   *   cards: [{ id, slc, band, lane, kind, title, sites: [{ prop, value, dataClass }] }],
   *   joins: [{ fromId, toId }],
   *   maps: [{ slc, text }]
   * }
   */
  function analyzeState(input) {
    const cards = Array.isArray(input && input.cards) ? input.cards : [];
    const joins = Array.isArray(input && input.joins) ? input.joins : [];
    const maps = Array.isArray(input && input.maps) ? input.maps : [];
    const wfls = Array.isArray(input && input.wfls) ? input.wfls : [];
    const lbl = (s) => sliceLabel(s, wfls);
    const slices = Math.max(
      Number(input && input.slices) || 0,
      cards.reduce((m, c) => Math.max(m, Number(c.slc) || 0), 0)
    );

    const cardById = new Map();
    cards.forEach((c) => {
      if (c && c.id) cardById.set(c.id, c);
    });

    const mapBySlc = new Map();
    maps.forEach((m) => {
      if (m && m.slc) {
        const slc = Number(m.slc);
        if (!mapBySlc.has(slc)) mapBySlc.set(slc, []);
        mapBySlc.get(slc).push(String(m.text || ""));
      }
    });

    const issues = [];
    const errorSiteKeys = new Set();
    const errorCardIds = new Set();
    const errorJoinKeys = new Set(); // "fromId:toId"
    const errorLocalPairs = new Set(); // "cardA:cardB" (directed/undirected)

    function markLocalPair(aId, bId) {
      if (!aId || !bId) return;
      errorLocalPairs.add(`${aId}:${bId}`);
      errorLocalPairs.add(`${bId}:${aId}`);
    }

    const joinsTo = new Map(); // toId -> [{ fromId, toId, pairKey }]

    // 1. Structural & causal join checks
    for (const j of joins) {
      const fromId = String((j && j.fromId) || "").trim();
      const toId = String((j && j.toId) || "").trim();
      if (!fromId || !toId) continue;
      const pairKey = `${fromId}:${toId}`;
      const fromCard = cardById.get(fromId);
      const toCard = cardById.get(toId);
      if (!fromCard) {
        errorJoinKeys.add(pairKey);
        issues.push({
          severity: "error",
          kind: "dangling-join",
          cardId: toId,
          slc: toCard ? toCard.slc : 0,
          slcLabel: toCard ? lbl(toCard.slc) : "",
          prop: "",
          value: "",
          joinKeys: [pairKey],
          localBand: null,
          message: `Broken connector: missing source '${fromId}' for '${toId}'`,
          hint: `Remove the dangling join '${fromId}:${toId}' with edit_set_joins or supply a valid source cardId.`,
        });
        continue;
      }
      if (!toCard) {
        errorJoinKeys.add(pairKey);
        issues.push({
          severity: "error",
          kind: "dangling-join",
          cardId: fromId,
          slc: fromCard.slc,
          slcLabel: lbl(fromCard.slc),
          prop: "",
          value: "",
          joinKeys: [pairKey],
          localBand: null,
          message: `Broken connector: missing target '${toId}' from '${fromId}'`,
          hint: `Remove the dangling join '${fromId}:${toId}' or restore target card '${toId}'.`,
        });
        continue;
      }

      if (fromCard.slc >= toCard.slc) {
        errorJoinKeys.add(pairKey);
        errorCardIds.add(toCard.id);
        issues.push({
          severity: "error",
          kind: "backward-join",
          cardId: toCard.id,
          slc: toCard.slc,
          slcLabel: lbl(toCard.slc),
          prop: "",
          value: "",
          joinKeys: [pairKey],
          localBand: null,
          message: `Connector from '${fromCard.title}' (SLC${lbl(fromCard.slc)}) to '${toCard.title}' (SLC${lbl(toCard.slc)}) must flow strictly left → right`,
          hint:
            fromCard.slc === toCard.slc
              ? `Remove this intra-slice join using edit_set_joins (within-slice SCR->COM, COM->EVT, and RMO->SCR edges are implicit).`
              : `Move target slice right of SLC${lbl(fromCard.slc)} or remove the backward join with edit_set_joins.`,
        });
      }

      if (!joinsTo.has(toId)) joinsTo.set(toId, []);
      joinsTo.get(toId).push({ fromId, toId, pairKey, fromCard });
    }

    // Multi-SVC RMO violations
    for (const card of cards) {
      if (card.band !== "mba" || card.kind !== "rmo") continue;
      const incoming = joinsTo.get(card.id) || [];
      const svcLanes = new Set();
      const evtJoinKeys = [];
      for (const item of incoming) {
        const fc = item.fromCard;
        if (fc.kind === "evt" && fc.lane && String(fc.lane).trim()) {
          svcLanes.add(String(fc.lane).trim());
          evtJoinKeys.push(item.pairKey);
        }
      }
      if (svcLanes.size > 1) {
        evtJoinKeys.forEach((k) => errorJoinKeys.add(k));
        errorCardIds.add(card.id);
        issues.push({
          severity: "error",
          kind: "multi-svc-rmo",
          cardId: card.id,
          slc: card.slc,
          slcLabel: lbl(card.slc),
          prop: "",
          value: "",
          joinKeys: evtJoinKeys,
          localBand: null,
          message: `Read model '${card.title}' (SLC${lbl(card.slc)}) projects events from ${svcLanes.size} services — use a PRO processor to cross service boundaries`,
          hint: `Keep only EVTs from a single SVC in RMO '${card.title}' (edit_set_joins) and use add_processor_unit to bridge another SVC.`,
        });
      }
    }

    const proPairs = findProPairs(cards, slices);

    // 2-5. Value-chain correctness per card
    for (const card of cards) {
      const sites = Array.isArray(card.sites) ? card.sites : [];
      if (!sites.length) continue;

      if (card.band === "mba" && card.kind === "rmo") {
        const incoming = joinsTo.get(card.id) || [];
        const sources = [];
        const evtJoinKeys = [];
        for (const item of incoming) {
          if (item.fromCard.slc < card.slc) {
            evtJoinKeys.push(item.pairKey);
            sources.push(...(item.fromCard.sites || []));
          }
        }
        for (const prev of cards) {
          if (prev.band === "mba" && prev.kind === "rmo" && prev.title === card.title && prev.slc < card.slc) {
            sources.push(...(prev.sites || []));
          }
        }
        const srcNames = new Set(sources.map((s) => s.prop));
        const mapOutputs = applyMapOutputs(mapBySlc.get(card.slc), srcNames);

        for (const s of sites) {
          if (!siteMatches(sources, mapOutputs, s.prop, s.value)) {
            errorSiteKeys.add(siteKey(card.id, s.prop, s.value));
            errorCardIds.add(card.id);
            evtJoinKeys.forEach((k) => errorJoinKeys.add(k));
            issues.push({
              severity: "error",
              kind: "unsourced-rmo-value",
              cardId: card.id,
              slc: card.slc,
              slcLabel: lbl(card.slc),
              prop: s.prop,
              value: s.value,
              joinKeys: [...evtJoinKeys],
              localBand: null,
              message: `No source for '${s.prop}' (${s.value}) in the EMD (RMO '${card.title}' in SLC${lbl(card.slc)})`,
              hint: `Wire an upstream EVT carrying '${s.prop}' into RMO '${card.title}' via edit_set_joins, or add a MAP note in SLC${lbl(card.slc)}.`,
            });
          }
        }
      } else if (card.band === "lba" && (card.kind === "evt" || card.kind === "err")) {
        const com = cards.find((c) => c.slc === card.slc && c.band === "mba" && c.kind === "com");
        const sources = com ? [...(com.sites || [])] : [];
        const srcNames = new Set(sources.map((s) => s.prop));
        const mapOutputs = applyMapOutputs(mapBySlc.get(card.slc), srcNames);
        const sameSvcPrevEvts =
          card.kind === "evt"
            ? cards.filter(
                (p) =>
                  p.slc < card.slc &&
                  p.band === "lba" &&
                  p.kind === "evt" &&
                  normSvcLane(p.lane) === normSvcLane(card.lane)
              )
            : [];
        const prevSvcPropNames = new Set();
        for (const pe of sameSvcPrevEvts) {
          for (const ps of pe.sites || []) {
            if (ps && ps.prop) prevSvcPropNames.add(ps.prop);
          }
        }
        const comProPair = com ? proPairs.find((p) => p.comId === com.id) : null;
        const comProIncomingSvcs = comProPair
          ? new Set(
              (joinsTo.get(comProPair.rmoId) || [])
                .map((item) => item.fromCard)
                .filter((fc) => fc && fc.kind === "evt")
                .map((fc) => normSvcLane(fc.lane))
            )
          : null;
        const isCrossSvcProEvt =
          Boolean(comProPair) &&
          comProIncomingSvcs &&
          comProIncomingSvcs.size > 0 &&
          (!comProIncomingSvcs.has(normSvcLane(card.lane)) || comProIncomingSvcs.size > 1);
        const cardSlcMaps = (mapBySlc.get(card.slc) || []).flatMap((txt) => parseMapRules(txt));

        for (const s of sites) {
          if (card.kind === "err" && isErrDiagnosticProp(s.prop)) continue;
          if (!siteMatches(sources, mapOutputs, s.prop, s.value)) {
            errorSiteKeys.add(siteKey(card.id, s.prop, s.value));
            errorCardIds.add(card.id);
            if (com) markLocalPair(com.id, card.id);
            issues.push({
              severity: "error",
              kind: "unsourced-evt-value",
              cardId: card.id,
              slc: card.slc,
              slcLabel: lbl(card.slc),
              prop: s.prop,
              value: s.value,
              joinKeys: [],
              localBand: "lower",
              message: `No source for '${s.prop}' (${s.value}) in the EMD (${card.kind.toUpperCase()} '${card.title}' missing from COM in SLC${lbl(card.slc)})`,
              hint: `Add '${s.prop}' to the COM card in SLC${lbl(card.slc)} (edit_update_card) or add a MAP translation note on SLC${lbl(card.slc)}.`,
            });
          }

          if (card.kind !== "evt") continue;
          const val = String(s.value == null ? "" : s.value).trim();

          // 3NF check A: same-SVC earlier EVT whose primary key also appears on this EVT already recorded this exact property/value.
          if (!isEvtKeyProp(s.prop) && val) {
            let duplicatePrev = null;
            let matchedPk = null;
            for (const prev of sameSvcPrevEvts) {
              const pk = primaryKeySiteOfEvt(prev);
              if (!pk) continue;
              const pkVal = String(pk.value || "").trim();
              const sharesPk = sites.some(
                (cs) => cs.prop === pk.prop && String(cs.value || "").trim() === pkVal
              );
              if (!sharesPk) continue;
              const prevHasProp = (prev.sites || []).some(
                (ps) => ps.prop === s.prop && String(ps.value || "").trim() === val
              );
              if (prevHasProp) {
                duplicatePrev = prev;
                matchedPk = pk;
                break;
              }
            }
            if (duplicatePrev && matchedPk) {
              errorSiteKeys.add(siteKey(card.id, s.prop, s.value));
              errorCardIds.add(card.id);
              if (com) markLocalPair(com.id, card.id);
              issues.push({
                severity: "error",
                kind: "redundant-evt-property",
                cardId: card.id,
                slc: card.slc,
                slcLabel: lbl(card.slc),
                prop: s.prop,
                value: s.value,
                joinKeys: [],
                localBand: "lower",
                message: `3NF violation: '${s.prop}' (${s.value}) on EVT '${card.title}' (SLC${lbl(card.slc)}) was already recorded for ${matchedPk.prop}=${matchedPk.value} on earlier EVT '${duplicatePrev.title}' (SLC${lbl(duplicatePrev.slc)})`,
                hint: `EVTs capture new decisions only (never copy/publish existing state). Strip '${s.prop}' from EVT '${card.title}' (keep via comProps if needed) and join '${duplicatePrev.title}' by '${matchedPk.prop}' in the RMO.`,
              });
              continue;
            }
          }

          // 3NF check B: implied boolean/status flag, aggregate/total, or COM->EVT MAP derivable strictly from prior same-SVC EVTs.
          if (isDerivableEvtPropName(s.prop)) {
            errorSiteKeys.add(siteKey(card.id, s.prop, s.value));
            errorCardIds.add(card.id);
            if (com) markLocalPair(com.id, card.id);
            issues.push({
              severity: "error",
              kind: "derivable-evt-property",
              cardId: card.id,
              slc: card.slc,
              slcLabel: lbl(card.slc),
              prop: s.prop,
              value: s.value,
              joinKeys: [],
              localBand: "lower",
              message: `Superfluous or derivable property '${s.prop}' (${s.value}) on EVT '${card.title}' (SLC${lbl(card.slc)}) — EVTs record minimal decisions only, never implied status flags or calculated totals`,
              hint: `Remove '${s.prop}' from EVT '${card.title}'; imply status from the event name or compute totals/counts inside an RMO via EVT->RMO MAP.`,
            });
          } else if (!isCrossSvcProEvt && !isEvtKeyProp(s.prop)) {
            const derivableViaMap = cardSlcMaps.some(
              (rule) =>
                rule.outputs.includes(s.prop) &&
                rule.inputs.length > 0 &&
                rule.inputs.every((inp) => prevSvcPropNames.has(inp))
            );
            if (derivableViaMap) {
              errorSiteKeys.add(siteKey(card.id, s.prop, s.value));
              errorCardIds.add(card.id);
              if (com) markLocalPair(com.id, card.id);
              issues.push({
                severity: "error",
                kind: "derivable-evt-property",
                cardId: card.id,
                slc: card.slc,
                slcLabel: lbl(card.slc),
                prop: s.prop,
                value: s.value,
                joinKeys: [],
                localBand: "lower",
                message: `Derivable COM->EVT property '${s.prop}' (${s.value}) on EVT '${card.title}' (SLC${lbl(card.slc)}) computes from inputs already recorded in earlier '${card.lane}' EVTs`,
                hint: `Remove '${s.prop}' from EVT '${card.title}' and move the MAP to EVT->RMO so the RMO derives it on read.`,
              });
            }
          }
        }
      } else if (card.band === "uba" && card.kind === "scr") {
        const sameRmo = cards.find((c) => c.slc === card.slc && c.band === "mba" && c.kind === "rmo");
        const incoming = joinsTo.get(card.id) || [];
        const sources = [];
        const scrJoinKeys = [];
        if (sameRmo) sources.push(...(sameRmo.sites || []));
        for (const item of incoming) {
          if (item.fromCard.slc <= card.slc) {
            scrJoinKeys.push(item.pairKey);
            sources.push(...(item.fromCard.sites || []));
          }
        }
        const srcNames = new Set(sources.map((s) => s.prop));
        const mapOutputs = applyMapOutputs(mapBySlc.get(card.slc), srcNames);

        for (const s of sites) {
          if (!String(s.dataClass || "").includes("rmo-data") || !String(s.value || "").trim()) {
            continue;
          }
          if (!siteMatches(sources, mapOutputs, s.prop, s.value)) {
            errorSiteKeys.add(siteKey(card.id, s.prop, s.value));
            errorCardIds.add(card.id);
            if (sameRmo) markLocalPair(sameRmo.id, card.id);
            scrJoinKeys.forEach((k) => errorJoinKeys.add(k));
            issues.push({
              severity: "error",
              kind: "unsourced-scr-rmo-value",
              cardId: card.id,
              slc: card.slc,
              slcLabel: lbl(card.slc),
              prop: s.prop,
              value: s.value,
              joinKeys: [...scrJoinKeys],
              localBand: sameRmo ? "upper" : null,
              message: `No source for '${s.prop}' (${s.value}) in the EMD (SCR '${card.title}' in SLC${lbl(card.slc)})`,
              hint: `Expose '${s.prop}' in the RMO (or joined upstream RMO/ERR) feeding SCR '${card.title}' in SLC${lbl(card.slc)}.`,
            });
          }
        }
      } else if (card.band === "mba" && card.kind === "com") {
        const proPair = proPairs.find((p) => p.comId === card.id);
        if (proPair) {
          const rmo = cardById.get(proPair.rmoId);
          const leftPro = cardById.get(proPair.leftProId);
          const rightPro = cardById.get(proPair.rightProId);
          const sources = [
            ...(rmo ? rmo.sites || [] : []),
            ...(leftPro ? leftPro.sites || [] : []),
            ...(rightPro ? rightPro.sites || [] : []),
          ];
          const srcNames = new Set(sources.map((s) => s.prop));
          const mapOutputs = applyMapOutputs(mapBySlc.get(card.slc), srcNames);

          for (const s of sites) {
            if (isMintedIdProp(s.prop)) continue;
            if (!siteMatches(sources, mapOutputs, s.prop, s.value)) {
              errorSiteKeys.add(siteKey(card.id, s.prop, s.value));
              errorCardIds.add(card.id);
              markLocalPair(proPair.rightProId, card.id);
              markLocalPair(proPair.rmoId, proPair.leftProId);
              issues.push({
                severity: "error",
                kind: "unsourced-pro-com-value",
                cardId: card.id,
                slc: card.slc,
                slcLabel: lbl(card.slc),
                prop: s.prop,
                value: s.value,
                joinKeys: [],
                localBand: "upper",
                message: `No source for '${s.prop}' (${s.value}) in the EMD (PRO COM '${card.title}' missing from TODO RMO in SLC${lbl(card.slc)})`,
                hint: `Carry '${s.prop}' in the TODO RMO (${rmo ? rmo.title : "RMO"}) or introduce it via white-card PRO 'proProps' / edit_update_card on the PRO card.`,
              });
            }
          }
        } else {
          const scrs = cards.filter((c) => c.slc === card.slc && c.kind === "scr");
          const sources = [];
          for (const sc of scrs) sources.push(...(sc.sites || []));
          for (const prev of cards) {
            if (prev.slc < card.slc && (prev.kind === "evt" || prev.kind === "rmo" || prev.kind === "scr")) {
              sources.push(...(prev.sites || []));
            }
          }
          const srcNames = new Set(sources.map((s) => s.prop));
          const mapOutputs = applyMapOutputs(mapBySlc.get(card.slc), srcNames);

          for (const s of sites) {
            if (isMintedIdProp(s.prop)) continue;
            if (!siteMatches(sources, mapOutputs, s.prop, s.value)) {
              errorSiteKeys.add(siteKey(card.id, s.prop, s.value));
              errorCardIds.add(card.id);
              for (const sc of scrs) markLocalPair(sc.id, card.id);
              issues.push({
                severity: "error",
                kind: "unsourced-com-value",
                cardId: card.id,
                slc: card.slc,
                slcLabel: lbl(card.slc),
                prop: s.prop,
                value: s.value,
                joinKeys: [],
                localBand: "upper",
                message: `No source for '${s.prop}' (${s.value}) in the EMD (COM '${card.title}' in SLC${lbl(card.slc)})`,
                hint: `Add a wireframe field with dataProp='${s.prop}' and value='${s.value}' to the SCR in SLC${lbl(card.slc)} (via screenFields or edit_update_card wire).`,
              });
            }
          }
        }
      }
    }

    // Check C: Same-SVC bare PRO unit whose resulting EVT records zero new facts not already present in earlier EVTs of that SVC.
    for (const pair of proPairs) {
      const proEvt = cards.find((c) => c.slc === pair.rightSlc && c.band === "lba" && c.kind === "evt");
      if (!proEvt) continue;
      const leftPro = cardById.get(pair.leftProId);
      const rightPro = cardById.get(pair.rightProId);
      const com = cardById.get(pair.comId);
      const hasProProps =
        ((leftPro && leftPro.sites) || []).length > 0 || ((rightPro && rightPro.sites) || []).length > 0;
      if (hasProProps) continue;

      const incomingSvcs = new Set(
        (joinsTo.get(pair.rmoId) || [])
          .map((item) => item.fromCard)
          .filter((fc) => fc && fc.kind === "evt" && normSvcLane(fc.lane))
          .map((fc) => normSvcLane(fc.lane))
      );
      const targetSvc = normSvcLane(proEvt.lane);
      if (!targetSvc || incomingSvcs.size !== 1 || !incomingSvcs.has(targetSvc)) continue;

      const prevEvts = cards.filter(
        (p) => p.slc < proEvt.slc && p.band === "lba" && p.kind === "evt" && normSvcLane(p.lane) === targetSvc
      );
      const evtSites = Array.isArray(proEvt.sites) ? proEvt.sites : [];
      if (!evtSites.length) continue;

      const allAlreadyInLog = evtSites.every((es) => {
        const val = String(es.value == null ? "" : es.value).trim();
        return prevEvts.some((pe) =>
          (pe.sites || []).some((ps) => ps.prop === es.prop && (!val || String(ps.value || "").trim() === val))
        );
      });
      if (allAlreadyInLog) {
        errorCardIds.add(proEvt.id);
        if (com) markLocalPair(com.id, proEvt.id);
        issues.push({
          severity: "error",
          kind: "redundant-derived-evt",
          cardId: proEvt.id,
          slc: proEvt.slc,
          slcLabel: lbl(proEvt.slc),
          prop: "",
          value: "",
          joinKeys: [],
          localBand: "lower",
          message: `Redundant derivable EVT '${proEvt.title}' (SLC${lbl(proEvt.slc)}) emitted by same-service PRO '${leftPro ? leftPro.title : pair.leftProId}' with no new external facts`,
          hint: `Remove this same-service PRO unit and EVT '${proEvt.title}' — its facts already exist in '${proEvt.lane}', so removing the EVT loses no state.`,
        });
      }
    }

    return {
      ok: issues.length === 0,
      issueCount: issues.length,
      issues,
      errorSiteKeys: [...errorSiteKeys],
      errorCardIds: [...errorCardIds],
      errorJoinKeys: [...errorJoinKeys],
      errorLocalPairs: [...errorLocalPairs],
    };
  }

  /** Build normalized analyzer input directly from projected builder state (`projectEvents` result). */
  function extractSitesFromBuilderCard(card) {
    const sites = [];
    for (const p of card.props || []) {
      const name = String((p && p.name) || "").trim();
      if (name) sites.push({ prop: name, value: String((p && p.value) || "").trim(), dataClass: "" });
    }
    for (const col of card.collections || []) {
      const headers = Array.isArray(col.headers) ? col.headers : [];
      for (const row of col.rows || []) {
        (Array.isArray(row) ? row : []).forEach((cell, ci) => {
          const name =
            cell && typeof cell === "object" && cell.name
              ? String(cell.name).trim()
              : String(headers[ci] || "").trim();
          const val =
            cell && typeof cell === "object"
              ? String(cell.value == null ? "" : cell.value).trim()
              : String(cell == null ? "" : cell).trim();
          if (name) sites.push({ prop: name, value: val, dataClass: "" });
        });
      }
    }
    if (card.kind === "scr" && card.wire) {
      const walk = (node) => {
        if (!node || typeof node !== "object") return;
        const prop = String(node.dataProp || "").trim();
        if (prop) {
          let val = "";
          if (node.type === "group" && Array.isArray(node.children)) {
            const checked = node.children.find((ch) => ch && ch.type === "radio" && ch.checked);
            if (checked) val = String(checked.value || "");
          } else if (node.type === "dropdown") {
            val = String(node.selected || (Array.isArray(node.options) ? node.options[0] : "") || "");
          } else if (node.value != null) {
            val = String(node.value);
          } else if (node.text != null) {
            val = String(node.text);
          } else if (node.content && typeof node.content === "object") {
            val = String(node.content.text ?? node.content.value ?? "");
          } else if (typeof node.content === "string") {
            val = node.content;
          }
          sites.push({
            prop,
            value: val.trim(),
            dataClass: String(node.dataClass || ""),
          });
        }
        for (const k of ["children", "headers", "rows", "content", "label"]) {
          const v = node[k];
          if (Array.isArray(v)) v.flat(2).forEach(walk);
          else if (v && typeof v === "object") walk(v);
        }
      };
      walk(card.wire);
    }
    return sites;
  }

  function stateToAnalyzerInput(state) {
    const cards = Object.values((state && state.cardsById) || {}).map((c) => ({
      id: c.id,
      slc: c.slc,
      band: c.band,
      lane: c.lane || "",
      kind: c.kind,
      title: c.title || "",
      sites: extractSitesFromBuilderCard(c),
    }));
    const joins = (state && state.joins ? state.joins : [])
      .map((pair) => {
        const idx = String(pair).indexOf(":");
        if (idx <= 0) return null;
        return { fromId: pair.slice(0, idx).trim(), toId: pair.slice(idx + 1).trim() };
      })
      .filter(Boolean);
    const mapsRaw = Array.isArray(state && state.maps)
      ? state.maps
      : Object.entries((state && state.mapsBySlc) || {}).map(([slc, text]) => ({
          slc: Number(slc),
          text: String(text || ""),
        }));
    const maps = mapsRaw.map((m) => ({
      slc: Number(m.slc),
      text: String(m.text || ""),
    }));
    const wfls = Array.isArray(state && state.wfls) ? state.wfls : [];
    return { slices: Number(state && state.slices) || 0, wfls, cards, joins, maps };
  }

  const api = {
    sliceLabel,
    parseMapNote,
    analyzeState,
    stateToAnalyzerInput,
    siteKey,
  };

  if (typeof window !== "undefined") {
    window.emdAnalyzerCore = api;
  }
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})();
