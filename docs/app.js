// Solana Sniper — Live Paper-Trading Desk
// Automatic 12s GitHub Gist state sync (ETag conditional) + 5s live DexScreener price batching
// + real-time PumpPortal WebSocket trade ticks + embedded DexScreener interactive candlestick chart.

(function () {
  "use strict";

  const GIST_ID = "d61fd0fcc481611c3e13f11452a97f39";
  const GIST_OWNER = "jhatren927-ai";
  const GIST_FILE = "live-state.json";
  const GIST_API_URL = `https://api.github.com/gists/${GIST_ID}`;
  const GIST_RAW_URL = `https://gist.githubusercontent.com/${GIST_OWNER}/${GIST_ID}/raw/${GIST_FILE}`;
  const DEX_BATCH_URL = "https://api.dexscreener.com/tokens/v1/solana/";
  const DEX_TRENDING_URL = "https://api.dexscreener.com/token-boosts/top/v1";
  const PUMPPORTAL_WS = "wss://pumpportal.fun/api/data";

  const PT_FMT = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });

  const PT_TIME_FMT = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });

  // Plain-English display mappings (internal DB keys stay untouched)
  const RISK_TIER_MAP = {
    gold: { label: "High Conviction", cls: "tier-gold" },
    standard: { label: "Standard", cls: "tier-standard" },
    lotto: { label: "Small Speculative", cls: "tier-lotto" },
    legacy: { label: "Early Entry", cls: "tier-legacy" },
  };

  const EXIT_REASON_MAP = {
    hard_stop: "Stop Loss",
    trailing_stop: "Trailing Stop",
    profit_protection_floor: "Profit Floor Stop",
    ratchet_stop: "Profit Floor Stop",
    dead_volume: "Low Volume Exit",
    time_stop: "Time Limit Exit",
    initial_out: "Partial Profit Taken",
    distribution_scale_out: "Scaled Out",
    rug_exit: "Liquidity Drop Exit",
    liquidity_pull: "Liquidity Drop Exit",
    manual_close: "Manual Exit",
    closed: "Closed",
  };

  const state = {
    botState: null,
    gistEtag: null,
    lastSyncMs: 0,
    lastPriceMs: 0,
    selectedMint: null,
    chartMode: "dex", // "dex" | "ticks" | "bubblemaps"
    iframeMint: null,
    bubbleMint: null,
    livePrices: new Map(),      // mint -> { priceUsd, mcapUsd, liquidityUsd, vol5m, ts, source }
    tickHistory: new Map(),     // mint -> [{ tsMs, price }]
    marketFeed: new Map(),      // mint -> { mint, symbol, stage, priceUsd, mcapUsd, liquidityUsd, vol5m, ts }
    ws: null,
    wsSubscribedMints: new Set(),
    solUsd: 185,
  };

  // ---------- Helpers ----------
  function esc(v) {
    return String(v == null ? "" : v)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function tierInfo(raw) {
    const k = String(raw || "standard").toLowerCase();
    return RISK_TIER_MAP[k] || { label: "Standard", cls: "tier-standard" };
  }

  function exitLabel(raw) {
    const k = String(raw || "closed").toLowerCase().trim();
    if (EXIT_REASON_MAP[k]) return EXIT_REASON_MAP[k];
    return k
      .replace(/moonbag/g, "extended_hold")
      .replace(/lotto/g, "speculative")
      .replace(/_/g, " ")
      .replace(/\b\w/g, (c) => c.toUpperCase());
  }

  function fmtUsd(v, signed = false) {
    const n = Number(v);
    if (!Number.isFinite(n)) return "--";
    const abs = Math.abs(n);
    const prefix = signed ? (n > 0 ? "+$" : n < 0 ? "-$" : "$") : (n < 0 ? "-$" : "$");
    if (abs >= 1_000_000) return prefix + (abs / 1_000_000).toFixed(2) + "M";
    if (abs >= 10_000) return prefix + (abs / 1_000).toFixed(1) + "K";
    return prefix + abs.toFixed(2);
  }

  function fmtPrice(v) {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return "--";
    if (n >= 1) return "$" + n.toFixed(4);
    if (n >= 0.01) return "$" + n.toFixed(5);
    if (n >= 0.0001) return "$" + n.toFixed(6);
    return "$" + n.toPrecision(4);
  }

  function fmtPct(v, signed = true) {
    const n = Number(v);
    if (!Number.isFinite(n)) return "--";
    const prefix = signed && n > 0 ? "+" : "";
    return prefix + n.toFixed(1) + "%";
  }

  function fmtAge(minutes) {
    const m = Number(minutes);
    if (!Number.isFinite(m) || m < 0) return "--";
    if (m < 1) return Math.round(m * 60) + "s";
    if (m < 60) return Math.round(m) + "m";
    const h = Math.floor(m / 60);
    const rem = Math.round(m % 60);
    return h + "h " + rem + "m";
  }

  function fmtPt(iso) {
    if (!iso) return "--";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "--";
    return PT_FMT.format(d) + " PT";
  }

  function shortMint(mint) {
    if (!mint || mint.length <= 12) return mint || "";
    return mint.slice(0, 5) + "…" + mint.slice(-4);
  }

  function showToast(msg) {
    const el = document.getElementById("toast");
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => { el.hidden = true; }, 3200);
  }

  function pushTick(mint, priceUsd, tsMs = Date.now()) {
    const px = Number(priceUsd);
    if (!mint || !Number.isFinite(px) || px <= 0) return;
    let arr = state.tickHistory.get(mint);
    if (!arr) {
      arr = [];
      state.tickHistory.set(mint, arr);
    }
    const last = arr[arr.length - 1];
    if (last && Math.abs(tsMs - last.tsMs) < 900 && Math.abs(px - last.price) / px < 1e-6) {
      return;
    }
    arr.push({ tsMs, price: px });
    if (arr.length > 240) arr.shift();
  }

  function seedTicksFromPositions(positions) {
    for (const p of positions || []) {
      if (!p.mint) continue;
      if (Array.isArray(p.ticks) && p.ticks.length) {
        const existing = state.tickHistory.get(p.mint) || [];
        if (existing.length < p.ticks.length) {
          const seeded = p.ticks
            .map((tk) => ({
              tsMs: tk.ts ? new Date(tk.ts).getTime() : Date.now(),
              price: Number(tk.price || 0),
            }))
            .filter((x) => Number.isFinite(x.tsMs) && x.price > 0);
          if (seeded.length) {
            state.tickHistory.set(p.mint, seeded);
          }
        }
      }
      if (p.current_price_usd > 0) {
        pushTick(p.mint, p.current_price_usd, Date.now());
      }
    }
  }

  // ---------- Live Position Calculations ----------
  function enrichedOpenPositions() {
    const bs = state.botState;
    if (!bs || !Array.isArray(bs.open_positions)) return [];
    const nowMs = Date.now();
    return bs.open_positions.map((pos) => {
      const live = state.livePrices.get(pos.mint);
      const entryPx = Number(pos.entry_price_usd || 0);
      const curPx = live && live.priceUsd > 0 ? live.priceUsd : Number(pos.current_price_usd || entryPx);
      const peakPx = Math.max(Number(pos.peak_price_usd || 0), curPx, entryPx);
      const costBasis = Number(pos.cost_basis_usd || 0);
      const tokensHeld = Number(pos.tokens_held || 0);
      const valUsd = tokensHeld > 0 && curPx > 0 ? tokensHeld * curPx : costBasis;
      const unrealUsd = valUsd - costBasis;
      const unrealPct = entryPx > 0 && curPx > 0 ? ((curPx - entryPx) / entryPx) * 100 : 0;
      const peakGainPct = entryPx > 0 && peakPx > 0 ? ((peakPx - entryPx) / entryPx) * 100 : 0;
      let ageMin = Number(pos.age_minutes || 0);
      if (pos.entry_time) {
        const dt = new Date(pos.entry_time).getTime();
        if (Number.isFinite(dt)) ageMin = Math.max(0, (nowMs - dt) / 60000);
      }
      return {
        ...pos,
        live_price_usd: curPx,
        live_peak_usd: peakPx,
        live_value_usd: valUsd,
        live_unrealized_usd: unrealUsd,
        live_unrealized_pct: unrealPct,
        live_peak_gain_pct: peakGainPct,
        live_age_minutes: ageMin,
      };
    });
  }

  // ---------- Gist Polling (12s with ETag) ----------
  async function fetchBotState(manual = false) {
    try {
      const headers = { Accept: "application/vnd.github+json" };
      if (state.gistEtag && !manual) {
        headers["If-None-Match"] = state.gistEtag;
      }
      const res = await fetch(GIST_API_URL, { headers, cache: "no-store" });
      if (res.status === 304) {
        state.lastSyncMs = Date.now();
        updateSyncClock();
        return;
      }
      if (res.status === 403 || res.status === 429) {
        await fetchBotStateFallback();
        return;
      }
      if (!res.ok) throw new Error("HTTP " + res.status);

      const etag = res.headers.get("ETag");
      if (etag) state.gistEtag = etag;

      const gist = await res.json();
      const fileObj = gist && gist.files && gist.files[GIST_FILE];
      if (!fileObj || !fileObj.content) throw new Error("Missing live-state.json in Gist");
      const parsed = JSON.parse(fileObj.content);
      applyBotState(parsed);
    } catch (_err) {
      await fetchBotStateFallback();
    }
  }

  async function fetchBotStateFallback() {
    try {
      const bucket = Math.floor(Date.now() / 15000);
      const res = await fetch(`${GIST_RAW_URL}?t=${bucket}`, { cache: "no-store" });
      if (!res.ok) throw new Error("Raw HTTP " + res.status);
      const parsed = await res.json();
      applyBotState(parsed);
    } catch (_err) {
      const dot = document.getElementById("sync-dot");
      const pill = document.getElementById("sync-pill");
      if (dot) dot.className = "brand-dot error";
      if (pill) {
        pill.className = "status-pill warn";
        pill.textContent = "Sync retrying...";
      }
    }
  }

  function applyBotState(parsed) {
    state.botState = parsed;
    state.lastSyncMs = Date.now();
    seedTicksFromPositions(parsed.open_positions);
    seedTicksFromPositions(parsed.closed_trades);

    // Auto-select top open position (or top closed trade) on first load so chart is NEVER blank
    if (!state.selectedMint) {
      if (parsed.open_positions && parsed.open_positions.length > 0) {
        state.selectedMint = parsed.open_positions[0].mint;
      } else if (parsed.closed_trades && parsed.closed_trades.length > 0) {
        state.selectedMint = parsed.closed_trades[0].mint;
      }
    }

    syncWsSubscriptions();
    renderAll();
  }

  // ---------- 5-Second Live DexScreener Batch Price Fetch ----------
  async function fetchLivePrices() {
    const bs = state.botState;
    if (!bs) return;
    const mints = new Set();
    for (const p of bs.open_positions || []) {
      if (p.mint) mints.add(p.mint);
    }
    if (state.selectedMint) mints.add(state.selectedMint);
    if (mints.size === 0) return;

    const list = Array.from(mints).slice(0, 30);
    try {
      const res = await fetch(DEX_BATCH_URL + list.join(","), { cache: "no-store" });
      if (!res.ok) return;
      const pairs = await res.json();
      if (!Array.isArray(pairs)) return;

      // Pick highest-liquidity pair per mint
      const best = new Map();
      for (const pair of pairs) {
        const mint = pair && pair.baseToken && pair.baseToken.address;
        if (!mint) continue;
        const liq = Number((pair.liquidity && pair.liquidity.usd) || 0);
        const prev = best.get(mint);
        if (!prev || liq > prev.liq) {
          best.set(mint, { pair, liq });
        }
      }

      const nowMs = Date.now();
      for (const [mint, { pair, liq }] of best.entries()) {
        const priceUsd = Number(pair.priceUsd || 0);
        const mcapUsd = Number(pair.marketCap || pair.fdv || 0);
        const vol5m = Number((pair.volume && pair.volume.m5) || 0);
        if (priceUsd > 0) {
          state.livePrices.set(mint, {
            priceUsd,
            mcapUsd,
            liquidityUsd: liq,
            vol5m,
            ts: nowMs,
            source: "dexscreener",
          });
          pushTick(mint, priceUsd, nowMs);
        }
      }
      state.lastPriceMs = nowMs;
      updatePricePill();
      renderKpis();
      renderOpenPositions();
      renderChartHeaderAndTicks();
      if (state.selectedMint) renderPumpCard();
    } catch (_err) {
      // Soft fail; next 5s poll will retry
    }
  }

  // ---------- PumpPortal Live WebSocket (Trade-by-Trade Ticks) ----------
  function connectPumpPortalWs() {
    if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    try {
      const ws = new WebSocket(PUMPPORTAL_WS);
      state.ws = ws;
      ws.onopen = () => {
        state.wsSubscribedMints.clear();
        ws.send(JSON.stringify({ method: "subscribeNewToken" }));
        syncWsSubscriptions();
      };
      ws.onmessage = (evt) => {
        try {
          const msg = JSON.parse(evt.data);
          handleWsMessage(msg);
        } catch (_e) {}
      };
      ws.onclose = () => {
        state.ws = null;
        setTimeout(connectPumpPortalWs, 4000);
      };
      ws.onerror = () => {
        try { ws.close(); } catch (_e) {}
      };
    } catch (_e) {
      setTimeout(connectPumpPortalWs, 5000);
    }
  }

  function syncWsSubscriptions() {
    const ws = state.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const desired = [];
    if (state.botState && Array.isArray(state.botState.open_positions)) {
      for (const p of state.botState.open_positions) {
        if (p.mint && !state.wsSubscribedMints.has(p.mint)) desired.push(p.mint);
      }
    }
    if (state.selectedMint && !state.wsSubscribedMints.has(state.selectedMint)) {
      desired.push(state.selectedMint);
    }
    if (desired.length) {
      ws.send(JSON.stringify({ method: "subscribeTokenTrade", keys: desired }));
      desired.forEach((m) => state.wsSubscribedMints.add(m));
    }
  }

  function handleWsMessage(msg) {
    if (!msg || !msg.mint) return;
    const mint = String(msg.mint);
    const mcapSol = Number(msg.marketCapSol || 0);
    const vSol = Number(msg.vSolInBondingCurve || 0);
    const vTok = Number(msg.vTokensInBondingCurve || 0);
    let priceUsd = 0;
    let mcapUsd = 0;
    if (mcapSol > 0) {
      mcapUsd = mcapSol * state.solUsd;
      priceUsd = mcapUsd / 1_000_000_000;
    } else if (vSol > 0 && vTok > 0) {
      priceUsd = (vSol / vTok) * state.solUsd;
      mcapUsd = priceUsd * 1_000_000_000;
    }

    const nowMs = Date.now();
    if (msg.txType === "create") {
      state.marketFeed.set(mint, {
        mint,
        symbol: String(msg.symbol || shortMint(mint)),
        stage: "Pump.fun Launch",
        priceUsd,
        mcapUsd,
        liquidityUsd: vSol > 0 ? 2 * vSol * state.solUsd : 0,
        vol5m: 0,
        ts: nowMs,
      });
      if (state.marketFeed.size > 60) {
        const oldest = state.marketFeed.keys().next().value;
        state.marketFeed.delete(oldest);
      }
      renderMarketFeed();
      return;
    }

    if (priceUsd > 0) {
      const prev = state.livePrices.get(mint);
      state.livePrices.set(mint, {
        priceUsd,
        mcapUsd: mcapUsd || (prev ? prev.mcapUsd : 0),
        liquidityUsd: vSol > 0 ? 2 * vSol * state.solUsd : (prev ? prev.liquidityUsd : 0),
        vol5m: prev ? prev.vol5m : 0,
        ts: nowMs,
        source: "pumpportal_ws",
      });
      pushTick(mint, priceUsd, nowMs);
      state.lastPriceMs = nowMs;
      renderKpis();
      renderOpenPositions();
      if (mint === state.selectedMint) {
        renderChartHeaderAndTicks();
      }
    }
  }

  // ---------- Live Market Feed (DexScreener Trending Seed) ----------
  async function fetchDexTrending() {
    try {
      const res = await fetch(DEX_TRENDING_URL, { cache: "no-store" });
      if (!res.ok) return;
      const items = await res.json();
      if (!Array.isArray(items)) return;
      const solMints = items
        .filter((x) => x && x.chainId === "solana" && x.tokenAddress)
        .map((x) => x.tokenAddress)
        .slice(0, 20);
      if (!solMints.length) return;
      const pRes = await fetch(DEX_BATCH_URL + solMints.join(","), { cache: "no-store" });
      if (!pRes.ok) return;
      const pairs = await pRes.json();
      if (!Array.isArray(pairs)) return;
      const seen = new Set();
      for (const pair of pairs) {
        const mint = pair && pair.baseToken && pair.baseToken.address;
        if (!mint || seen.has(mint)) continue;
        seen.add(mint);
        state.marketFeed.set(mint, {
          mint,
          symbol: (pair.baseToken && pair.baseToken.symbol) || shortMint(mint),
          stage: "DEX Listed",
          priceUsd: Number(pair.priceUsd || 0),
          mcapUsd: Number(pair.marketCap || pair.fdv || 0),
          liquidityUsd: Number((pair.liquidity && pair.liquidity.usd) || 0),
          vol5m: Number((pair.volume && pair.volume.m5) || 0),
          ts: Date.now(),
        });
      }
      renderMarketFeed();
    } catch (_e) {}
  }

  // ---------- Rendering ----------
  function renderAll() {
    updateSyncClock();
    updatePricePill();
    renderKpis();
    renderOpenPositions();
    renderClosedTrades();
    renderTierBreakdown();
    renderHealth();
    renderChartPanel();
    renderScanner();
    renderInspector();
  }

  function updateSyncClock() {
    const dot = document.getElementById("sync-dot");
    const pill = document.getElementById("sync-pill");
    const modeBadge = document.getElementById("mode-badge");
    const bs = state.botState;
    if (!bs) return;

    if (modeBadge) {
      const isLive = bs.mode === "LIVE";
      modeBadge.textContent = isLive ? "LIVE MODE" : "PAPER MODE";
      modeBadge.className = "badge " + (isLive ? "badge-live" : "badge-paper");
    }

    const updatedMs = bs.updated_at ? new Date(bs.updated_at).getTime() : state.lastSyncMs;
    const ageSec = Math.max(0, Math.round((Date.now() - updatedMs) / 1000));
    const fresh = ageSec <= 45;
    if (dot) dot.className = "brand-dot " + (fresh ? "live" : "");
    if (pill) {
      pill.className = "status-pill " + (fresh ? "ok" : "warn");
      const ageTxt = ageSec < 60 ? `${ageSec}s ago` : `${Math.floor(ageSec / 60)}m ${ageSec % 60}s ago`;
      pill.textContent = `Bot Synced ${ageTxt}`;
    }
  }

  function updatePricePill() {
    const pill = document.getElementById("price-pill");
    if (!pill) return;
    if (!state.lastPriceMs) {
      pill.textContent = "Prices: Waiting...";
      return;
    }
    const sec = Math.max(0, Math.round((Date.now() - state.lastPriceMs) / 1000));
    pill.textContent = `Live Prices: ${sec}s ago`;
  }

  function renderKpis() {
    const bs = state.botState;
    if (!bs) return;
    const opens = enrichedOpenPositions();
    const deployed = opens.reduce((s, p) => s + Number(p.cost_basis_usd || 0), 0);
    const liveUnreal = opens.reduce((s, p) => s + Number(p.live_unrealized_usd || 0), 0);
    const cash = Number(bs.cash_usd || 0);
    const bankroll = Number(bs.bankroll_usd || 200);
    const equity = cash + deployed + liveUnreal;
    const totalPnl = equity - bankroll;
    const totalPnlPct = bankroll > 0 ? (totalPnl / bankroll) * 100 : 0;
    const realized = Number(bs.realized_pnl_usd || 0);

    const eqEl = document.getElementById("kpi-equity");
    const tpEl = document.getElementById("kpi-total-pnl");
    const cashEl = document.getElementById("kpi-cash");
    const depEl = document.getElementById("kpi-deployed");
    const unEl = document.getElementById("kpi-unrealized");
    const ocEl = document.getElementById("kpi-open-count");
    const reEl = document.getElementById("kpi-realized");
    const recEl = document.getElementById("kpi-record");

    eqEl.textContent = fmtUsd(equity);
    tpEl.textContent = `${fmtUsd(totalPnl, true)} (${fmtPct(totalPnlPct)}) vs ${fmtUsd(bankroll)} start`;
    tpEl.className = "kpi-sub num " + (totalPnl >= 0 ? "pos" : "neg");

    cashEl.textContent = fmtUsd(cash);
    depEl.textContent = `Deployed ${fmtUsd(deployed)}`;

    unEl.textContent = fmtUsd(liveUnreal, true);
    unEl.className = "kpi-val num " + (liveUnreal >= 0 ? "pos" : "neg");
    ocEl.textContent = `${opens.length} active position${opens.length === 1 ? "" : "s"}`;

    reEl.textContent = fmtUsd(realized, true);
    reEl.className = "kpi-val num " + (realized >= 0 ? "pos" : "neg");
    recEl.textContent = `${bs.wins || 0}W / ${bs.losses || 0}L · ${Number(bs.win_rate_pct || 0).toFixed(1)}% win rate`;
  }

  function renderOpenPositions() {
    const tbody = document.getElementById("open-tbody");
    const badge = document.getElementById("open-badge");
    const opens = enrichedOpenPositions();
    if (badge) badge.textContent = String(opens.length);

    if (!opens.length) {
      tbody.innerHTML = `<tr><td colspan="8" class="empty-cell">No active open positions right now. Scanner checks every 60s.</td></tr>`;
      return;
    }

    tbody.innerHTML = opens.map((p) => {
      const tier = tierInfo(p.risk_basket);
      const sel = p.mint === state.selectedMint ? "selected" : "";
      const pnlCls = p.live_unrealized_usd >= 0 ? "pos" : "neg";
      const peakCls = p.live_peak_gain_pct >= 0 ? "pos" : "neg";
      return `
        <tr class="clickable ${sel}" data-select-mint="${esc(p.mint)}">
          <td>
            <div class="tok-cell">
              <div class="tok-top">
                <span class="tok-sym">${esc(p.symbol)}</span>
                <span class="tier-badge ${tier.cls}">${esc(tier.label)}</span>
              </div>
              <span class="tok-mint">${esc(shortMint(p.mint))}${p.ta_structure ? " · " + esc(p.ta_structure.replace(/_/g, " ")) : ""}</span>
              ${p.management_note ? `<span class="tok-thesis">${esc(p.management_note)}</span>` : ""}
            </div>
          </td>
          <td class="num">${fmtPrice(p.entry_price_usd)}</td>
          <td class="num">${fmtPrice(p.live_price_usd)}</td>
          <td class="num">${fmtUsd(p.cost_basis_usd)}</td>
          <td class="num">
            <div class="pnl-stack ${pnlCls}">
              <span class="pnl-main">${fmtUsd(p.live_unrealized_usd, true)}</span>
              <span class="pnl-sub">${fmtPct(p.live_unrealized_pct)}</span>
            </div>
          </td>
          <td class="num ${peakCls}">${fmtPct(p.live_peak_gain_pct)}</td>
          <td class="num">${fmtAge(p.live_age_minutes)}</td>
          <td>
            <div class="action-group" onclick="event.stopPropagation()">
              <button class="chart-btn" data-chart-mint="${esc(p.mint)}">Chart</button>
              <a class="ext-link" href="${esc(p.dexscreener_url)}" target="_blank" rel="noopener" title="DexScreener">DEX</a>
              <a class="ext-link" href="${esc(p.pump_url)}" target="_blank" rel="noopener" title="Pump.fun">PF</a>
              <a class="ext-link" href="${esc(p.solscan_url)}" target="_blank" rel="noopener" title="Solscan">SOL</a>
            </div>
          </td>
        </tr>`;
    }).join("");
  }

  function renderClosedTrades() {
    const tbody = document.getElementById("closed-tbody");
    const badge = document.getElementById("closed-badge");
    const closed = (state.botState && state.botState.closed_trades) || [];
    if (badge) badge.textContent = String((state.botState && state.botState.closed_count) || closed.length);

    if (!closed.length) {
      tbody.innerHTML = `<tr><td colspan="8" class="empty-cell">No closed trades yet.</td></tr>`;
      return;
    }

    tbody.innerHTML = closed.map((c) => {
      const tier = tierInfo(c.risk_basket);
      const sel = c.mint === state.selectedMint ? "selected" : "";
      const pnlCls = Number(c.realized_pnl_usd) >= 0 ? "pos" : "neg";
      const peakCls = Number(c.mfe_pct) >= 0 ? "pos" : "neg";
      return `
        <tr class="clickable ${sel}" data-select-mint="${esc(c.mint)}">
          <td>
            <div class="tok-cell">
              <div class="tok-top">
                <span class="tok-sym">${esc(c.symbol)}</span>
                <span class="tier-badge ${tier.cls}">${esc(tier.label)}</span>
              </div>
              <span class="tok-mint">${esc(shortMint(c.mint))}</span>
            </div>
          </td>
          <td class="num">${fmtUsd(c.total_cost_usd)}</td>
          <td class="num">${fmtPrice(c.entry_price_usd)} → ${fmtPrice(c.exit_price_usd)}</td>
          <td class="num">
            <div class="pnl-stack ${pnlCls}">
              <span class="pnl-main">${fmtUsd(c.realized_pnl_usd, true)}</span>
              <span class="pnl-sub">${fmtPct(c.realized_pnl_pct)}</span>
            </div>
          </td>
          <td class="num ${peakCls}">${fmtPct(c.mfe_pct)}</td>
          <td>${esc(exitLabel(c.exit_reason))}</td>
          <td class="num">${fmtPt(c.exit_time || c.entry_time)}</td>
          <td>
            <div class="action-group" onclick="event.stopPropagation()">
              <button class="chart-btn" data-chart-mint="${esc(c.mint)}">Chart</button>
              <a class="ext-link" href="${esc(c.dexscreener_url)}" target="_blank" rel="noopener">DEX</a>
              <a class="ext-link" href="${esc(c.pump_url)}" target="_blank" rel="noopener">PF</a>
              <a class="ext-link" href="${esc(c.solscan_url)}" target="_blank" rel="noopener">SOL</a>
            </div>
          </td>
        </tr>`;
    }).join("");
  }

  function renderTierBreakdown() {
    const tbody = document.getElementById("tier-tbody");
    if (!tbody || !state.botState) return;
    const opens = enrichedOpenPositions();
    const closed = state.botState.closed_trades || [];
    const buckets = new Map();
    for (const k of ["gold", "standard", "lotto", "legacy"]) {
      buckets.set(k, { key: k, open: 0, closed: 0, wins: 0, losses: 0, pnl: 0 });
    }
    for (const p of opens) {
      const k = String(p.risk_basket || "standard").toLowerCase();
      const b = buckets.get(k) || buckets.get("standard");
      b.open += 1;
      b.pnl += Number(p.live_unrealized_usd || 0) + Number(p.realized_pnl_usd || 0);
    }
    for (const c of closed) {
      const k = String(c.risk_basket || "standard").toLowerCase();
      const b = buckets.get(k) || buckets.get("standard");
      b.closed += 1;
      const r = Number(c.realized_pnl_usd || 0);
      if (r >= 0) b.wins += 1;
      else b.losses += 1;
      b.pnl += r;
    }

    const rows = Array.from(buckets.values()).filter((b) => b.open > 0 || b.closed > 0);
    if (!rows.length) {
      tbody.innerHTML = `<tr><td colspan="5" class="empty-cell">No trades recorded yet.</td></tr>`;
      return;
    }
    tbody.innerHTML = rows.map((b) => {
      const ti = tierInfo(b.key);
      const cls = b.pnl >= 0 ? "pos" : "neg";
      return `
        <tr>
          <td><span class="tier-badge ${ti.cls}">${esc(ti.label)}</span></td>
          <td class="num">${b.open}</td>
          <td class="num">${b.closed}</td>
          <td class="num">${b.wins}W / ${b.losses}L</td>
          <td class="num ${cls}">${fmtUsd(b.pnl, true)}</td>
        </tr>`;
    }).join("");
  }

  function renderHealth() {
    const el = document.getElementById("health-grid");
    const bs = state.botState;
    if (!el || !bs) return;
    const sh = bs.shadow_stats || {};
    const items = [
      { label: "Last Bot Sync (PT)", val: bs.updated_at_pt || fmtPt(bs.updated_at) },
      { label: "Tokens Scanned", val: String(sh.tokens_seen || 0) },
      { label: "Follow-Up Checks", val: String(sh.shadow_checks || 0) },
      { label: "High-Risk Filtered", val: `${sh.rugs_detected || 0} (${Number(sh.rug_rate_pct || 0).toFixed(1)}%)` },
    ];
    el.innerHTML = items.map((it) => `
      <div class="health-item">
        <span class="health-label">${esc(it.label)}</span>
        <span class="health-val num">${esc(it.val)}</span>
      </div>`).join("");
  }

  function renderMarketFeed() {
    const tbody = document.getElementById("market-tbody");
    const count = document.getElementById("market-count");
    if (!tbody) return;
    const all = Array.from(state.marketFeed.values()).sort((a, b) => b.ts - a.ts);
    const items = state.showDead ? all : all.filter((t) => Number(t.vol5m) > 0);
    const hiddenDead = all.length - items.length;
    if (count) count.textContent = String(items.length) + (hiddenDead > 0 ? ` (${hiddenDead} dead hidden)` : "");
    if (!items.length) {
      tbody.innerHTML = `<tr><td colspan="8" class="empty-cell">${all.length ? "All live feed coins have $0 5-minute volume right now." : "Listening for live Solana tokens..."}</td></tr>`;
      return;
    }
    tbody.innerHTML = items.map((t) => {
      const scan = scannerRowFor(t.mint) || {};
      const flowRow = {
        volume_5m_usd: t.vol5m,
        buys_5m: t.buys5m != null ? t.buys5m : scan.buys_5m,
        sells_5m: t.sells5m != null ? t.sells5m : scan.sells_5m,
        buy_vol_5m_usd: scan.buy_vol_5m_usd,
        sell_vol_5m_usd: scan.sell_vol_5m_usd,
        buy_vol_pct: scan.buy_vol_pct,
        vol_flow_label: scan.vol_flow_label,
      };
      const sel = t.mint === state.selectedMint ? "selected" : "";
      return `
      <tr class="clickable ${sel}" data-select-mint="${esc(t.mint)}">
        <td>
          <div class="tok-cell">
            <span class="tok-sym">${esc(t.symbol)}</span>
            <span class="tok-mint">${esc(shortMint(t.mint))}</span>
          </div>
        </td>
        <td><span class="tier-badge ${t.stage === "DEX Listed" ? "tier-standard" : "tier-lotto"}">${esc(t.stage)}</span></td>
        <td class="num">${fmtPrice(t.priceUsd)}</td>
        <td class="num">${fmtUsd(t.mcapUsd)}</td>
        <td class="num">${fmtUsd(t.liquidityUsd)}</td>
        <td class="num">${fmtUsd(t.vol5m)}</td>
        <td>${flowCellHtml(flowRow)}</td>
        <td>
          <button class="chart-btn" data-chart-mint="${esc(t.mint)}">Inspect</button>
        </td>
      </tr>`;
    }).join("");
  }

  // ---------- Live Chart Panel (DexScreener Embed + Live Tick Canvas) ----------
  function findSelectedContext(mint) {
    if (!mint) return null;
    const open = enrichedOpenPositions().find((p) => p.mint === mint);
    if (open) return { kind: "open", pos: open, symbol: open.symbol, tier: open.risk_basket };
    const closed = ((state.botState && state.botState.closed_trades) || []).find((c) => c.mint === mint);
    if (closed) return { kind: "closed", pos: closed, symbol: closed.symbol, tier: closed.risk_basket };
    const mkt = state.marketFeed.get(mint);
    if (mkt) return { kind: "market", pos: null, market: mkt, symbol: mkt.symbol, tier: null };
    const scan = typeof scannerRowFor === "function" ? scannerRowFor(mint) : null;
    if (scan) return { kind: "market", pos: null, market: { stage: "SCANNED COIN", priceUsd: null }, symbol: scan.symbol, tier: null };
    return { kind: "other", pos: null, symbol: shortMint(mint), tier: null };
  }

  function renderChartPanel() {
    const mint = state.selectedMint;
    const iframe = document.getElementById("dex-iframe");
    const bubbleIframe = document.getElementById("bubble-iframe");
    const tickWrap = document.getElementById("tick-chart-wrap");

    renderChartHeaderAndTicks();

    if (state.chartMode === "dex") {
      iframe.hidden = false;
      if (bubbleIframe) bubbleIframe.hidden = true;
      tickWrap.hidden = true;
      if (mint && state.iframeMint !== mint) {
        state.iframeMint = mint;
        iframe.src = `https://dexscreener.com/solana/${encodeURIComponent(mint)}?embed=1&loadChartSettings=0&trades=0&tabs=0&info=0&chartLeftToolbar=0&chartTheme=dark&theme=dark&chartStyle=1&chartType=usd&interval=1`;
      }
    } else if (state.chartMode === "bubblemaps") {
      iframe.hidden = true;
      tickWrap.hidden = true;
      if (bubbleIframe) {
        bubbleIframe.hidden = false;
        if (mint && state.bubbleMint !== mint) {
          state.bubbleMint = mint;
          bubbleIframe.src = `https://iframe.bubblemaps.io/map?address=${encodeURIComponent(mint)}&chain=solana&partnerId=demo`;
        }
      }
    } else {
      iframe.hidden = true;
      if (bubbleIframe) bubbleIframe.hidden = true;
      tickWrap.hidden = false;
      drawTickCanvas();
    }
  }

  function renderChartHeaderAndTicks() {
    const mint = state.selectedMint;
    const ctx = findSelectedContext(mint);
    const symEl = document.getElementById("chart-symbol");
    const tierEl = document.getElementById("chart-tier");
    const stEl = document.getElementById("chart-status");
    const pxEl = document.getElementById("chart-price");
    const enEl = document.getElementById("chart-entry");
    const pnlEl = document.getElementById("chart-pnl");
    const pkEl = document.getElementById("chart-peak");

    if (!mint || !ctx) {
      symEl.textContent = "Select a Position";
      tierEl.hidden = true;
      stEl.hidden = true;
      return;
    }

    symEl.textContent = ctx.symbol || shortMint(mint);
    if (ctx.tier) {
      const ti = tierInfo(ctx.tier);
      tierEl.textContent = ti.label;
      tierEl.className = "tier-badge " + ti.cls;
      tierEl.hidden = false;
    } else {
      tierEl.hidden = true;
    }

    stEl.hidden = false;
    if (ctx.kind === "open") {
      stEl.textContent = "ACTIVE POSITION";
      stEl.className = "status-tag";
      pxEl.textContent = fmtPrice(ctx.pos.live_price_usd);
      enEl.textContent = fmtPrice(ctx.pos.entry_price_usd);
      pnlEl.textContent = `${fmtUsd(ctx.pos.live_unrealized_usd, true)} (${fmtPct(ctx.pos.live_unrealized_pct)})`;
      pnlEl.className = ctx.pos.live_unrealized_usd >= 0 ? "pos" : "neg";
      pkEl.textContent = fmtPct(ctx.pos.live_peak_gain_pct);
      pkEl.className = ctx.pos.live_peak_gain_pct >= 0 ? "pos" : "neg";
    } else if (ctx.kind === "closed") {
      stEl.textContent = "CLOSED TRADE";
      stEl.className = "status-tag closed";
      const live = state.livePrices.get(mint);
      pxEl.textContent = fmtPrice((live && live.priceUsd) || ctx.pos.exit_price_usd);
      enEl.textContent = fmtPrice(ctx.pos.entry_price_usd);
      pnlEl.textContent = `${fmtUsd(ctx.pos.realized_pnl_usd, true)} (${fmtPct(ctx.pos.realized_pnl_pct)})`;
      pnlEl.className = Number(ctx.pos.realized_pnl_usd) >= 0 ? "pos" : "neg";
      pkEl.textContent = fmtPct(ctx.pos.mfe_pct);
      pkEl.className = Number(ctx.pos.mfe_pct) >= 0 ? "pos" : "neg";
    } else {
      stEl.textContent = (ctx.market && ctx.market.stage) || "LIVE TOKEN";
      stEl.className = "status-tag closed";
      const live = state.livePrices.get(mint);
      pxEl.textContent = fmtPrice((live && live.priceUsd) || (ctx.market && ctx.market.priceUsd));
      enEl.textContent = "--";
      pnlEl.textContent = "--";
      pnlEl.className = "";
      pkEl.textContent = "--";
      pkEl.className = "";
    }

    document.getElementById("chart-link-dex").href = `https://dexscreener.com/solana/${mint}`;
    document.getElementById("chart-link-pump").href = `https://pump.fun/coin/${mint}`;
    document.getElementById("chart-link-sol").href = `https://solscan.io/token/${mint}`;
    const linkBubble = document.getElementById("chart-link-bubble");
    if (linkBubble) linkBubble.href = `https://v2.bubblemaps.io/map?address=${encodeURIComponent(mint)}&chain=solana`;
    const thesisBar = document.getElementById("chart-thesis-bar");
    if (thesisBar) {
      const posObj = ctx.pos || null;
      const thesisTxt = posObj && posObj.thesis_summary ? String(posObj.thesis_summary) : "";
      const noteTxt = posObj && posObj.management_note ? String(posObj.management_note) : "";
      if (thesisTxt || noteTxt) {
        const parts = [];
        if (thesisTxt) parts.push(`<span class="thesis-label">Thesis:</span> ${esc(thesisTxt)}`);
        if (noteTxt) parts.push(`<span class="thesis-note">${esc(noteTxt)}</span>`);
        thesisBar.innerHTML = parts.join(" · ");
        thesisBar.hidden = false;
      } else {
        thesisBar.hidden = true;
      }
    }

    if (state.chartMode === "ticks") {
      drawTickCanvas();
    }
  }

  function drawTickCanvas() {
    const canvas = document.getElementById("tick-canvas");
    const metaEl = document.getElementById("tick-meta");
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(320, Math.floor(rect.width || 620));
    const h = Math.max(260, Math.floor(rect.height || 380));
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.floor(w * dpr);
    canvas.height = Math.floor(h * dpr);
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    ctx.fillStyle = "#0b0e14";
    ctx.fillRect(0, 0, w, h);

    const mint = state.selectedMint;
    const pts = (mint && state.tickHistory.get(mint)) || [];
    const selCtx = findSelectedContext(mint);
    const entryPx = selCtx && selCtx.pos ? Number(selCtx.pos.entry_price_usd || 0) : 0;

    if (pts.length < 2) {
      ctx.fillStyle = "#8b95a7";
      ctx.font = "13px -apple-system, BlinkMacSystemFont, sans-serif";
      ctx.fillText("Collecting live price ticks (updates every 5s + on every trade)...", 20, 40);
      if (metaEl) metaEl.textContent = `Points: ${pts.length} · Waiting for next tick...`;
      return;
    }

    const vals = pts.map((p) => p.price);
    if (entryPx > 0) vals.push(entryPx);
    const minV = Math.min(...vals);
    const maxV = Math.max(...vals);
    const span = maxV - minV || maxV * 0.05 || 1;
    const pad = { l: 16, r: 84, t: 22, b: 28 };
    const cw = w - pad.l - pad.r;
    const ch = h - pad.t - pad.b;

    const yOf = (v) => pad.t + ch - ((v - minV) / span) * ch;

    // Horizontal grid lines
    ctx.strokeStyle = "#161f30";
    ctx.lineWidth = 1;
    for (let i = 0; i <= 4; i++) {
      const y = pad.t + (ch * i) / 4;
      ctx.beginPath();
      ctx.moveTo(pad.l, y);
      ctx.lineTo(w - pad.r, y);
      ctx.stroke();
    }

    // Entry reference line
    if (entryPx > 0) {
      const ey = yOf(entryPx);
      ctx.save();
      ctx.setLineDash([5, 5]);
      ctx.strokeStyle = "#f59e0b";
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      ctx.moveTo(pad.l, ey);
      ctx.lineTo(w - pad.r, ey);
      ctx.stroke();
      ctx.restore();
      ctx.fillStyle = "#f59e0b";
      ctx.font = "10px monospace";
      ctx.fillText("ENTRY " + fmtPrice(entryPx), w - pad.r + 6, Math.max(12, Math.min(h - 10, ey + 3)));
    }

    // Area fill + price line
    const lastPx = pts[pts.length - 1].price;
    const lineColor = entryPx > 0 ? (lastPx >= entryPx ? "#10b981" : "#ef4444") : "#38bdf8";
    const fillColor = entryPx > 0
      ? (lastPx >= entryPx ? "rgba(16, 185, 129, 0.16)" : "rgba(239, 68, 68, 0.16)")
      : "rgba(56, 189, 248, 0.16)";

    ctx.beginPath();
    pts.forEach((p, i) => {
      const x = pad.l + (i / (pts.length - 1)) * cw;
      const y = yOf(p.price);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = lineColor;
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.lineTo(pad.l + cw, pad.t + ch);
    ctx.lineTo(pad.l, pad.t + ch);
    ctx.closePath();
    ctx.fillStyle = fillColor;
    ctx.fill();

    // Right Y-axis labels
    ctx.fillStyle = "#9aa5b8";
    ctx.font = "11px monospace";
    ctx.fillText(fmtPrice(maxV), w - pad.r + 6, pad.t + 10);
    ctx.fillText(fmtPrice(minV), w - pad.r + 6, pad.t + ch);

    if (metaEl) {
      const firstT = PT_TIME_FMT.format(new Date(pts[0].tsMs));
      const lastT = PT_TIME_FMT.format(new Date(pts[pts.length - 1].tsMs));
      metaEl.textContent = `${pts.length} ticks · ${firstT} → ${lastT} PT · High ${fmtPrice(maxV)} / Low ${fmtPrice(minV)}`;
    }
  }

  function selectToken(mint, switchToDesk = false) {
    if (!mint) return;
    state.selectedMint = mint;
    if (switchToDesk) {
      switchView("desk");
    }
    syncWsSubscriptions();
    renderOpenPositions();
    renderClosedTrades();
    renderChartPanel();
    renderScanner();
    renderMarketFeed();
    renderInspector();
    fetchLivePrices();
  }

  function switchView(name) {
    document.querySelectorAll(".tab").forEach((btn) => {
      const active = btn.dataset.view === name;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });
    document.querySelectorAll(".view").forEach((sec) => {
      sec.classList.toggle("active", sec.id === "view-" + name);
    });
  }

  // ---------- Event Wiring ----------
  function bindEvents() {
    document.querySelectorAll(".tab").forEach((btn) => {
      btn.addEventListener("click", () => switchView(btn.dataset.view));
    });

    document.querySelectorAll("[data-chart-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.chartMode = btn.dataset.chartMode;
        document.querySelectorAll("[data-chart-mode]").forEach((b) => {
          b.classList.toggle("active", b === btn);
        });
        renderChartPanel();
      });
    });

    document.getElementById("btn-refresh").addEventListener("click", async () => {
      showToast("Refreshing live bot state & prices...");
      await fetchBotState(true);
      await fetchLivePrices();
    });

    document.addEventListener("click", (e) => {
      const chartBtn = e.target.closest("[data-chart-mint]");
      if (chartBtn) {
        selectToken(chartBtn.dataset.chartMint, true);
        return;
      }
      const row = e.target.closest("tr[data-select-mint]");
      if (row) {
        if (e.target.closest("a")) return;
        const fromFeed = !!row.closest("#view-market");
        selectToken(row.dataset.selectMint, fromFeed);
        if (fromFeed || row.closest("#scanner-panel")) {
          const el = document.getElementById("coin-inspector");
          if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
        }
      }
    });

    window.addEventListener("resize", () => {
      if (state.chartMode === "ticks") drawTickCanvas();
    });
  }


  // ======================================================================
  // Live Coin Inspector (DexScreener embed + Bubblemaps card + Pump.fun card)
  // + Live Scanner / Radar with 5m buy vs. sell volume
  // ======================================================================
  const RUGCHECK_URL = "https://api.rugcheck.xyz/v1/tokens/";
  const BM_AVAIL_URL = "https://api-legacy.bubblemaps.io/map-availability?chain=sol&token=";
  const BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

  Object.assign(state, {
    inspLayout: "all",
    inspDexMint: null,
    inspDataMint: null,
    showDead: false,
    coinDetails: new Map(),
    holderInfo: new Map(),
    bmAvail: new Map(),
    scannerFallback: [],
    manualMints: [],
  });

  try {
    const savedLayout = localStorage.getItem("inspLayout");
    if (["all", "dex", "bubble", "pump"].includes(savedLayout)) state.inspLayout = savedLayout;
    state.showDead = localStorage.getItem("showDeadCoins") === "1";
  } catch (_e) {}

  function bmMapUrl(mint) {
    return "https://v2.bubblemaps.io/map?chain=solana&address=" + encodeURIComponent(mint);
  }

  function scannerRowsFromBot() {
    const rows = state.botState && state.botState.scanner_watchlist;
    return Array.isArray(rows) ? rows.filter((r) => r && r.mint) : [];
  }

  function scannerRowFor(mint) {
    return scannerRowsFromBot().find((r) => r.mint === mint) || state.scannerFallback.find((r) => r.mint === mint) || null;
  }

  // Buy vs. sell split of 5m volume. Uses bot fields when present, otherwise
  // estimates the split from the 5m buy/sell trade counts.
  function flowInfo(row) {
    if (!row) return null;
    const vol = Number(row.volume_5m_usd != null ? row.volume_5m_usd : row.vol5m);
    const buys = row.buys_5m != null ? Number(row.buys_5m) : NaN;
    const sells = row.sells_5m != null ? Number(row.sells_5m) : NaN;
    let buyVol = row.buy_vol_5m_usd != null ? Number(row.buy_vol_5m_usd) : NaN;
    let sellVol = row.sell_vol_5m_usd != null ? Number(row.sell_vol_5m_usd) : NaN;
    let estimated = false;
    if (!Number.isFinite(buyVol) || !Number.isFinite(sellVol)) {
      estimated = true;
      if (Number.isFinite(vol) && Number.isFinite(buys) && Number.isFinite(sells) && buys + sells > 0) {
        buyVol = vol * (buys / (buys + sells));
        sellVol = vol - buyVol;
      } else {
        buyVol = NaN;
        sellVol = NaN;
      }
    }
    let buyPct = row.buy_vol_pct != null ? Number(row.buy_vol_pct) : NaN;
    if (Number.isFinite(buyPct) && buyPct > 0 && buyPct <= 1) buyPct = buyPct * 100;
    if (!Number.isFinite(buyPct) && Number.isFinite(buyVol) && Number.isFinite(sellVol) && buyVol + sellVol > 0) {
      buyPct = (buyVol / (buyVol + sellVol)) * 100;
    }
    let label = row.vol_flow_label ? String(row.vol_flow_label).toUpperCase() : "";
    if (!label && Number.isFinite(buyPct)) {
      label = buyPct >= 58 ? "BUY-DRIVEN" : buyPct <= 42 ? "SELL-DRIVEN" : "MIXED";
    }
    if (label === "DUMP-DRIVEN") label = "SELL-DRIVEN";
    return {
      vol: Number.isFinite(vol) ? vol : null,
      buys: Number.isFinite(buys) ? buys : null,
      sells: Number.isFinite(sells) ? sells : null,
      buyVol: Number.isFinite(buyVol) ? buyVol : null,
      sellVol: Number.isFinite(sellVol) ? sellVol : null,
      buyPct: Number.isFinite(buyPct) ? Math.max(0, Math.min(100, buyPct)) : null,
      label,
      estimated,
    };
  }

  function flowLabelText(label) {
    if (label === "BUY-DRIVEN") return "Buy-driven";
    if (label === "SELL-DRIVEN") return "Sell-driven";
    if (label === "MIXED") return "Mixed";
    return label ? label.charAt(0) + label.slice(1).toLowerCase().replace(/-/g, " ") : "";
  }

  function flowCellHtml(row) {
    const f = flowInfo(row);
    if (!f || f.buyPct == null) return '<span class="flow-na">No buy/sell split yet</span>';
    const cls = f.label === "BUY-DRIVEN" ? "flow-buy" : f.label === "SELL-DRIVEN" ? "flow-sell" : "flow-mixed";
    const counts = f.buys != null && f.sells != null ? f.buys + " buys / " + f.sells + " sells" : "";
    return '<div class="flow-cell">' +
      '<div class="flow-top"><span class="flow-label ' + cls + '">' + esc(flowLabelText(f.label)) + '</span>' +
      '<span class="num flow-pct">' + f.buyPct.toFixed(0) + '% buys</span></div>' +
      '<div class="flow-bar" title="Share of 5m volume from buys vs. sells"><span class="flow-bar-buy" style="width:' + f.buyPct.toFixed(1) + '%"></span></div>' +
      '<div class="flow-sub num">Buys ' + (f.buyVol != null ? fmtUsd(f.buyVol) : "--") + ' · Sells ' + (f.sellVol != null ? fmtUsd(f.sellVol) : "--") +
      (counts ? " · " + counts : "") + (f.estimated ? " (est.)" : "") + '</div></div>';
  }

  function holderCellHtml(row) {
    if (!row) return '<span class="flow-na">--</span>';
    const score = row.bubblemaps_score != null ? Number(row.bubblemaps_score) : null;
    const label = row.distribution_label || row.distribution_status || "";
    const src = row.distribution_source ? String(row.distribution_source).replace(/_/g, " ") : "";
    if ((score == null || !Number.isFinite(score)) && !label) return '<span class="flow-na">Not checked</span>';
    return '<div class="holder-cell">' +
      (score != null && Number.isFinite(score) ? '<span class="num">Bubblemaps score ' + score.toFixed(0) + '</span>' : "") +
      (label ? '<span>' + esc(String(label).replace(/_/g, " ")) + '</span>' : "") +
      (src ? '<span class="flow-na">Source: ' + esc(src) + '</span>' : "") + '</div>';
  }

  function decisionText(row) {
    const d = String(row.decision || "").toLowerCase();
    if (!d) return { text: "Watching", cls: "tier-standard" };
    if (d.includes("buy") || d.includes("enter")) return { text: "Bought / Entry", cls: "tier-gold" };
    if (d.includes("reject") || d.includes("skip") || d.includes("block")) return { text: "Skipped", cls: "tier-legacy" };
    return { text: d.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()), cls: "tier-standard" };
  }

  function plainRule(rule) {
    return String(rule || "").replace(/moonbag/gi, "runner").replace(/bonding[_ ]curve/gi, "launch stage").replace(/_/g, " ");
  }

  function currentScannerRows() {
    const bot = scannerRowsFromBot();
    if (bot.length) return { rows: bot, source: "bot" };
    return { rows: state.scannerFallback, source: "market" };
  }

  function rememberPair(mint, p) {
    if (!mint || !p) return;
    state.coinDetails.set(mint, {
      symbol: (p.baseToken && p.baseToken.symbol) || "",
      name: (p.baseToken && p.baseToken.name) || "",
      dexId: p.dexId || "",
      priceUsd: Number(p.priceUsd || 0),
      mcapUsd: Number(p.marketCap || p.fdv || 0),
      liquidityUsd: Number((p.liquidity && p.liquidity.usd) || 0),
      vol5m: Number((p.volume && p.volume.m5) || 0),
      vol1h: Number((p.volume && p.volume.h1) || 0),
      buys5m: p.txns && p.txns.m5 ? Number(p.txns.m5.buys || 0) : null,
      sells5m: p.txns && p.txns.m5 ? Number(p.txns.m5.sells || 0) : null,
      chg5m: p.priceChange && p.priceChange.m5 != null ? Number(p.priceChange.m5) : null,
      chg1h: p.priceChange && p.priceChange.h1 != null ? Number(p.priceChange.h1) : null,
      pairCreatedAt: Number(p.pairCreatedAt || 0) || null,
      ts: Date.now(),
    });
  }

  async function refreshScannerFallback() {
    const mints = Array.from(state.marketFeed.keys()).slice(0, 30);
    if (!mints.length) return;
    try {
      const res = await fetch(DEX_BATCH_URL + mints.join(","), { cache: "no-store" });
      if (!res.ok) return;
      const pairs = await res.json();
      if (!Array.isArray(pairs)) return;
      const best = new Map();
      for (const p of pairs) {
        const m = p && p.baseToken && p.baseToken.address;
        if (!m) continue;
        const liq = Number((p.liquidity && p.liquidity.usd) || 0);
        if (!best.has(m) || liq > best.get(m).liq) best.set(m, { p, liq });
      }
      const rows = [];
      for (const [m, { p, liq }] of best.entries()) {
        const feed = state.marketFeed.get(m) || {};
        rows.push({
          mint: m,
          symbol: (p.baseToken && p.baseToken.symbol) || feed.symbol || shortMint(m),
          decision: "",
          stage: feed.stage || "DEX Listed",
          mcap_usd: Number(p.marketCap || p.fdv || 0),
          liquidity_usd: liq,
          volume_5m_usd: Number((p.volume && p.volume.m5) || 0),
          buys_5m: p.txns && p.txns.m5 ? Number(p.txns.m5.buys || 0) : null,
          sells_5m: p.txns && p.txns.m5 ? Number(p.txns.m5.sells || 0) : null,
          price_change_5m: p.priceChange && p.priceChange.m5 != null ? Number(p.priceChange.m5) : null,
        });
        rememberPair(m, p);
        if (feed.mint) {
          feed.buys5m = p.txns && p.txns.m5 ? Number(p.txns.m5.buys || 0) : null;
          feed.sells5m = p.txns && p.txns.m5 ? Number(p.txns.m5.sells || 0) : null;
          feed.vol5m = Number((p.volume && p.volume.m5) || 0);
        }
      }
      rows.sort((a, b) => Number(b.volume_5m_usd || 0) - Number(a.volume_5m_usd || 0));
      state.scannerFallback = rows;
      renderScanner();
      renderMarketFeed();
      renderInspectorPills();
    } catch (_e) {}
  }

  function renderScanner() {
    const tbody = document.getElementById("scanner-tbody");
    const count = document.getElementById("scanner-count");
    const sub = document.getElementById("scanner-sub");
    if (!tbody) return;
    const { rows, source } = currentScannerRows();
    const dead = rows.filter((r) => !(Number(r.volume_5m_usd) > 0));
    const shown = state.showDead ? rows : rows.filter((r) => Number(r.volume_5m_usd) > 0);
    if (count) count.textContent = String(shown.length);
    if (sub) {
      const srcTxt = source === "bot" ? "Coins the bot scanned recently" : "Live market coins (the bot's scanner list is not in the live state yet)";
      sub.textContent = srcTxt + " · 5-minute volume split into buys vs. sells · " + (state.showDead ? "Showing" : "Hiding") + " $0 5m volume coins" +
        (!state.showDead && dead.length ? " (" + dead.length + " hidden)" : "") + " · Click any row to inspect it";
    }
    if (!shown.length) {
      tbody.innerHTML = '<tr><td colspan="8" class="empty-cell">' + (rows.length ? "Every scanned coin has $0 5-minute volume right now (dead). Turn on the toggle to see them." : "Waiting for scanned coins...") + '</td></tr>';
      return;
    }
    tbody.innerHTML = shown.map((r) => {
      const dec = source === "bot" ? decisionText(r) : { text: r.stage || "Live", cls: "tier-standard" };
      const sel = r.mint === state.selectedMint ? "selected" : "";
      const failed = Array.isArray(r.failed_rules) && r.failed_rules.length ? r.failed_rules.slice(0, 2).map(plainRule).join(", ") : "";
      const deadCls = Number(r.volume_5m_usd) > 0 ? "" : " dead-row";
      return '<tr class="clickable ' + sel + deadCls + '" data-select-mint="' + esc(r.mint) + '">' +
        '<td><div class="tok-cell"><span class="tok-sym">' + esc(r.symbol || shortMint(r.mint)) + '</span><span class="tok-mint">' + esc(shortMint(r.mint)) + '</span></div></td>' +
        '<td><span class="tier-badge ' + dec.cls + '">' + esc(dec.text) + '</span>' + (failed ? '<span class="tok-mint rule-note">' + esc(failed) + '</span>' : "") + '</td>' +
        '<td class="num">' + fmtUsd(r.mcap_usd) + '</td>' +
        '<td class="num">' + fmtUsd(r.liquidity_usd) + '</td>' +
        '<td class="num">' + fmtUsd(r.volume_5m_usd) + '</td>' +
        '<td>' + flowCellHtml(r) + '</td>' +
        '<td>' + holderCellHtml(r) + '</td>' +
        '<td><button class="chart-btn" data-chart-mint="' + esc(r.mint) + '">Inspect</button></td>' +
        '</tr>';
    }).join("");
  }

  function symbolForMint(mint) {
    const bs = state.botState || {};
    const pos = (bs.open_positions || []).concat(bs.closed_trades || []).find((p) => p.mint === mint);
    if (pos && pos.symbol) return pos.symbol;
    const s = scannerRowFor(mint);
    if (s && s.symbol) return s.symbol;
    const mk = state.marketFeed.get(mint);
    if (mk && mk.symbol) return mk.symbol;
    const d = state.coinDetails.get(mint);
    if (d && d.symbol) return d.symbol;
    return shortMint(mint);
  }

  function renderInspectorPills() {
    const wrap = document.getElementById("insp-pills");
    if (!wrap) return;
    const pills = [];
    const seen = new Set();
    const add = (mint, symbol, kind) => {
      if (!mint || seen.has(mint)) return;
      seen.add(mint);
      pills.push({ mint, symbol: symbol || shortMint(mint), kind });
    };
    for (const p of (state.botState && state.botState.open_positions) || []) add(p.mint, p.symbol, "open");
    const { rows } = currentScannerRows();
    for (const r of rows.filter((r) => Number(r.volume_5m_usd) > 0).slice(0, 8)) add(r.mint, r.symbol, "scan");
    for (const m of state.manualMints) add(m.mint, symbolForMint(m.mint), "manual");
    if (state.selectedMint) add(state.selectedMint, symbolForMint(state.selectedMint), "selected");
    if (!pills.length) {
      wrap.innerHTML = '<span class="insp-pill-empty">No coins yet. Paste a mint address above to inspect one.</span>';
      return;
    }
    const kindLabel = { open: "Open", scan: "Scanned", manual: "Pasted", selected: "Selected" };
    const symCount = new Map();
    for (const p of pills) symCount.set(p.symbol, (symCount.get(p.symbol) || 0) + 1);
    wrap.innerHTML = pills.map((p) =>
      '<button class="insp-pill ' + (p.mint === state.selectedMint ? "active" : "") + ' pill-' + p.kind + '" data-inspect-mint="' + esc(p.mint) + '" title="' + esc(p.mint) + '">' +
      '<span class="pill-kind">' + kindLabel[p.kind] + '</span>' + esc(p.symbol) + (symCount.get(p.symbol) > 1 ? ' <span class="pill-mint">' + esc(p.mint.slice(0, 4)) + '</span>' : "") + '</button>').join("");
  }

  function applyInspLayout() {
    const grid = document.getElementById("insp-grid");
    if (!grid) return;
    grid.className = "insp-grid layout-" + state.inspLayout;
    document.querySelectorAll("[data-insp-layout]").forEach((b) => b.classList.toggle("active", b.dataset.inspLayout === state.inspLayout));
  }

  function renderInspector() {
    const mint = state.selectedMint;
    renderInspectorPills();
    applyInspLayout();
    const symEl = document.getElementById("insp-symbol");
    const line = document.getElementById("insp-mint-line");
    if (symEl) symEl.textContent = mint ? symbolForMint(mint) : "--";
    if (line) line.textContent = mint ? "Mint: " + mint : "No coin selected yet.";

    const dexOpen = document.getElementById("insp-dex-open");
    const bmOpen = document.getElementById("insp-bubble-open");
    const pumpOpen = document.getElementById("insp-pump-open");
    if (dexOpen) dexOpen.href = mint ? "https://dexscreener.com/solana/" + mint : "#";
    if (bmOpen) bmOpen.href = mint ? bmMapUrl(mint) : "#";
    if (pumpOpen) pumpOpen.href = mint ? "https://pump.fun/coin/" + mint : "#";

    const iframe = document.getElementById("insp-dex-iframe");
    const empty = document.getElementById("insp-dex-empty");
    if (iframe) {
      if (mint && state.inspDexMint !== mint) {
        state.inspDexMint = mint;
        iframe.src = "https://dexscreener.com/solana/" + encodeURIComponent(mint) + "?embed=1&theme=dark&trades=0&info=0";
        iframe.hidden = false;
        if (empty) empty.hidden = true;
      } else if (!mint) {
        iframe.hidden = true;
        if (empty) empty.hidden = false;
      }
    }
    renderBubbleCard();
    renderPumpCard();
    if (mint && state.inspDataMint !== mint) {
      state.inspDataMint = mint;
      loadInspectorData(mint);
    }
  }

  async function loadInspectorData(mint) {
    const jobs = [];
    jobs.push((async () => {
      try {
        const res = await fetch(DEX_BATCH_URL + mint, { cache: "no-store" });
        if (!res.ok) return;
        const pairs = await res.json();
        if (!Array.isArray(pairs) || !pairs.length) return;
        let best = null;
        for (const p of pairs) {
          const liq = Number((p.liquidity && p.liquidity.usd) || 0);
          if (!best || liq > best.liq) best = { p, liq };
        }
        rememberPair(mint, best.p);
      } catch (_e) {}
    })());
    if (!state.holderInfo.has(mint)) {
      jobs.push((async () => {
        try {
          const res = await fetch(RUGCHECK_URL + mint + "/report", { cache: "no-store" });
          if (!res.ok) { state.holderInfo.set(mint, { error: true }); return; }
          state.holderInfo.set(mint, summarizeHolders(await res.json()));
        } catch (_e) {
          state.holderInfo.set(mint, { error: true });
        }
      })());
    }
    if (!state.bmAvail.has(mint)) {
      jobs.push((async () => {
        try {
          const res = await fetch(BM_AVAIL_URL + mint, { cache: "no-store" });
          if (!res.ok) { state.bmAvail.set(mint, null); return; }
          const d = await res.json();
          state.bmAvail.set(mint, typeof d.availability === "boolean" ? d.availability : null);
        } catch (_e) {
          state.bmAvail.set(mint, null);
        }
      })());
    }
    await Promise.all(jobs);
    if (state.selectedMint === mint) {
      renderInspectorPills();
      const symEl = document.getElementById("insp-symbol");
      if (symEl) symEl.textContent = symbolForMint(mint);
      renderBubbleCard();
      renderPumpCard();
    }
  }

  function summarizeHolders(d) {
    const known = d.knownAccounts || {};
    const markets = new Set();
    for (const mk of d.markets || []) {
      if (mk && mk.pubkey) markets.add(mk.pubkey);
      for (const k of ["liquidityA", "liquidityB"]) if (mk && mk[k]) markets.add(mk[k]);
    }
    const isPool = (h) => {
      for (const a of [h.address, h.owner]) {
        if (!a) continue;
        if (markets.has(a)) return true;
        const k = known[a];
        if (k && /AMM|LOCKER|POOL/i.test(String(k.type || "") + " " + String(k.name || ""))) return true;
      }
      return false;
    };
    const holders = Array.isArray(d.topHolders) ? d.topHolders : [];
    const nonPool = holders.filter((h) => !isPool(h));
    const top10 = nonPool.slice(0, 10);
    const top10Pct = top10.reduce((s, h) => s + Number(h.pct || 0), 0);
    let insiderPct = null;
    if (Array.isArray(d.insiderNetworks) && d.insiderNetworks.length) {
      const supply = Number(d.token && d.token.supply) || 0;
      const amt = d.insiderNetworks.reduce((s, n) => s + Number(n.tokenAmount || 0), 0);
      insiderPct = supply > 0 ? (amt / supply) * 100 : null;
    }
    return {
      top10Pct: top10.length ? top10Pct : null,
      largestPct: top10.length ? Number(top10[0].pct || 0) : null,
      poolPct: holders.filter(isPool).reduce((s, h) => s + Number(h.pct || 0), 0),
      holders: d.totalHolders != null ? Number(d.totalHolders) : null,
      insidersDetected: d.graphInsidersDetected != null ? Number(d.graphInsidersDetected) : null,
      insiderPct,
    };
  }

  function pill(label, value, cls) {
    return '<span class="bm-pill ' + (cls || "") + '"><span class="bm-pill-label">' + esc(label) + '</span><strong class="num">' + esc(value) + '</strong></span>';
  }

  function pctText(v) {
    return v == null || !Number.isFinite(Number(v)) ? "--" : Number(v).toFixed(1) + "%";
  }

  function renderBubbleCard() {
    const pillsEl = document.getElementById("insp-bm-pills");
    const card = document.getElementById("insp-bm-card");
    if (!pillsEl || !card) return;
    const mint = state.selectedMint;
    if (!mint) {
      pillsEl.innerHTML = "";
      card.innerHTML = '<div class="widget-empty">Select a coin to see its holder check.</div>';
      return;
    }
    const scan = scannerRowFor(mint);
    const h = state.holderInfo.get(mint);
    const avail = state.bmAvail.get(mint);
    const bmScore = scan && scan.bubblemaps_score != null ? Number(scan.bubblemaps_score) : null;
    const top10 = h && h.top10Pct != null ? h.top10Pct : null;
    const cluster = scan && scan.cluster_pct != null ? Number(scan.cluster_pct) : (h && h.insiderPct != null ? h.insiderPct : null);
    const source = bmScore != null ? "Bubblemaps"
      : (scan && scan.distribution_source ? String(scan.distribution_source).replace(/_/g, " ")
      : (h && !h.error ? "Holder snapshot (RugCheck)" : "--"));

    let clusterText = pctText(cluster);
    if (cluster == null && h && h.insidersDetected != null) clusterText = h.insidersDetected > 0 ? h.insidersDetected + " insider groups" : "None detected";

    pillsEl.innerHTML = [
      pill("Decentralization score", bmScore != null && Number.isFinite(bmScore) ? bmScore.toFixed(0) : "Not published", bmScore != null ? "" : "muted"),
      pill("Cluster", clusterText, cluster != null && cluster >= 25 ? "bad" : ""),
      pill("Top 10 holders", pctText(top10), top10 != null && top10 >= 40 ? "bad" : top10 != null && top10 <= 25 ? "good" : ""),
      pill("Source", source),
    ].join("");

    let verdict = "Loading holder data...";
    let vcls = "";
    if (top10 != null) {
      if (top10 <= 25 && !(cluster >= 25)) { verdict = "Spread out: top 10 wallets hold " + pctText(top10) + " of supply (not counting the trading pool)."; vcls = "good"; }
      else if (top10 >= 40 || cluster >= 25) { verdict = "Concentrated: top 10 wallets hold " + pctText(top10) + " of supply. A few wallets could dump hard."; vcls = "bad"; }
      else { verdict = "Moderate: top 10 wallets hold " + pctText(top10) + " of supply."; }
    } else if (h && h.error) {
      verdict = "Holder snapshot unavailable right now. Open the Bubblemaps map for the full picture.";
    }

    const rows = [];
    if (h && !h.error) {
      rows.push(["Largest wallet (non-pool)", pctText(h.largestPct)]);
      rows.push(["Trading pool share", pctText(h.poolPct)]);
      rows.push(["Total holders", h.holders != null ? h.holders.toLocaleString("en-US") : "--"]);
      rows.push(["Insider groups flagged", h.insidersDetected != null ? String(h.insidersDetected) : "--"]);
    }
    if (scan && scan.distribution_label) rows.push(["Bot holder check", String(scan.distribution_label).replace(/_/g, " ")]);
    rows.push(["Bubblemaps map indexed", avail === true ? "Yes" : avail === false ? "Not indexed yet" : "Checking..."]);

    card.innerHTML = '<div class="bm-card">' +
      '<div class="bm-visual" aria-hidden="true"><span class="bubble b1"></span><span class="bubble b2"></span><span class="bubble b3"></span><span class="bubble b4"></span><span class="bubble b5"></span><span class="bubble b6"></span></div>' +
      '<p class="bm-verdict ' + vcls + '">' + esc(verdict) + '</p>' +
      '<div class="kv-list">' + rows.map((kv) => '<div class="kv"><span>' + esc(kv[0]) + '</span><strong class="num">' + esc(kv[1]) + '</strong></div>').join("") + '</div>' +
      '<p class="widget-note">Bubblemaps only lets its own site and approved partners show the map inside another page, so the live map opens in a new tab.</p>' +
      '<div class="widget-actions"><a class="big-btn btn-bubble" href="' + esc(bmMapUrl(mint)) + '" target="_blank" rel="noopener">Open Bubblemaps Map</a></div>' +
      '</div>';
  }

  function renderPumpCard() {
    const card = document.getElementById("insp-pump-card");
    if (!card) return;
    const mint = state.selectedMint;
    if (!mint) {
      card.innerHTML = '<div class="widget-empty">Select a coin to see its Pump.fun dashboard.</div>';
      return;
    }
    const d = state.coinDetails.get(mint) || {};
    const live = state.livePrices.get(mint) || {};
    const scan = scannerRowFor(mint) || {};
    const price = live.priceUsd || d.priceUsd || null;
    const mcap = live.mcapUsd || d.mcapUsd || scan.mcap_usd || null;
    const liq = live.liquidityUsd || d.liquidityUsd || scan.liquidity_usd || null;
    // Prefer the live DexScreener pair snapshot (refreshed every 15s) over the bot's
    // older scan snapshot, so a coin that has gone quiet shows its current 5m volume.
    const hasLive = d.vol5m != null && d.ts;
    const vol5m = hasLive ? d.vol5m : (scan.volume_5m_usd != null ? scan.volume_5m_usd : live.vol5m);
    const flowRow = hasLive ? {
      volume_5m_usd: vol5m,
      buys_5m: d.buys5m,
      sells_5m: d.sells5m,
    } : {
      volume_5m_usd: vol5m,
      buys_5m: scan.buys_5m,
      sells_5m: scan.sells_5m,
      buy_vol_5m_usd: scan.buy_vol_5m_usd,
      sell_vol_5m_usd: scan.sell_vol_5m_usd,
      buy_vol_pct: scan.buy_vol_pct,
      vol_flow_label: scan.vol_flow_label,
    };
    const f = flowInfo(flowRow);
    const tradesKnown = flowRow.buys_5m != null || flowRow.sells_5m != null;
    const trades = (Number(flowRow.buys_5m) || 0) + (Number(flowRow.sells_5m) || 0);
    const tradesText = trades ? trades.toLocaleString("en-US") : (tradesKnown ? "0" : "--");
    const age = d.pairCreatedAt ? fmtAge(Math.max(0, (Date.now() - d.pairCreatedAt) / 60000)) : "--";
    const stage = d.dexId ? (d.dexId === "pumpfun" ? "On Pump.fun" : d.dexId === "pumpswap" ? "Graduated to PumpSwap" : d.dexId) : "--";
    const chg = (v) => v == null || !Number.isFinite(Number(v)) ? "--" : fmtPct(Number(v));
    const chgCls = (v) => Number(v) > 0 ? "pos" : Number(v) < 0 ? "neg" : "";
    const dead = !(Number(vol5m) > 0);

    card.innerHTML = '<div class="pump-card">' +
      '<div class="pump-head"><div><div class="pump-sym">' + esc(symbolForMint(mint)) + '</div><div class="pump-name">' + esc(d.name || "") + '</div></div>' +
      '<span class="tier-badge tier-lotto">' + esc(stage) + '</span></div>' +
      '<div class="pump-price num">' + fmtPrice(price) + '</div>' +
      '<div class="pump-stats">' +
      '<div class="kv"><span>Market Cap</span><strong class="num">' + fmtUsd(mcap) + '</strong></div>' +
      '<div class="kv"><span>Liquidity</span><strong class="num">' + fmtUsd(liq) + '</strong></div>' +
      '<div class="kv"><span>5m Volume</span><strong class="num ' + (dead ? "neg" : "") + '">' + fmtUsd(vol5m || 0) + (dead ? " (dead)" : "") + '</strong></div>' +
      '<div class="kv"><span>5m Trades</span><strong class="num">' + tradesText + '</strong></div>' +
      '<div class="kv"><span>5m Change</span><strong class="num ' + chgCls(d.chg5m) + '">' + chg(d.chg5m) + '</strong></div>' +
      '<div class="kv"><span>1h Change</span><strong class="num ' + chgCls(d.chg1h) + '">' + chg(d.chg1h) + '</strong></div>' +
      '<div class="kv"><span>Age</span><strong class="num">' + esc(age) + '</strong></div>' +
      '<div class="kv"><span>1h Volume</span><strong class="num">' + (d.vol1h != null ? fmtUsd(d.vol1h) : "--") + '</strong></div>' +
      '</div>' +
      '<div class="pump-flow"><div class="flow-top"><span>5m Buy vs. Sell Volume</span>' + (f && f.buyPct != null ? '<span class="num">' + f.buyPct.toFixed(0) + '% buys</span>' : "") + '</div>' +
      flowCellHtml(flowRow) + '</div>' +
      '<p class="widget-note">Pump.fun blocks other sites from showing its coin page inside a frame, so this live card uses the same market data and links straight to Pump.fun.</p>' +
      '<div class="widget-actions">' +
      '<a class="big-btn btn-pump" href="https://pump.fun/coin/' + esc(mint) + '" target="_blank" rel="noopener">Open on Pump.fun</a>' +
      '<a class="big-btn btn-ghost" href="https://pump.fun/" target="_blank" rel="noopener">Pump.fun Explore</a>' +
      '</div></div>';
  }

  function inspectMint(mint, scroll) {
    selectToken(mint, false);
    if (scroll) {
      const el = document.getElementById("coin-inspector");
      if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }

  function bindInspectorEvents() {
    document.querySelectorAll("[data-insp-layout]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.inspLayout = btn.dataset.inspLayout;
        try { localStorage.setItem("inspLayout", state.inspLayout); } catch (_e) {}
        applyInspLayout();
      });
    });
    const form = document.getElementById("mint-form");
    if (form) {
      form.addEventListener("submit", (e) => {
        e.preventDefault();
        const input = document.getElementById("mint-input");
        let v = String(input.value || "").trim();
        const m = v.match(/[1-9A-HJ-NP-Za-km-z]{32,44}/);
        if (m) v = m[0];
        if (!BASE58_RE.test(v)) {
          showToast("That does not look like a Solana mint address.");
          return;
        }
        if (!state.manualMints.some((x) => x.mint === v)) state.manualMints.unshift({ mint: v });
        state.manualMints = state.manualMints.slice(0, 5);
        input.value = "";
        inspectMint(v, true);
        showToast("Inspecting " + shortMint(v));
      });
    }
    const dead = document.getElementById("show-dead-toggle");
    if (dead) {
      dead.checked = state.showDead;
      dead.addEventListener("change", () => {
        state.showDead = dead.checked;
        try { localStorage.setItem("showDeadCoins", state.showDead ? "1" : "0"); } catch (_e) {}
        renderScanner();
        renderMarketFeed();
      });
    }
    document.addEventListener("click", (e) => {
      const pillBtn = e.target.closest("[data-inspect-mint]");
      if (pillBtn) inspectMint(pillBtn.dataset.inspectMint, false);
    });
  }


  // ---------- Boot ----------
  async function boot() {
    bindEvents();
    bindInspectorEvents();
    await fetchBotState(true);
    await fetchLivePrices();
    connectPumpPortalWs();
    fetchDexTrending().then(() => refreshScannerFallback());

    // 12s Gist poll (ETag conditional so 304 does not burn rate limit)
    setInterval(() => fetchBotState(false), 12000);
    // 5s live DexScreener price batch for open positions + selected token
    setInterval(fetchLivePrices, 5000);
    // 1s clock update for "Synced Xs ago"
    setInterval(() => {
      updateSyncClock();
      updatePricePill();
    }, 1000);
    // 60s refresh for trending DEX Listed market feed
    setInterval(() => fetchDexTrending().then(() => refreshScannerFallback()), 60000);
    // Refresh the inspected coin's Pump.fun card + holder data every 15s
    setInterval(() => {
      if (state.selectedMint) {
        state.holderInfo.delete(state.selectedMint);
        loadInspectorData(state.selectedMint);
      }
    }, 15000);
  }

  boot();
})();
