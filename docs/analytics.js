// Client-side port of analytics.py compute_quant_analytics (Direct Browser Live Mode).
// Produces the same shape as the FastAPI /api/snapshot "analytics" payload.
(function (global) {
  "use strict";

  function safeFloat(v, d) {
    d = d === undefined ? 0 : d;
    if (v === null || v === undefined || v === "") return d;
    const f = Number(v);
    return Number.isFinite(f) ? f : d;
  }
  function safeInt(v, d) {
    d = d === undefined ? 0 : d;
    const f = safeFloat(v, NaN);
    return Number.isFinite(f) ? Math.trunc(f) : d;
  }
  const round = (v, n) => {
    const m = Math.pow(10, n);
    return Math.round((v + Number.EPSILON) * m) / m;
  };

  function computeQuantAnalytics(snapshot) {
    snapshot = snapshot || {};
    const positionsRaw = snapshot.positions || [];
    const runnersRaw = snapshot.runners || [];
    const adaptiveRaw = snapshot.adaptiveRules || {};

    const enrichedPositions = [];
    const mfeMae = [];
    const closedPnls = [];
    const closedMfes = [];
    const closedMaes = [];

    const basketNames = ["gold", "standard", "lotto", "legacy"];
    const baseSizes = adaptiveRaw.basketBaseSizesUsd || { gold: 32, standard: 20, lotto: 8, legacy: 10 };
    const mults = adaptiveRaw.basketSizeMultipliers || { gold: 1, standard: 1, lotto: 1, legacy: 1 };
    const baskets = {};
    const mkBasket = (b, sized) => ({
      basket: b, trades: 0, open: 0, wins: 0, losses: 0, netPnlUsd: 0, totalCostUsd: 0,
      grossProfitUsd: 0, grossLossUsd: 0,
      baseSizeUsd: sized ? safeFloat(baseSizes[b], 0) : 0,
      sizeMult: sized ? safeFloat(mults[b], 1) : 1,
    });
    for (const b of basketNames) baskets[b] = mkBasket(b, true);

    const posByMint = {};

    for (const pos of positionsRaw) {
      const ticks = pos.ticks || [];
      const tickPcts = ticks.map((t) => safeFloat(t.pctFromEntry, 0));
      const status = String(pos.status || "CLOSED").toUpperCase();
      const costUsd = safeFloat(pos.costUsd, 0);
      const realizedUsd = safeFloat(pos.realizedUsd, 0);
      const unrealizedUsd = safeFloat(pos.unrealizedUsd, 0);
      const pnlUsd = status === "CLOSED" ? realizedUsd : realizedUsd + unrealizedUsd;

      let effectiveCost = costUsd;
      if (status === "CLOSED" && realizedUsd < 0 && Math.abs(realizedUsd) > costUsd && costUsd > 0) {
        effectiveCost = Math.abs(realizedUsd) > costUsd * 1.05
          ? round(Math.abs(realizedUsd) / 0.975, 2)
          : round(Math.abs(realizedUsd), 2);
      }

      let returnPct = safeFloat(pos.returnPct, 0);
      if (effectiveCost > 0 && Math.abs(returnPct) > 105 && pnlUsd < 0) {
        returnPct = round((pnlUsd / effectiveCost) * 100, 2);
      }

      const peakRet = safeFloat(pos.peakReturnPct, 0);
      const mfe = Math.max(0, peakRet, returnPct, ...tickPcts);
      const mae = Math.min(0, returnPct, ...tickPcts);

      const basketKey = String(pos.riskBasket || "legacy").toLowerCase();
      if (!baskets[basketKey]) baskets[basketKey] = mkBasket(basketKey, false);
      const b = baskets[basketKey];
      if (status === "CLOSED") {
        b.trades += 1;
        b.netPnlUsd += pnlUsd;
        b.totalCostUsd += effectiveCost;
        if (pnlUsd > 0) { b.wins += 1; b.grossProfitUsd += pnlUsd; }
        else { b.losses += 1; b.grossLossUsd += Math.abs(pnlUsd); }
        closedPnls.push(pnlUsd);
        closedMfes.push(mfe);
        closedMaes.push(mae);
      } else {
        b.open += 1;
      }

      const enriched = Object.assign({}, pos, {
        status,
        pnlUsd: round(pnlUsd, 4),
        effectiveCostUsd: round(effectiveCost, 2),
        adjustedReturnPct: round(returnPct, 2),
        mfePct: round(mfe, 2),
        maePct: round(mae, 2),
        riskBasket: basketKey,
      });
      enrichedPositions.push(enriched);
      if (pos.mint) posByMint[pos.mint] = enriched;

      mfeMae.push({
        id: pos.id,
        symbol: pos.symbol || "?",
        mint: pos.mint || "",
        mfePct: round(mfe, 2),
        maePct: round(mae, 2),
        pnlUsd: round(pnlUsd, 2),
        returnPct: round(returnPct, 2),
        riskBasket: basketKey,
        status,
        regimeState: pos.regimeState || "UNKNOWN",
        shiftReason: pos.shiftReason || "",
        holdMinutes: safeFloat(pos.holdMinutes, 0),
        dexUrl: pos.dexUrl || "",
        pumpUrl: pos.pumpUrl || "",
      });
    }

    const closedCount = closedPnls.length;
    const wins = closedPnls.filter((p) => p > 0);
    const losses = closedPnls.filter((p) => p <= 0);
    const grossProfit = wins.reduce((a, b) => a + b, 0);
    const grossLoss = losses.reduce((a, b) => a + Math.abs(b), 0);
    const netPnl = closedPnls.reduce((a, b) => a + b, 0);
    const avg = (arr) => arr.reduce((a, b) => a + b, 0) / arr.length;

    const summary = {
      closedTrades: closedCount,
      openTrades: enrichedPositions.filter((p) => p.status !== "CLOSED").length,
      wins: wins.length,
      losses: losses.length,
      winRatePct: closedCount ? round((wins.length / closedCount) * 100, 1) : 0,
      netPnlUsd: round(netPnl, 2),
      grossProfitUsd: round(grossProfit, 2),
      grossLossUsd: round(grossLoss, 2),
      avgWinUsd: wins.length ? round(grossProfit / wins.length, 2) : 0,
      avgLossUsd: losses.length ? round(-grossLoss / losses.length, 2) : 0,
      expectancyUsd: closedCount ? round(netPnl / closedCount, 2) : 0,
      profitFactor: grossLoss > 0 ? round(grossProfit / grossLoss, 2) : (grossProfit > 0 ? null : 0),
      avgMfePct: closedMfes.length ? round(avg(closedMfes), 1) : 0,
      avgMaePct: closedMaes.length ? round(avg(closedMaes), 1) : 0,
      maxMfePct: closedMfes.length ? round(Math.max(...closedMfes), 1) : 0,
      worstMaePct: closedMaes.length ? round(Math.min(...closedMaes), 1) : 0,
    };

    const basketRows = [];
    const order = basketNames.concat(Object.keys(baskets).filter((k) => !basketNames.includes(k)));
    for (const key of order) {
      const b = baskets[key];
      basketRows.push({
        basket: key,
        trades: b.trades,
        open: b.open,
        wins: b.wins,
        losses: b.losses,
        winRatePct: b.trades ? round((b.wins / b.trades) * 100, 1) : 0,
        netPnlUsd: round(b.netPnlUsd, 2),
        expectancyUsd: b.trades ? round(b.netPnlUsd / b.trades, 2) : 0,
        roiPct: b.totalCostUsd > 0 ? round((b.netPnlUsd / b.totalCostUsd) * 100, 1) : 0,
        profitFactor: b.grossLossUsd > 0 ? round(b.grossProfitUsd / b.grossLossUsd, 2) : (b.grossProfitUsd > 0 ? null : 0),
        baseSizeUsd: b.baseSizeUsd,
        sizeMult: b.sizeMult,
      });
    }

    const leakage = [];
    for (const r of runnersRaw) {
      const first = safeFloat(r.firstMcap, 0);
      const peak = safeFloat(r.peakMcap, 0);
      const now = safeFloat(r.nowMcap, 0);
      const peakMult = safeFloat(r.peakMult, first > 0 ? round(peak / first, 2) : 0);
      const nowMult = safeFloat(r.nowMult, first > 0 ? round(now / first, 2) : 0);
      const mint = r.mint || "";
      const pos = posByMint[mint];
      const status = r.status || (pos ? "Caught" : "Missed");
      let entryMcap = null;
      let chased = null;
      if (String(status).toLowerCase() === "caught") {
        const why = String(r.why || "");
        if (pos && safeFloat(pos.entryMcapUsd, 0) > 0) entryMcap = safeFloat(pos.entryMcapUsd);
        else if (peak > 0 && why.toLowerCase().includes("277k")) entryMcap = peak;
        else if (pos && safeFloat(pos.mcapUsd, 0) > 0) entryMcap = safeFloat(pos.mcapUsd);
        if (entryMcap && first > 0) chased = round(entryMcap / first, 2);
      }
      leakage.push({
        symbol: r.sym || r.symbol || "?",
        mint,
        firstMcap: round(first, 0),
        entryMcap: entryMcap ? round(entryMcap, 0) : null,
        peakMcap: round(peak, 0),
        nowMcap: round(now, 0),
        peakMult: round(peakMult, 2),
        nowMult: round(nowMult, 2),
        chasedMult: chased,
        status,
        why: r.why || "",
        dexUrl: r.dexUrl || "https://dexscreener.com/solana/" + mint,
        pumpUrl: r.pumpUrl || "https://pump.fun/coin/" + mint,
        solscanUrl: r.solscanUrl || "https://solscan.io/token/" + mint,
      });
    }
    leakage.sort((a, b) => b.peakMult - a.peakMult);

    return {
      summary,
      positions: enrichedPositions,
      mfeMae,
      entryLeakage: leakage,
      baskets: basketRows,
      equityCurve: snapshot.equityCurve || [],
      adaptiveRules: {
        lastTuningAt: adaptiveRaw.lastTuningAt || null,
        activeOverrides: adaptiveRaw.activeOverrides || [],
        phaseSizeMultipliers: adaptiveRaw.phaseSizeMultipliers || {},
        recentAdjustments: adaptiveRaw.recentAdjustments || [],
        immutableSafetyRails: adaptiveRaw.immutableSafetyRails || [],
        rugDefinition: adaptiveRaw.rugDefinition || "",
      },
    };
  }

  // Seed normalized pulse tokens from a raw dashboard snapshot (mirrors server._seed_tokens_from_snapshot).
  function seedTokensFromSnapshot(snapshot) {
    const out = new Map();
    const now = Date.now() / 1000;
    const upsert = (mint, patch) => {
      if (!mint || mint.length < 20) return;
      const prev = out.get(mint) || {
        mint,
        symbol: mint.slice(0, 6),
        name: mint.slice(0, 6),
        mcapUsd: 0, priceUsd: 0, liqUsd: 0, vol5mUsd: 0, vol1hUsd: 0,
        buys5m: 0, sells5m: 0, top10Pct: null, whaleDumpPct: null, smartWalletHits: 0,
        decision: null, strategy: null, migrated: false, source: "bot_scan",
        createdAt: null, updatedAt: now,
        dexUrl: "https://dexscreener.com/solana/" + mint,
        pumpUrl: "https://pump.fun/coin/" + mint,
        solscanUrl: "https://solscan.io/token/" + mint,
      };
      for (const [k, v] of Object.entries(patch)) if (v !== null && v !== undefined) prev[k] = v;
      out.set(mint, prev);
    };
    for (const t of snapshot.scannedTokens || []) {
      const mint = t.mintFull || t.mint || "";
      upsert(mint, {
        symbol: t.symbol, name: t.name || t.symbol,
        mcapUsd: safeFloat(t.mcap), liqUsd: safeFloat(t.liq),
        vol5mUsd: safeFloat(t.vol5m), vol1hUsd: safeFloat(t.vol1h),
        buys5m: safeInt(t.buys5m), sells5m: safeInt(t.sells5m),
        top10Pct: t.top10, whaleDumpPct: t.singleWhaleDumpPct,
        smartWalletHits: safeInt(t.smartWalletHits), decision: t.decision, strategy: t.strategy,
        dexUrl: t.dexUrl, pumpUrl: t.pumpUrl, solscanUrl: t.solscanUrl, source: "bot_scan",
      });
    }
    for (const r of snapshot.runners || []) {
      upsert(r.mint || "", {
        symbol: r.sym, name: r.sym,
        mcapUsd: safeFloat(r.nowMcap, safeFloat(r.peakMcap)),
        dexUrl: r.dexUrl, pumpUrl: r.pumpUrl, solscanUrl: r.solscanUrl,
        decision: r.status, source: "runner",
      });
    }
    for (const p of snapshot.positions || []) {
      upsert(p.mint || "", {
        symbol: p.symbol, name: p.symbol,
        mcapUsd: safeFloat(p.mcapUsd), priceUsd: safeFloat(p.markPrice), liqUsd: safeFloat(p.liqUsd),
        vol5mUsd: safeFloat(p.vol5mUsd), vol1hUsd: safeFloat(p.vol1hUsd),
        buys5m: safeInt(p.buys5m), sells5m: safeInt(p.sells5m),
        top10Pct: p.top10Pct, whaleDumpPct: p.whaleDumpPct,
        dexUrl: p.dexUrl, pumpUrl: p.pumpUrl, solscanUrl: p.solscanUrl,
        decision: "POS:" + (p.status || "CLOSED"), source: "position",
      });
    }
    return out;
  }

  function botPayload(s) {
    s = s || {};
    return {
      generatedAt: s.generatedAt || "",
      startingBankroll: safeFloat(s.startingBankroll, 200),
      cashUsd: safeFloat(s.cashUsd, 200),
      openLiqValueUsd: safeFloat(s.openLiqValueUsd, 0),
      equityUsd: safeFloat(s.equityUsd, 200),
      realizedTodayUsd: safeFloat(s.realizedTodayUsd, 0),
      dailyCapUsd: safeFloat(s.dailyCapUsd, 40),
      counts: s.counts || {},
      tape: s.tape || [],
    };
  }

  global.TerminalAnalytics = { computeQuantAnalytics, seedTokensFromSnapshot, botPayload, safeFloat, safeInt };
})(typeof window !== "undefined" ? window : globalThis);
