// Solana Sniper — Live Trading Desk (trader-first 2-column terminal)
// Gist state sync (12s) + DexScreener live pair data (highest-liquidity pair: price,
// 5m/1h/6h/24h change, volume, txn counts). Data sources: Pump.fun + DexScreener + Helius only.

(function () {
  "use strict";

  const GIST_ID = "d61fd0fcc481611c3e13f11452a97f39";
  const GIST_OWNER = "jhatren927-ai";
  const GIST_FILE = "live-state.json";
  const GIST_API_URL = "https://api.github.com/gists/" + GIST_ID;
  const GIST_RAW_URL = "https://gist.githubusercontent.com/" + GIST_OWNER + "/" + GIST_ID + "/raw/" + GIST_FILE;
  const DEX_TOKENS_URL = "https://api.dexscreener.com/latest/dex/tokens/";
  const BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
  const STALE_SCAN_MS = 20 * 60 * 1000;
  const LIVE_MAX_AGE_MS = 3 * 60 * 1000;

  const PT_TIME = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles", hour: "numeric", minute: "2-digit", second: "2-digit", hour12: true,
  });
  const PT_SHORT = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles", hour: "numeric", minute: "2-digit", hour12: true,
  });

  const EXIT_REASON_MAP = {
    hard_stop: "Stop loss",
    playbook_hard_stop: "Hard stop (-20%)",
    trailing_stop: "Trailing stop",
    profit_protection_floor: "Profit floor stop",
    ratchet_stop: "Profit floor stop",
    dead_volume: "Low volume exit",
    time_stop: "Time limit exit",
    initial_out: "Partial profit taken",
    distribution_scale_out: "Scaled out",
    rug_exit: "Liquidity drop exit",
    liquidity_pull: "Liquidity drop exit",
    manual_close: "Manual close",
    zero_buyer_interest: "Zero buyer interest",
    exit_plan_trim1: "Trim 1",
    exit_plan_scalp_trim: "Trim 1",
    exit_plan_trim2: "Trim 2",
    exit_plan_breakeven_floor: "Breakeven stop",
    breakeven_stop: "Breakeven stop",
    structure_collapse: "Chart collapsed",
    structure_breakdown: "Structure broke down",
    weak_top_scalp_exit: "Scalp at weak top",
    closed: "Closed",
  };

  const RULE_MAP = {
    single_whale_dump_impact: "One large holder could dump the price",
    dead_no_social_coin: "No socials and weak demand",
    duplicate_symbol_clone: "Duplicate ticker clone",
    no_entry_trigger: "No entry setup",
    dead_liquidity: "Liquidity too thin",
    block0_sniper_bundle: "Launch-block sniper bundle",
    below_dex_mcap_floor: "Market cap below floor",
    cluster_dump_impact: "Linked wallet cluster could dump",
    below_dex_fees_floor: "Too little trading fees paid (low real activity)",
    late_ceiling_fading_volume: "Late entry into ceiling on fading volume",
    htf_extended_top: "Extended multi-hour top",
    htf_1h_vertical: "Vertical 1h move, no pullback",
    borderline_b_plus_review: "Borderline setup, needs review",
    stretched_vertical_spike: "Stretched vertical spike",
    no_confirmed_chart_structure: "No confirmed chart structure",
    cvd_not_rising: "Buy pressure not rising",
    no_sensible_bid_location: "No sensible entry level",
    weak_or_unverified_helius_flow: "Helius flow weak or unverified",
    volume_not_expanding: "Volume not expanding",
    bearish_structure_falling_knife: "Bearish structure, falling knife",
  };

  const state = {
    botState: null,
    gistEtag: null,
    syncError: false,
    selectedMint: null,
    inspDexMint: null,
    hist: "closed",
    sortKey: "vol",
    sortDir: "desc",
    dexPairs: new Map(),    // mint -> live DexScreener pair snapshot
    manualMints: [],
  };

  // ---------- helpers ----------
  function esc(v) {
    return String(v == null ? "" : v)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
  function num(v) {
    if (v == null || v === "") return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  function clean(text) {
    return String(text || "")
      .replace(/moon\s*bag/gi, "runner")
      .replace(/bonding[\s_-]*curve/gi, "launch stage");
  }
  function fmtUsd(v, signed) {
    const n = num(v);
    if (n == null) return "--";
    const abs = Math.abs(n);
    const prefix = signed ? (n > 0 ? "+$" : n < 0 ? "-$" : "$") : (n < 0 ? "-$" : "$");
    if (abs >= 1e6) return prefix + (abs / 1e6).toFixed(2) + "M";
    if (abs >= 1e4) return prefix + (abs / 1e3).toFixed(1) + "K";
    return prefix + abs.toFixed(2);
  }
  function fmtPrice(v) {
    const n = num(v);
    if (n == null || n <= 0) return "--";
    if (n >= 1) return "$" + n.toFixed(4);
    if (n >= 0.01) return "$" + n.toFixed(5);
    if (n >= 0.0001) return "$" + n.toFixed(6);
    return "$" + n.toPrecision(4);
  }
  function fmtPct(v) {
    const n = num(v);
    if (n == null) return "--";
    return (n > 0 ? "+" : "") + n.toFixed(1) + "%";
  }
  function fmtPctShort(v) {
    const n = num(v);
    if (n == null) return "--";
    const a = Math.abs(n);
    const s = a >= 1000 ? (a / 1000).toFixed(1) + "K" : a >= 100 ? a.toFixed(0) : a.toFixed(1);
    return (n > 0 ? "+" : n < 0 ? "-" : "") + s + "%";
  }
  function fmtInt(v) {
    const n = num(v);
    return n == null ? "--" : Math.round(n).toLocaleString("en-US");
  }
  function shortMint(m) {
    if (!m || m.length <= 12) return m || "";
    return m.slice(0, 4) + "…" + m.slice(-4);
  }
  function pst(iso, withSec) {
    if (!iso) return "--";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "--";
    return (withSec ? PT_TIME : PT_SHORT).format(d) + " PT";
  }
  function holdText(a, b) {
    const t0 = new Date(a || 0).getTime();
    const t1 = new Date(b || 0).getTime();
    if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 < t0 || !t0) return "--";
    const s = Math.round((t1 - t0) / 1000);
    if (s < 60) return s + "s";
    const m = Math.floor(s / 60);
    if (m < 60) return m + "m " + (s % 60) + "s";
    const h = Math.floor(m / 60);
    if (h < 48) return h + "h " + (m % 60) + "m";
    return Math.floor(h / 24) + "d " + (h % 24) + "h";
  }
  function exitLabel(raw) {
    const k = String(raw || "closed").toLowerCase().trim();
    if (EXIT_REASON_MAP[k]) return EXIT_REASON_MAP[k];
    return clean(k.replace(/_/g, " ")).replace(/\b\w/g, (c) => c.toUpperCase());
  }
  function ruleLabel(rule) {
    const k = String(rule || "").toLowerCase();
    if (RULE_MAP[k]) return RULE_MAP[k];
    return clean(k.replace(/_/g, " ")).replace(/^\w/, (c) => c.toUpperCase());
  }
  function showToast(msg) {
    const el = document.getElementById("toast");
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => { el.hidden = true; }, 2800);
  }
  function $(id) { return document.getElementById(id); }
  function setText(id, txt) { const el = $(id); if (el) el.textContent = txt; }

  // ---------- bot state ----------
  async function fetchBotState() {
    try {
      const headers = { Accept: "application/vnd.github+json" };
      if (state.gistEtag) headers["If-None-Match"] = state.gistEtag;
      const res = await fetch(GIST_API_URL, { headers, cache: "no-store" });
      if (res.status === 304) { state.syncError = false; renderTopBar(); return; }
      if (!res.ok) throw new Error("HTTP " + res.status);
      const etag = res.headers.get("ETag");
      if (etag) state.gistEtag = etag;
      const gist = await res.json();
      const f = gist && gist.files && gist.files[GIST_FILE];
      if (!f || !f.content) throw new Error("missing file");
      applyBotState(JSON.parse(f.content));
    } catch (_e) {
      try {
        const res = await fetch(GIST_RAW_URL + "?t=" + Math.floor(Date.now() / 15000), { cache: "no-store" });
        if (!res.ok) throw new Error("raw");
        applyBotState(await res.json());
      } catch (_e2) {
        state.syncError = true;
        renderTopBar();
      }
    }
  }

  function applyBotState(parsed) {
    state.botState = parsed;
    state.syncError = false;
    if (!state.selectedMint) {
      const op = parsed.open_positions || [];
      if (op.length) state.selectedMint = op[0].mint;
      else {
        const clean0 = scannerCandidates().filter((r) => !isDeadOrStale(r));
        if (clean0.length) state.selectedMint = clean0[0].mint;
        else if ((parsed.scanner_watchlist || []).length) state.selectedMint = parsed.scanner_watchlist[0].mint;
      }
    }
    renderAll();
    refreshMarketData();
  }

  function watchlist() {
    const rows = state.botState && state.botState.scanner_watchlist;
    return Array.isArray(rows) ? rows.filter((r) => r && r.mint) : [];
  }
  function skipsList() {
    const bs = state.botState || {};
    const rows = Array.isArray(bs.recent_skips) ? bs.recent_skips.filter((r) => r && r.mint) : watchlist().filter(isSkip);
    // Only legit coins skipped for timing / flow / setup reasons; garbage is never shown.
    return rows.filter((r) => !isScamRow(r));
  }
  function pendingApprovals() {
    const rows = state.botState && state.botState.pending_approvals;
    return Array.isArray(rows) ? rows.filter((r) => r && (r.mint || r.symbol)) : [];
  }
  // Client-side safety net mirroring the backend garbage exclusion.
  // Obvious garbage is hidden from every view (Clean Radar, Skips).
  const TRASH_RULES = ["duplicate_symbol_clone", "ticker_clone", "dead_no_social_coin", "bump_bot", "wash_dominated",
    "rug", "honeypot", "serial_rugger", "serial_factory", "zero_5m_volume", "dead_liquidity", "mayhem_micro_liquidity",
    "micro_liquidity_pool", "no_pair", "no_active_market", "single_whale_dump", "largest_non_pool_holder",
    "cluster_dump_impact", "bundled_sybil", "insider_funded_cluster", "insider_cluster", "block0_sniper",
    "shared_funder_links", "holders_concentrated", "mint_authority", "freeze_authority"];
  function isScamRow(r) {
    if (!r) return false;
    if (r.bump_bot_flag === true) return true;
    const syb = num(r.sybil_equal_balance_pct);
    if (syb != null && syb >= 50) return true;
    const largest = num(r.largest_non_pool_holder_pct);
    if (largest != null && largest >= 20) return true;
    const top10 = num(r.top10_pct);
    if (top10 != null && top10 >= 50) return true;
    if (String(r.distribution_status || "") === "bundled_cluster_risk") return true;
    const rules = Array.isArray(r.failed_rules) ? r.failed_rules.map((x) => String(x).toLowerCase()) : [];
    if (rules.some((x) => TRASH_RULES.some((k) => x.includes(k)))) return true;
    const vol = num(r.volume_5m_usd);
    if (vol != null && vol <= 0) return true;
    const liq = num(r.liquidity_usd);
    if (liq != null && liq < 3000 && r.liquidity_reported !== false) return true;
    return false;
  }
  function openPositions() {
    const rows = state.botState && state.botState.open_positions;
    return Array.isArray(rows) ? rows : [];
  }
  function closedTrades() {
    const bs = state.botState || {};
    const rows = Array.isArray(bs.closed_trades) ? bs.closed_trades : Array.isArray(bs.closed_positions) ? bs.closed_positions : [];
    return rows.filter((c) => c && typeof c === "object");
  }

  // ---------- live market data ----------
  async function fetchDexPairs(mints) {
    const all = Array.from(new Set(mints.filter(Boolean)));
    // DexScreener caps a tokens response at 30 pairs, and one coin can have several pairs,
    // so ask for a few mints at a time and re-request any mint that came back missing.
    const found = new Set();
    for (let i = 0; i < all.length; i += 5) {
      const got = await fetchDexChunk(all.slice(i, i + 5));
      for (const m of got) found.add(m);
    }
    const missing = all.filter((m) => !found.has(m));
    for (const m of missing.slice(0, 12)) await fetchDexChunk([m]);
  }
  async function fetchDexChunk(list) {
    if (!list.length) return [];
    try {
      const res = await fetch(DEX_TOKENS_URL + list.join(","), { cache: "no-store" });
      if (!res.ok) return [];
      const payload = await res.json();
      const pairs = Array.isArray(payload) ? payload : (payload && Array.isArray(payload.pairs) ? payload.pairs : []);
      const best = new Map();
      for (const p of pairs) {
        if (!p || (p.chainId && p.chainId !== "solana")) continue;
        const m = p.baseToken && p.baseToken.address;
        if (!m || !list.includes(m)) continue;
        // Highest-liquidity Solana pair wins, so a live PumpSwap pool beats a dead Pump.fun pair.
        const liq = num(p.liquidity && p.liquidity.usd) || 0;
        const vol = num(p.volume && p.volume.h24) || 0;
        const prev = best.get(m);
        if (!prev || liq > prev.liq || (liq === prev.liq && vol > prev.vol)) best.set(m, { p, liq, vol });
      }
      const now = Date.now();
      const pc = (p, k) => (p.priceChange && p.priceChange[k] != null ? num(p.priceChange[k]) : null);
      for (const [m, { p, liq }] of best.entries()) {
        state.dexPairs.set(m, {
          symbol: (p.baseToken && p.baseToken.symbol) || "",
          dexId: String(p.dexId || ""),
          pairAddress: p.pairAddress || "",
          priceUsd: num(p.priceUsd),
          mcapUsd: num(p.marketCap) || num(p.fdv),
          liquidityUsd: liq || null,
          vol5m: num(p.volume && p.volume.m5),
          vol1h: num(p.volume && p.volume.h1),
          buys5m: p.txns && p.txns.m5 ? num(p.txns.m5.buys) : null,
          sells5m: p.txns && p.txns.m5 ? num(p.txns.m5.sells) : null,
          chg5m: pc(p, "m5"),
          chg1h: pc(p, "h1"),
          chg6h: pc(p, "h6"),
          chg24h: pc(p, "h24"),
          pairCreatedAt: num(p.pairCreatedAt),
          ts: now,
        });
      }
      return Array.from(best.keys());
    } catch (_e) { return []; }
  }

  function liveDex(mint) {
    const d = mint ? state.dexPairs.get(mint) : null;
    return d && Date.now() - d.ts < LIVE_MAX_AGE_MS ? d : null;
  }

  async function refreshMarketData() {
    const mints = [];
    for (const p of openPositions()) mints.push(p.mint);
    for (const r of watchlist()) mints.push(r.mint);
    for (const r of skipsList()) mints.push(r.mint);
    if (state.selectedMint) mints.push(state.selectedMint);
    for (const m of state.manualMints) mints.push(m);
    await fetchDexPairs(mints);
    renderTopBar();
    renderPositions();
    renderScanner();
    renderSkips();
    renderInspector();
    renderSmartMoney();
  }

  // ---------- market view of one coin ----------
  // Live DexScreener pair data (fresh) wins for price changes, volume and txn counts,
  // because the bot's scan snapshot can be minutes old.
  function activity(row) {
    const mint = row && row.mint;
    const live = liveDex(mint);
    const chg = live && live.chg5m != null ? live.chg5m : num(row && row.price_change_5m);
    const chg1h = live && live.chg1h != null ? live.chg1h : num(row && row.price_change_1h);
    const vol = live && live.vol5m != null ? live.vol5m : num(row && (row.volume_5m_usd != null ? row.volume_5m_usd : row.vol5m));
    const buys = live && live.buys5m != null ? live.buys5m : num(row && row.buys_5m);
    const sells = live && live.sells5m != null ? live.sells5m : num(row && row.sells_5m);
    const liq = live && live.liquidityUsd ? live.liquidityUsd : num(row && row.liquidity_usd);
    return {
      chg, chg1h, vol, buys, sells, live: !!live,
      chg6h: live ? live.chg6h : null,
      chg24h: live ? live.chg24h : null,
      ratio: buys != null && sells != null ? (sells > 0 ? buys / sells : buys > 0 ? Infinity : null) : null,
      volLiq: vol != null && liq > 0 ? vol / liq : null,
      mcap: live && live.mcapUsd ? live.mcapUsd : num(row && row.mcap_usd),
      liq,
      dexId: live ? live.dexId : "",
    };
  }

  // Trend / flow badge. Always judged on live DexScreener 5m + 1h change first
  // (snapshot only until the live fetch returns), so a dumping coin is never shown as rising.
  //   DUMPING      live 5m <= -8%, or live 5m <= -5% and 1h < 0
  //   FALLING      live 5m < -1%
  //   BUYING / UP  live 5m >= +3%, 1h >= -5%, and 5m buys >= 5m sells
  //   MIXED / BASE everything else
  function trendBadge(a) {
    const c5 = a.chg;
    const c1 = a.chg1h;
    const buys = a.buys;
    const sells = a.sells;
    if (c5 != null && (c5 <= -8 || (c5 <= -5 && c1 != null && c1 < 0))) {
      return { label: "DUMPING", cls: "tag-dump", key: "dump" };
    }
    if (c5 != null && c5 < -1) return { label: "FALLING", cls: "tag-sell", key: "fall" };
    const sellersLead = buys != null && sells != null && sells > buys;
    const up = c5 != null && c5 >= 3 &&
      (c1 == null || c1 >= -5) &&
      !(c5 < 0) && !(c1 != null && c1 <= -10) && !sellersLead;
    if (up) return { label: "BUYING / UP", cls: "tag-buy", key: "up" };
    return { label: "MIXED / BASE", cls: "tag-neutral", key: "mixed" };
  }

  function chgHtml(chg) {
    if (chg == null) return '<span class="muted">--</span>';
    const cls = chg < 0 ? "neg" : chg > 0 ? "pos" : "";
    return '<span class="chg ' + cls + '">' + fmtPctShort(chg) + "</span>";
  }

  function ratioText(a) {
    if (a.buys == null && a.sells == null) return "";
    const r = a.ratio;
    const rt = r == null ? "" : r === Infinity ? " · ∞" : " · " + r.toFixed(2) + "x";
    return fmtInt(a.buys || 0) + "B / " + fmtInt(a.sells || 0) + "S" + rt;
  }

  function flowHtml(row) {
    const a = activity(row);
    const b = trendBadge(a);
    const pctTxt = a.chg != null && (b.key === "dump" || b.key === "fall") ? " " + fmtPctShort(a.chg) : "";
    return '<div class="flow">' +
      '<div class="flow-line"><span class="flow-tag ' + b.cls + '" data-trend="' + b.key + '">' + esc(b.label + pctTxt) + "</span>" +
      '<span class="flow-src" title="' + (a.live ? "Live DexScreener" : "Last bot scan") + '">' + (a.live ? "live" : "scan") + "</span></div>" +
      '<div class="flow-sub num">' + esc(ratioText(a) || "5m vol " + fmtUsd(a.vol)) + "</div>" +
      "</div>";
  }

  function venueHtml(mint, dexId) {
    let v = "";
    const d = String(dexId || "").toLowerCase();
    if (d === "pumpfun") v = "Pump.fun";
    else if (d === "pumpswap") v = "PumpSwap";
    else if (d === "raydium") v = "Raydium";
    else if (d === "meteora" || d === "meteora-dlmm") v = "Meteora";
    else if (d) v = d.charAt(0).toUpperCase() + d.slice(1);
    else if (String(mint || "").toLowerCase().endsWith("pump")) v = "Pump.fun";
    if (!v) return "";
    return '<span class="venue ' + (v === "Pump.fun" ? "venue-pump" : "") + '">' + esc(v) + "</span>";
  }

  function linksHtml(mint) {
    const m = esc(mint);
    return '<span class="pos-links">' +
      '<a class="lnk" href="https://dexscreener.com/solana/' + m + '" target="_blank" rel="noopener">DexScreener ↗</a>' +
      '<a class="lnk" href="https://pump.fun/coin/' + m + '" target="_blank" rel="noopener">Pump.fun ↗</a>' +
      '<a class="lnk" href="https://v2.bubblemaps.io/map?chain=solana&address=' + m + '" target="_blank" rel="noopener">Bubblemaps ↗</a>' +
      "</span>";
  }

  // ---------- performance analytics ----------
  function livePositionPrice(p) {
    const d = state.dexPairs.get(p.mint);
    if (d && d.priceUsd > 0 && Date.now() - d.ts < 60000) return d.priceUsd;
    return num(p.current_price_usd) || num(p.entry_price_usd) || 0;
  }

  function positionPnl(p) {
    const px = livePositionPrice(p);
    const entry = num(p.entry_price_usd) || 0;
    const tokens = num(p.tokens_held) || 0;
    const cost = num(p.cost_basis_usd) || 0;
    const value = tokens > 0 && px > 0 ? tokens * px : cost;
    return {
      px, value,
      usd: value - cost,
      pct: entry > 0 && px > 0 ? ((px - entry) / entry) * 100 : 0,
    };
  }

  function tradeStats() {
    const closed = closedTrades().slice().sort((a, b) => new Date(a.exit_time || 0) - new Date(b.exit_time || 0));
    const pnls = closed.map((c) => num(c.realized_pnl_usd) || 0);
    const wins = pnls.filter((x) => x > 0);
    const losses = pnls.filter((x) => x < 0);
    const grossWin = wins.reduce((s, x) => s + x, 0);
    const grossLoss = Math.abs(losses.reduce((s, x) => s + x, 0));
    const realized = pnls.reduce((s, x) => s + x, 0);
    const bs = state.botState || {};
    const start = num(bs.bankroll_usd) != null ? num(bs.bankroll_usd) : 0;
    // Cumulative closed-trade equity curve, starting from the account's starting bankroll.
    let eq = start;
    let peak = start;
    let maxDd = 0;
    let maxDdPct = 0;
    for (const x of pnls) {
      eq += x;
      if (eq > peak) peak = eq;
      const dd = peak - eq;
      if (dd > maxDd) { maxDd = dd; maxDdPct = peak > 0 ? (dd / peak) * 100 : 0; }
    }
    const decided = wins.length + losses.length;
    return {
      n: closed.length,
      wins: wins.length,
      losses: losses.length,
      winRate: decided ? (wins.length / decided) * 100 : null,
      profitFactor: grossLoss > 0 ? grossWin / grossLoss : wins.length ? Infinity : null,
      avgWin: wins.length ? grossWin / wins.length : null,
      avgLoss: losses.length ? -(grossLoss / losses.length) : null,
      realized,
      maxDd,
      maxDdPct,
    };
  }

  function renderTopBar() {
    const bs = state.botState;
    const dot = $("sync-dot");
    const sync = $("sync-text");
    const label = $("status-label");
    if (!bs) {
      if (state.syncError) {
        if (sync) sync.textContent = "Sync retrying…";
        if (dot) dot.className = "dot error";
        if (label) label.textContent = "Syncing";
      }
      return;
    }
    const opens = openPositions();
    const unreal = opens.reduce((s, p) => s + positionPnl(p).usd, 0);
    const openValue = opens.reduce((s, p) => s + positionPnl(p).value, 0);
    const cash = num(bs.cash_usd) || 0;
    const equity = cash + openValue;
    const st = tradeStats();
    const realized = num(bs.realized_pnl_usd) != null ? num(bs.realized_pnl_usd) : st.realized;
    const total = realized + unreal;
    const base = num(bs.bankroll_usd) != null ? num(bs.bankroll_usd) - realized : null;
    const totalPct = base && base > 0 ? (total / base) * 100 : num(bs.total_pnl_pct);

    setText("kpi-equity", fmtUsd(equity));
    setText("kpi-cash", fmtUsd(cash));
    const t = $("kpi-total");
    if (t) {
      t.textContent = fmtUsd(total, true) + (totalPct != null ? " (" + fmtPct(totalPct) + ")" : "");
      t.className = "num " + (total > 0 ? "pos" : total < 0 ? "neg" : "");
    }
    setText("kpi-total-split", "R " + fmtUsd(realized, true) + " · U " + fmtUsd(unreal, true));

    const wr = $("kpi-winrate");
    if (wr) {
      wr.textContent = st.winRate != null ? st.wins + "W / " + st.losses + "L · " + st.winRate.toFixed(1) + "%" : "--";
      wr.className = "num " + (st.winRate == null ? "" : st.winRate >= 50 ? "pos" : "neg");
    }
    const pf = $("kpi-pf");
    if (pf) {
      pf.textContent = st.profitFactor == null ? "--" : st.profitFactor === Infinity ? "∞" : st.profitFactor.toFixed(2);
      pf.className = "num " + (st.profitFactor == null ? "" : st.profitFactor >= 1 ? "pos" : "neg");
    }
    const avg = $("kpi-avg");
    if (avg) {
      avg.innerHTML = '<span class="pos">' + (st.avgWin != null ? fmtUsd(st.avgWin, true) : "--") + '</span> / <span class="neg">' + (st.avgLoss != null ? fmtUsd(st.avgLoss, true) : "--") + "</span>";
    }
    const dd = $("kpi-dd");
    if (dd) {
      dd.textContent = st.n ? "-$" + st.maxDd.toFixed(2) + " (" + st.maxDdPct.toFixed(1) + "%)" : "--";
      dd.className = "num " + (st.maxDd > 0 ? "neg" : "");
    }

    setText("mode-badge", bs.mode === "LIVE" ? "Live" : "Paper");
    const ap = $("approval-pill");
    if (ap) ap.hidden = bs.require_user_approval !== true;
    const sp = $("source-pill");
    if (sp) sp.textContent = bs.data_sources || "Pump.fun + DexScreener + Helius";

    const updatedMs = bs.updated_at ? new Date(bs.updated_at).getTime() : Date.now();
    const age = Math.max(0, Math.round((Date.now() - updatedMs) / 1000));
    const fresh = age <= 90 && !state.syncError;
    if (dot) dot.className = "dot " + (state.syncError ? "error" : fresh ? "live" : "stale");
    if (label) label.textContent = state.syncError ? "Syncing" : fresh ? "Live" : "Stale";
    if (sync) sync.textContent = (state.syncError ? "retrying · " : "") + "Bot " + pst(bs.updated_at || new Date(updatedMs).toISOString(), true);
  }

  // ---------- safety badges, token age, Pump.fun graduation ----------
  // Every value comes from the bot's live-state export or live DexScreener data.
  // A missing value renders as a muted "—" (or the chip is left out); nothing is guessed.
  function boolish(v) {
    if (v === true || v === 1 || v === "1" || v === "true") return true;
    if (v === false || v === 0 || v === "0" || v === "false") return false;
    return null;
  }
  function tokenSources(mint) {
    const bs = state.botState || {};
    const out = [];
    const push = (r) => { if (r && typeof r === "object" && !out.includes(r)) out.push(r); };
    push(openPositions().find((p) => p.mint === mint));
    push(watchlist().find((r) => r.mint === mint));
    const skips = Array.isArray(bs.recent_skips) ? bs.recent_skips : [];
    push(skips.find((r) => r && r.mint === mint));
    if (Array.isArray(bs.review_queue)) push(bs.review_queue.find((r) => r && r.mint === mint));
    if (Array.isArray(bs.setup_watchlist)) push(bs.setup_watchlist.find((r) => r && r.mint === mint));
    push(closedTrades().find((p) => p.mint === mint));
    // Nested safety / holder blocks, if the export groups them.
    for (const r of out.slice()) {
      for (const k of ["safety", "holders", "token", "security"]) if (r[k] && typeof r[k] === "object") push(r[k]);
    }
    return out;
  }
  function pickField(sources, keys) {
    for (const s of sources) {
      for (const k of keys) {
        if (Object.prototype.hasOwnProperty.call(s, k) && s[k] !== undefined && s[k] !== null && s[k] !== "") return s[k];
      }
    }
    return undefined;
  }
  function authorityRevoked(sources, kind) {
    const direct = boolish(pickField(sources, [kind + "_auth_revoked", kind + "_authority_revoked"]));
    if (direct != null) return direct;
    const present = boolish(pickField(sources, [kind + "_authority_present", kind + "_authority_enabled", kind + "_auth_present"]));
    if (present != null) return !present;
    return null;
  }
  function tokenAgeSec(mint, sources) {
    const d = state.dexPairs.get(mint);
    if (d && d.pairCreatedAt > 0) return Math.max(0, (Date.now() - d.pairCreatedAt) / 1000);
    const sec = num(pickField(sources, ["token_age_sec", "age_sec"]));
    if (sec != null && sec >= 0) return sec;
    const mins = num(pickField(sources, ["token_age_minutes", "pair_age_minutes", "age_minutes"]));
    if (mins != null && mins >= 0) return mins * 60;
    return null;
  }
  function fmtAge(sec) {
    if (sec == null) return null;
    if (sec < 60) return "<1m";
    const m = Math.floor(sec / 60);
    if (m < 60) return m + "m";
    const h = Math.floor(m / 60);
    if (h < 24) return h + "h";
    return Math.floor(h / 24) + "d";
  }
  const GRAD_TARGET_USD = 69000;
  function graduationInfo(mint, sources) {
    const d = state.dexPairs.get(mint);
    const dexId = String((d && d.dexId) || pickField(sources, ["dex", "dex_id", "dexId"]) || "").toLowerCase();
    const isPumpMint = String(mint || "").toLowerCase().endsWith("pump");
    const explicitGrad = boolish(pickField(sources, ["graduated", "is_graduated", "pumpfun_graduated"]));
    const pctField = num(pickField(sources, ["graduation_progress_pct", "graduation_pct", "pumpfun_graduation_pct"]));
    const mcap = d && d.mcapUsd ? d.mcapUsd : num(pickField(sources, ["mcap_usd"]));
    const ammDex = ["pumpswap", "raydium", "meteora", "meteora-dlmm", "orca"].includes(dexId);
    if (dexId === "pumpfun") {
      let pct = pctField;
      if (pct == null && mcap > 0) pct = (mcap / GRAD_TARGET_USD) * 100;
      if (pct != null && pct <= 1 && pctField != null && pctField <= 1) pct = pct * 100;
      return { kind: "pre", pct: pct != null ? Math.max(0, Math.min(100, pct)) : null, mcap: mcap > 0 ? mcap : null };
    }
    if (pctField != null && pctField >= 100 && dexId !== "pumpfun") return { kind: "graduated" };
    if (ammDex && (isPumpMint || explicitGrad === true || dexId === "pumpswap")) return { kind: "graduated" };
    if (explicitGrad === true) return { kind: "graduated" };
    if (pctField != null && pctField < 100 && (isPumpMint || !dexId)) {
      return { kind: "pre", pct: Math.max(0, Math.min(100, pctField)), mcap: mcap > 0 ? mcap : null };
    }
    if (!dexId && isPumpMint && pctField != null) {
      const pct = pctField <= 1 ? pctField * 100 : pctField;
      return { kind: "pre", pct: Math.max(0, Math.min(100, pct)), mcap: mcap > 0 ? mcap : null };
    }
    return null;
  }
  function liquidityStatus(mint, sources, grad) {
    const locked = boolish(pickField(sources, ["lp_locked", "liquidity_locked"]));
    const lockedPct = num(pickField(sources, ["lp_locked_pct"]));
    if (locked === true || (lockedPct != null && lockedPct >= 95)) return { label: "LP Locked", cls: "sb-good" };
    const raw = String(pickField(sources, ["lp_status", "pool_status", "liquidity_label", "liquidity_status"]) || "").toLowerCase();
    if (raw.includes("lock")) return { label: "LP Locked", cls: "sb-good" };
    if (raw.includes("graduated")) return { label: "Graduated AMM", cls: "sb-info" };
    if (raw.includes("pump")) return { label: "Pump.fun Pool", cls: "sb-info" };
    if (grad && grad.kind === "pre") return { label: "Pump.fun Pool", cls: "sb-info" };
    if (grad && grad.kind === "graduated") return { label: "Graduated AMM", cls: "sb-info" };
    const d = state.dexPairs.get(mint);
    const dexId = String((d && d.dexId) || "").toLowerCase();
    if (["raydium", "meteora", "meteora-dlmm", "orca", "pumpswap"].includes(dexId)) return { label: "AMM Pool", cls: "sb-muted" };
    return null;
  }
  function sbChip(text, cls, title) {
    return '<span class="sb ' + cls + '"' + (title ? ' title="' + esc(title) + '"' : "") + ">" + esc(text) + "</span>";
  }
  function safetyChips(mint, opts) {
    const compact = opts && opts.compact;
    const sources = tokenSources(mint);
    const chips = [];
    const mintRev = authorityRevoked(sources, "mint");
    const freezeRev = authorityRevoked(sources, "freeze");
    if (!compact || mintRev != null) {
      chips.push(mintRev === true ? sbChip("Mint ✓", "sb-good", "Mint authority revoked")
        : mintRev === false ? sbChip("Mint ⚠", "sb-bad", "Mint authority still active")
        : sbChip("Mint —", "sb-muted", "Mint authority not checked yet"));
    }
    if (!compact || freezeRev != null) {
      chips.push(freezeRev === true ? sbChip("Freeze ✓", "sb-good", "Freeze authority revoked")
        : freezeRev === false ? sbChip("Freeze ⚠", "sb-bad", "Freeze authority still active")
        : sbChip("Freeze —", "sb-muted", "Freeze authority not checked yet"));
    }
    const top10 = num(pickField(sources, ["top10_pct", "top10_holder_pct"]));
    if (!compact || top10 != null) {
      chips.push(top10 == null ? sbChip("Top10 —", "sb-muted", "Top-10 holder share not checked yet")
        : sbChip("Top10 " + top10.toFixed(1) + "%", top10 < 25 ? "sb-good" : top10 < 40 ? "sb-warn" : "sb-bad", "Share held by the top 10 holders"));
    }
    const dev = num(pickField(sources, ["dev_pct", "dev_share_pct", "creator_pct", "deployer_pct", "dev_holding_pct"]));
    if (!compact || dev != null) {
      chips.push(dev == null ? sbChip("Dev —", "sb-muted", "Dev share not checked yet")
        : sbChip("Dev " + dev.toFixed(1) + "%", dev < 5 ? "sb-good" : dev < 10 ? "sb-warn" : "sb-bad", "Share held by the dev wallet"));
    }
    const grad = graduationInfo(mint, sources);
    const liq = liquidityStatus(mint, sources, grad);
    if (liq && !compact) chips.push(sbChip(liq.label, liq.cls, "Liquidity status"));
    const age = fmtAge(tokenAgeSec(mint, sources));
    if (!compact || age != null) chips.push(age == null ? sbChip("Age —", "sb-muted", "Token age unknown") : sbChip("Age " + age, "sb-age", "Token age since the pair was created"));
    return { chips, grad, top10 };
  }

  function graduationHtml(grad) {
    if (!grad) return "";
    if (grad.kind === "graduated") return '<span class="sb sb-good grad-pill">Graduated ✓</span>';
    const pct = grad.pct;
    const detail = grad.mcap != null ? " (" + fmtUsd(grad.mcap) + " / $69K)" : "";
    return '<div class="grad" title="Pump.fun graduation progress by market cap (graduates near $69K)">' +
      '<span class="grad-label num">Graduation: ' + (pct != null ? Math.round(pct) + "%" : "—") + esc(detail) + "</span>" +
      '<span class="grad-track"><span class="grad-fill" style="width:' + (pct != null ? pct.toFixed(1) : 0) + '%"></span></span>' +
      "</div>";
  }

  function renderInspectorSafety() {
    const box = $("insp-safety");
    if (!box) return;
    const mint = state.selectedMint;
    if (!mint) { box.hidden = true; box.innerHTML = ""; return; }
    const s = safetyChips(mint);
    box.hidden = false;
    box.innerHTML = '<div class="sb-row">' + s.chips.join("") + "</div>" + graduationHtml(s.grad);
  }

  function radarCoinMeta(mint) {
    const sources = tokenSources(mint);
    const bits = [];
    const age = fmtAge(tokenAgeSec(mint, sources));
    if (age != null) bits.push('<span class="rc-age" title="Token age">' + esc(age) + "</span>");
    const top10 = num(pickField(sources, ["top10_pct", "top10_holder_pct"]));
    if (top10 != null) {
      const cls = top10 < 25 ? "sb-good" : top10 < 40 ? "sb-warn" : "sb-bad";
      bits.push('<span class="rc-pill ' + cls + '" title="Top-10 holder share">Top10 ' + top10.toFixed(1) + "%</span>");
    }
    const dev = num(pickField(sources, ["dev_pct", "dev_share_pct", "creator_pct", "deployer_pct", "dev_holding_pct"]));
    if (dev != null) {
      const cls = dev < 5 ? "sb-good" : dev < 10 ? "sb-warn" : "sb-bad";
      bits.push('<span class="rc-pill ' + cls + '" title="Dev share">Dev ' + dev.toFixed(1) + "%</span>");
    }
    const grad = graduationInfo(mint, sources);
    if (grad && grad.kind === "graduated") bits.push('<span class="rc-pill sb-good">Graduated ✓</span>');
    else if (grad && grad.kind === "pre" && grad.pct != null) bits.push('<span class="rc-pill sb-info" title="Pump.fun graduation progress">Grad ' + Math.round(grad.pct) + "%</span>");
    return bits.length ? '<span class="coin-meta num">' + bits.join("") + "</span>" : "";
  }

  // ---------- smart money ----------
  function trackedWallets() {
    const bs = state.botState || {};
    const rows = Array.isArray(bs.tracked_wallets) ? bs.tracked_wallets : [];
    return rows.map((w) => (typeof w === "string" ? { wallet: w } : w)).filter((w) => w && typeof w === "object");
  }
  function smartFeed() {
    const bs = state.botState || {};
    const rows = Array.isArray(bs.smart_money_feed) ? bs.smart_money_feed : [];
    return rows.filter((r) => r && typeof r === "object");
  }
  function walletShort(w) {
    const a = String(w || "");
    return a.length > 10 ? a.slice(0, 4) + "…" + a.slice(-4) : a;
  }
  function feedTime(r) {
    const t = r.time || r.timestamp || r.timestamp_iso || r.block_time || r.at;
    if (t == null) return r.time_pt ? String(r.time_pt) : "--";
    if (typeof t === "number" || /^\d+$/.test(String(t))) {
      const n = Number(t);
      return pst(new Date(n < 1e12 ? n * 1000 : n).toISOString());
    }
    return pst(t);
  }
  function renderSmartMoney() {
    const box = $("smart-panel");
    if (!box || !state.botState) return;
    const bs = state.botState;
    const wallets = trackedWallets();
    const ft = (r) => new Date(r.time || r.timestamp || r.timestamp_iso || 0).getTime() || 0;
    const feed = smartFeed().slice().sort((a, b) => ft(b) - ft(a));
    setText("smart-count", String(feed.length));
    const exported = Array.isArray(bs.tracked_wallets) || Array.isArray(bs.smart_money_feed);
    if (!exported) {
      box.innerHTML = '<div class="empty empty-line">Smart-money data is not in the bot sync yet.</div>';
      return;
    }
    const walletHtml = wallets.length ? '<div class="sm-wallets">' + wallets.map((w, i) => {
      const addr = w.wallet || w.address || "";
      const label = clean(w.label || w.name || "") || ("Wallet " + (i + 1));
      const tier = String(w.tier || "").toLowerCase();
      return '<a class="sm-wallet" href="https://solscan.io/account/' + esc(addr) + '" target="_blank" rel="noopener" title="' + esc(clean(w.trade_style || w.style || "") || addr) + '">' +
        '<span class="sm-label">' + esc(label) + '</span><span class="sm-addr num">' + esc(walletShort(addr)) + "</span>" +
        (tier && tier !== "verified" ? '<span class="sm-tier">watch</span>' : "") + "</a>";
    }).join("") + "</div>" : "";
    let body;
    if (!feed.length) {
      body = '<div class="sm-empty muted">Watching ' + wallets.length + " skilled wallet" + (wallets.length === 1 ? "" : "s") + " — no fresh buys in current window</div>";
    } else {
      body = '<div class="table-wrap"><table class="tbl hist-tbl sm-tbl"><thead><tr><th class="num">Time (PT)</th><th>Wallet</th><th>Coin</th><th>Action</th><th class="num">Size</th></tr></thead><tbody>' +
        feed.slice(0, 40).map((r) => {
          const action = String(r.action || r.side || "").toUpperCase();
          const sell = action.includes("SELL");
          const size = num(r.size_usd != null ? r.size_usd : r.amount_usd);
          const sol = num(r.size_sol != null ? r.size_sol : r.amount_sol);
          const sizeTxt = size != null ? fmtUsd(size) : sol != null ? sol.toFixed(2) + " SOL" : "--";
          const label = clean(r.wallet_label || r.label || "") || walletShort(r.wallet || r.address || "");
          const coin = r.mint ? '<span class="coin sm-coin" data-mint="' + esc(r.mint) + '">' + esc(r.symbol || shortMint(r.mint)) + "</span>"
            : '<span class="coin">' + esc(r.symbol || "--") + "</span>";
          return '<tr class="' + (r.mint ? "clickable " : "") + (r.mint && r.mint === state.selectedMint ? "selected" : "") + '"' + (r.mint ? ' data-mint="' + esc(r.mint) + '"' : "") + ">" +
            '<td class="num" data-label="Time">' + esc(feedTime(r)) + "</td>" +
            '<td data-label="Wallet">' + esc(label) + "</td>" +
            "<td>" + coin + "</td>" +
            '<td data-label="Action"><span class="side-badge ' + (sell ? "side-sell" : "side-buy") + '">' + esc(action || "--") + "</span></td>" +
            '<td class="num" data-label="Size">' + esc(sizeTxt) + "</td></tr>";
        }).join("") + "</tbody></table></div>";
    }
    box.innerHTML = walletHtml + body;
  }

  // ---------- staged exit ladder ----------
  function ladderFlags(p) {
    const ex = positionExecs(p).map((e) => String(e.reason_raw || e.reason || "").toLowerCase());
    const L = p.ladder && typeof p.ladder === "object" && !Array.isArray(p.ladder) ? p.ladder : {};
    const trim1 = p.trim1_done === true || L.trim1_done === true || ex.some((r) => r.includes("trim1") || r.includes("scalp_trim") || r === "trim 1");
    const trim2 = p.trim2_done === true || L.trim2_done === true || ex.some((r) => r.includes("trim2") || r === "trim 2");
    const added = p.add_done === true || p.scaled_in === true || p.scale_in_done === true || L.add_done === true || L.scale_in_done === true || ex.some((r) => r.includes("add") || r.includes("scale_in") || r.includes("scale in"));
    return { added, trim1, trim2 };
  }
  function ladderHtml(p, pnl) {
    const L = p.ladder && typeof p.ladder === "object" && !Array.isArray(p.ladder) ? p.ladder : {};
    const entry = num(L.entry_price_usd) || num(p.entry_price_usd) || 0;
    if (!(entry > 0)) return "";
    const px = pnl.px > 0 ? pnl.px : entry;
    const stop = num(L.stop_price_usd) || activeStop(p) || entry * 0.8;
    const add = num(L.add_price_usd) || num(L.scale_in_price_usd) || entry * 1.15;
    const trim1 = num(L.trim1_price_usd) || num(p.trim1_price_usd) || entry * 1.35;
    const trim2 = num(L.trim2_price_usd) || num(p.trim2_price_usd) || entry * 1.8;
    const flags = ladderFlags(p);
    if (Array.isArray(p.ladder)) {
      for (const m of p.ladder) {
        if (!m || typeof m !== "object") continue;
        const k = String(m.key || m.label || "").toLowerCase();
        if (m.done === true && k.includes("add")) flags.added = true;
        if (m.done === true && k.includes("trim1") || m.done === true && k.includes("trim 1")) flags.trim1 = true;
        if (m.done === true && k.includes("trim2") || m.done === true && k.includes("trim 2")) flags.trim2 = true;
      }
    }
    const peak = num(p.peak_price_usd) || 0;
    const trailOn = flags.trim2;
    const trailStop = trailOn ? (num(L.runner_trail_price_usd) || (peak > 0 ? peak * 0.85 : null)) : null;
    // Axis in % from entry: from the stop (or lower if price fell through it) to just past Trim 2 / live price.
    const pctOf = (price) => ((price - entry) / entry) * 100;
    const lo = Math.min(pctOf(stop), pctOf(px), -20) - 3;
    const hi = Math.max(pctOf(trim2) + 12, pctOf(px) + 5, pctOf(peak) + 5);
    const x = (pct) => Math.max(0, Math.min(100, ((pct - lo) / (hi - lo)) * 100));
    const marks = [
      { label: "-20% Stop", short: "Stop", pct: pctOf(stop), cls: "lm-stop" },
      { label: "Entry", short: "Entry", pct: 0, cls: "lm-entry" },
      { label: flags.added ? "+15% Add ✓" : "+15% Add", short: flags.added ? "Add ✓" : "Add", pct: pctOf(add), cls: flags.added ? "lm-done" : "" },
      { label: flags.trim1 ? "+35% Trim 1 ✓" : "+35% Trim 1", short: flags.trim1 ? "T1 ✓" : "Trim 1", pct: pctOf(trim1), cls: flags.trim1 ? "lm-done" : "" },
      { label: flags.trim2 ? "+80% Trim 2 ✓" : "+80% Trim 2", short: flags.trim2 ? "T2 ✓" : "Trim 2", pct: pctOf(trim2), cls: flags.trim2 ? "lm-done" : "" },
      { label: "Runner 15% Trail", short: "Runner", pct: pctOf(trim2) + 12 > hi - 4 ? hi - 4 : pctOf(trim2) + 12, cls: trailOn ? "lm-done" : "" },
    ];
    const nowPct = pctOf(px);
    const fillLeft = x(Math.min(0, nowPct));
    const fillRight = x(Math.max(0, nowPct));
    const nowCls = nowPct >= 0 ? "ln-up" : "ln-down";
    const stopDist = px > 0 ? ((px - stop) / px) * 100 : null;
    return '<div class="ladder" aria-label="Staged exit ladder">' +
      '<div class="ladder-track">' +
        '<span class="ladder-fill ' + nowCls + '" style="left:' + fillLeft.toFixed(2) + "%;width:" + Math.max(0, fillRight - fillLeft).toFixed(2) + '%"></span>' +
        (trailStop ? '<span class="ladder-trail" style="left:' + x(pctOf(trailStop)).toFixed(2) + '%" title="Runner trail stop ' + esc(fmtPrice(trailStop)) + '"></span>' : "") +
        marks.map((m, i) => '<span class="ladder-mark ' + m.cls + (i === 0 ? " lm-first" : i === marks.length - 1 ? " lm-last" : "") + '" style="left:' + x(m.pct).toFixed(2) + '%" title="' + esc(m.label) + '"></span>').join("") +
        '<span class="ladder-now ' + nowCls + '" style="left:' + x(nowPct).toFixed(2) + '%" title="Live price ' + esc(fmtPrice(px)) + " (" + esc(fmtPct(nowPct)) + ')"><span class="ladder-now-tag num">' + esc(fmtPct(nowPct)) + "</span></span>" +
      "</div>" +
      '<div class="ladder-labels">' + marks.map((m, i) =>
        '<span class="ladder-label ' + (i % 2 ? "ll-low " : "") + m.cls + (i === 0 ? " lm-first" : i === marks.length - 1 ? " lm-last" : "") + '" style="left:' + x(m.pct).toFixed(2) + '%"><span class="ll-full">' + esc(m.label) + '</span><span class="ll-short">' + esc(m.short) + "</span></span>").join("") +
      "</div>" +
      '<div class="ladder-foot num"><span>Live ' + fmtPrice(px) + " · " + fmtPct(nowPct) + " from entry</span>" +
        (stopDist != null ? "<span>Stop " + fmtPrice(stop) + " · " + Math.abs(stopDist).toFixed(1) + (stopDist >= 0 ? "% below" : "% above live (past stop)") + "</span>" : "") +
        (trailStop ? "<span>Runner trail stop " + fmtPrice(trailStop) + "</span>" : "") + "</div>" +
      "</div>";
  }

  // ---------- open positions ----------
  function activeStop(p) {
    const plan = p.exit_plan && typeof p.exit_plan === "object" ? p.exit_plan : {};
    for (const v of [p.stop_price_usd, p.active_stop_usd, p.trailing_stop_usd, plan.stop_price_usd, p.invalidation_price_usd, p.invalidation_usd, plan.invalidation_price_usd]) {
      const n = num(v);
      if (n != null && n > 0) return n;
    }
    return null;
  }

  function positionExecs(p) {
    const rows = state.botState && Array.isArray(state.botState.recent_executions) ? state.botState.recent_executions : [];
    return rows.filter((e) => e && (e.position_id === p.id || (e.position_id == null && e.mint === p.mint)));
  }

  function nextMilestone(p, pnlPct) {
    const ex = positionExecs(p).map((e) => String(e.reason_raw || e.reason || "").toLowerCase());
    const trimmed1 = p.trim1_done === true || ex.some((r) => r.includes("trim1") || r.includes("scalp_trim") || r === "trim 1");
    const trimmed2 = p.trim2_done === true || ex.some((r) => r.includes("trim2") || r.includes("trim_25") || r === "trim 2");
    const added = p.add_done === true || p.scaled_in === true || ex.filter((r) => r.includes("add")).length > 0;
    const entry = num(p.entry_price_usd) || 0;
    const at = (pct) => (entry > 0 ? " @ " + fmtPrice(entry * (1 + pct / 100)) : "");
    if (trimmed2) return "15% Runner Trail";
    if (trimmed1) return pnlPct >= 80 ? "15% Runner Trail" : "+80% Trim 2" + at(80);
    if (!added && pnlPct < 15) return "+15% Add" + at(15);
    if (pnlPct < 35) return "+35% Trim 1" + at(35);
    if (pnlPct < 80) return "+80% Trim 2" + at(80);
    return "15% Runner Trail";
  }

  function thesisText(p) {
    const t = clean(p.thesis_summary || "").trim();
    if (t) return t;
    const bits = [p.ta_structure, p.vwap_status, p.social_summary].map((x) => clean(x || "").trim()).filter(Boolean);
    if (bits.length) return bits.join(" · ");
    const strat = String(p.strategy || p.sleeve || "").replace(/_/g, " ");
    const manual = strat.toLowerCase() === "manual" || String(p.exit_mode || "").toLowerCase() === "manual";
    return (manual ? "Manual entry" : "Playbook entry" + (strat ? " (" + strat + ")" : "")) + " · no thesis recorded by the bot";
  }

  function renderPositions() {
    const list = $("pos-list");
    if (!list) return;
    const opens = openPositions();
    setText("open-count", String(opens.length));
    const panel = $("positions");
    if (!opens.length) {
      const cash = state.botState ? num(state.botState.cash_usd) : null;
      if (panel) panel.classList.add("is-empty");
      list.innerHTML = '<div class="empty empty-line">No open positions' + (cash != null ? " — " + fmtUsd(cash) + " paper cash ready" : "") + "</div>";
      return;
    }
    if (panel) panel.classList.remove("is-empty");
    list.innerHTML = opens.map((p) => {
      const pnl = positionPnl(p);
      const entry = num(p.entry_price_usd) || 0;
      const cls = pnl.usd > 0 ? "pos" : pnl.usd < 0 ? "neg" : "";
      const stop = activeStop(p);
      const dist = stop != null && pnl.px > 0 ? ((pnl.px - stop) / pnl.px) * 100 : null;
      const d = state.dexPairs.get(p.mint);
      const note = clean(p.management_note || "").trim();
      const held = p.entry_time ? holdText(p.entry_time, new Date().toISOString()) : "";
      return '<div class="pos-card clickable ' + (p.mint === state.selectedMint ? "selected" : "") + '" data-mint="' + esc(p.mint) + '">' +
        '<div class="pos-top">' +
          '<span class="pos-sym">' + esc(p.symbol || shortMint(p.mint)) + "</span>" + venueHtml(p.mint, d && d.dexId) +
          '<span class="pos-id num">#' + esc(p.id) + (held ? " · held " + esc(held) : "") + "</span>" +
          linksHtml(p.mint) +
        "</div>" +
        '<div class="pos-grid num">' +
          '<div class="kv-i"><span class="k">Entry</span><span class="v">' + fmtPrice(entry) + "</span></div>" +
          '<div class="kv-i"><span class="k">Live Price</span><span class="v">' + fmtPrice(pnl.px) + "</span></div>" +
          '<div class="kv-i"><span class="k">Unrealized P&amp;L</span><span class="v ' + cls + '">' + fmtUsd(pnl.usd, true) + "<small>" + fmtPct(pnl.pct) + "</small></span></div>" +
          '<div class="kv-i"><span class="k">Size</span><span class="v">' + fmtUsd(p.cost_basis_usd) + "</span></div>" +
          '<div class="kv-i"><span class="k">Active Stop</span><span class="v">' + (stop != null ? fmtPrice(stop) : "--") +
            (dist != null ? ' <small class="' + (dist <= 5 ? "neg" : "muted") + '">' + dist.toFixed(1) + "% away</small>" : "") + "</span></div>" +
          '<div class="kv-i pos-next"><span class="k">Next Milestone</span><span class="v">' + esc(nextMilestone(p, pnl.pct)) + "</span></div>" +
        "</div>" +
        ladderHtml(p, pnl) +
        '<div class="pos-thesis"><strong>Entry thesis</strong>' + esc(thesisText(p)) + (note ? ' <span class="note">· ' + esc(note) + "</span>" : "") + "</div>" +
        "</div>";
    }).join("");
  }

  // ---------- clean radar ----------
  function isSkip(r) {
    const d = String(r.decision || "").toUpperCase();
    return d.includes("SKIP") || d.includes("REJECT") || d.includes("BLOCK");
  }
  function seenMs(r) {
    const t = r.last_seen_at ? new Date(r.last_seen_at).getTime() : NaN;
    return Number.isFinite(t) ? t : 0;
  }
  function scannerCandidates() {
    // Clean Radar: only clean, non-scam coins. Never fall back to skipped / scam rows.
    return watchlist().filter((r) => !isScamRow(r));
  }
  function isDeadOrStale(r) {
    const a = activity(r);
    if (!(a.vol > 0)) return true;
    const live = liveDex(r.mint);
    if (live) return !(live.vol5m > 0);
    return seenMs(r) > 0 && Date.now() - seenMs(r) > STALE_SCAN_MS;
  }

  function sortValue(r, key) {
    const a = activity(r);
    switch (key) {
      case "symbol": return String(r.symbol || "").toLowerCase();
      case "mcap": return a.mcap;
      case "liq": return a.liq;
      case "chg5m": return a.chg;
      case "chg1h": return a.chg1h;
      case "ratio": return a.ratio === Infinity ? 1e9 : a.ratio;
      case "vol":
      default: return a.vol;
    }
  }

  function statusHtml(r) {
    const dec = String(r.decision || "").toUpperCase();
    const open = openPositions().some((p) => p.mint === r.mint);
    let main, cls;
    if (open) { main = "In position"; cls = "st-open"; }
    else if (dec.includes("BUY") || dec.includes("ENTER")) { main = "Buy signal"; cls = "st-open"; }
    else if (dec.includes("REVIEW")) { main = "Review"; cls = "st-review"; }
    else if (isSkip(r)) { main = "Skipped"; cls = "st-skip"; }
    else { main = "Watching"; cls = ""; }
    const rules = Array.isArray(r.failed_rules) ? r.failed_rules.map(ruleLabel) : [];
    const structure = rules.length ? rules[0] + (rules.length > 1 ? " +" + (rules.length - 1) : "") : clean(r.ta_structure || "") || (dec ? "" : "—");
    return '<span class="status-main ' + cls + '">' + esc(main) + "</span>" +
      (structure ? '<span class="status-sub" title="' + esc(rules.join(" · ")) + '">' + esc(structure) + "</span>" : "");
  }

  function renderScanner() {
    const tbody = $("scanner-tbody");
    if (!tbody || !state.botState) return;
    const rows = scannerCandidates().filter((r) => !isDeadOrStale(r));
    const dir = state.sortDir === "asc" ? 1 : -1;
    rows.sort((x, y) => {
      const a = sortValue(x, state.sortKey);
      const b = sortValue(y, state.sortKey);
      if (typeof a === "string" || typeof b === "string") return dir * String(a || "").localeCompare(String(b || ""));
      if (a == null && b == null) return 0;
      if (a == null) return 1;
      if (b == null) return -1;
      return dir * (a - b);
    });
    setText("scanner-count", String(rows.length));
    document.querySelectorAll("[data-sort]").forEach((el) => {
      const on = el.dataset.sort === state.sortKey;
      el.classList.toggle("sorted", on);
      el.classList.toggle("asc", on && state.sortDir === "asc");
    });
    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="6" class="empty">No clean coins passing filters right now.</td></tr>';
      return;
    }
    tbody.innerHTML = rows.map((r) => {
      const a = activity(r);
      const vl = a.volLiq != null ? (a.volLiq >= 10 ? a.volLiq.toFixed(1) : a.volLiq.toFixed(2)) + "x" : "--";
      return '<tr class="clickable ' + (r.mint === state.selectedMint ? "selected" : "") + '" data-mint="' + esc(r.mint) + '">' +
        '<td class="r-coin"><span class="coin">' + esc(r.symbol || shortMint(r.mint)) + "</span>" + venueHtml(r.mint, a.dexId) + '<span class="coin-sub">' + esc(shortMint(r.mint)) + "</span>" + radarCoinMeta(r.mint) + "</td>" +
        '<td class="num r-mcap" data-label="MCap / Liq">' + fmtUsd(a.mcap) + '<span class="cell-sub">' + (a.liq ? fmtUsd(a.liq) : "Liq n/a") + "</span></td>" +
        '<td class="num r-tf" data-label="5m / 1h / 6h / 24h"><span class="tf">' + chgHtml(a.chg) + chgHtml(a.chg1h) + chgHtml(a.chg6h) + chgHtml(a.chg24h) + "</span></td>" +
        '<td class="num r-vol" data-label="5m Vol / Vol/Liq">' + fmtUsd(a.vol) + '<span class="cell-sub">' + vl + "</span></td>" +
        '<td class="r-flow" data-label="Live Flow / B/S">' + flowHtml(r) + "</td>" +
        '<td class="r-status" data-label="Status">' + statusHtml(r) + "</td>" +
        "</tr>";
    }).join("");
  }

  function renderSkips() {
    const tbody = $("skips-tbody");
    if (!tbody || !state.botState) return;
    const rows = skipsList().slice().sort((a, b) => seenMs(b) - seenMs(a));
    setText("skips-count", String(rows.length));
    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="7" class="empty">No skipped setups worth a look right now.</td></tr>';
      return;
    }
    tbody.innerHTML = rows.map((r) => {
      const a = activity(r);
      const reasons = Array.isArray(r.failed_rules) && r.failed_rules.length ? r.failed_rules.map(ruleLabel).join(" · ") : "Skipped";
      return '<tr class="clickable ' + (r.mint === state.selectedMint ? "selected" : "") + '" data-mint="' + esc(r.mint) + '">' +
        '<td><span class="coin">' + esc(r.symbol || shortMint(r.mint)) + "</span>" + venueHtml(r.mint, a.dexId) + "</td>" +
        '<td class="reason span-all" data-label="Skip reason">' + esc(reasons) + "</td>" +
        '<td class="num" data-label="MCap">' + fmtUsd(a.mcap) + "</td>" +
        '<td class="num" data-label="5m Vol">' + fmtUsd(a.vol) + "</td>" +
        '<td class="num" data-label="5m">' + chgHtml(a.chg) + "</td>" +
        '<td data-label="Live Flow">' + flowHtml(r) + "</td>" +
        '<td class="num" data-label="Seen">' + esc(pst(r.last_seen_at)) + "</td>" +
        "</tr>";
    }).join("");
  }

  // ---------- pending approvals ----------
  function renderApprovals() {
    const strip = $("approval-strip");
    if (!strip || !state.botState) return;
    const rows = pendingApprovals();
    strip.hidden = rows.length === 0;
    setText("approval-count", String(rows.length));
    $("approval-list").innerHTML = rows.map((r) => {
      const action = String(r.action || "").toUpperCase() || "TRADE";
      const size = num(r.size_usd);
      const frac = num(r.sell_fraction);
      const sizeTxt = size != null ? fmtUsd(size) : (frac != null ? Math.round(frac * 100) + "% of position" : "--");
      return '<div class="approval-item clickable" data-mint="' + esc(r.mint || "") + '">' +
        '<span class="side-badge ' + (action.includes("SELL") || action.includes("TRIM") ? "side-sell" : "side-buy") + '">' + esc(action) + "</span>" +
        '<span class="coin">' + esc(r.symbol || shortMint(r.mint)) + "</span>" +
        '<span class="num">Price ' + fmtPrice(r.price_usd) + "</span>" +
        '<span class="num">Size ' + sizeTxt + "</span>" +
        '<span class="approval-reason">' + esc(clean(r.reason || "")) + "</span>" +
        (r.created_at ? '<span class="muted num">' + esc(pst(r.created_at)) + "</span>" : "") +
        "</div>";
    }).join("");
  }

  // ---------- closed trades + TX history ----------
  function renderClosed() {
    const tbody = $("closed-tbody");
    if (!tbody || !state.botState) return;
    const closed = closedTrades().slice().sort((a, b) => new Date(b.exit_time || 0) - new Date(a.exit_time || 0));
    setText("closed-count", String(closed.length));
    if (!closed.length) {
      tbody.innerHTML = '<tr><td colspan="7" class="empty">No closed trades yet.</td></tr>';
      return;
    }
    tbody.innerHTML = closed.map((c) => {
      const pnl = num(c.realized_pnl_usd) || 0;
      const cls = pnl > 0 ? "pos" : pnl < 0 ? "neg" : "";
      const pct = num(c.realized_pnl_pct);
      return '<tr class="clickable ' + (c.mint === state.selectedMint ? "selected" : "") + '" data-mint="' + esc(c.mint) + '">' +
        '<td><span class="coin">' + esc(c.symbol || shortMint(c.mint)) + '</span><span class="coin-sub">#' + esc(c.id) + "</span></td>" +
        '<td class="num" data-label="Entry → Exit">' + fmtPrice(c.entry_price_usd) + ' <span class="muted">→</span> ' + fmtPrice(c.exit_price_usd) + "</td>" +
        '<td class="num" data-label="Size">' + fmtUsd(c.total_cost_usd) + "</td>" +
        '<td class="num" data-label="P&L"><div class="pnl ' + cls + '"><span>' + fmtUsd(pnl, true) + "</span><small>" + (pct != null ? fmtPct(pct) : "") + "</small></div></td>" +
        '<td class="num" data-label="Hold">' + esc(holdText(c.entry_time, c.exit_time)) + "</td>" +
        '<td class="span-all" data-label="Exit reason" title="' + esc(clean(c.management_note || "")) + '">' + esc(exitLabel(c.exit_reason)) + "</td>" +
        '<td class="num" data-label="Exit">' + esc(pst(c.exit_time, true)) + "</td>" +
        "</tr>";
    }).join("");
  }

  function executions() {
    const bs = state.botState || {};
    if (Array.isArray(bs.recent_executions)) {
      return bs.recent_executions.slice().sort((a, b) => (new Date(b.timestamp || 0) - new Date(a.timestamp || 0)) || ((num(b.id) || 0) - (num(a.id) || 0)));
    }
    return [];
  }
  function execTime(e) {
    if (e.timestamp) return pst(e.timestamp, true);
    return e.timestamp_pt ? String(e.timestamp_pt) : "--";
  }
  function renderExecutions() {
    const tbody = $("tx-tbody");
    if (!tbody || !state.botState) return;
    const rows = executions();
    setText("tx-count", String(rows.length));
    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="8" class="empty">No executions recorded yet.</td></tr>';
      return;
    }
    tbody.innerHTML = rows.map((e) => {
      const side = String(e.side || "").toUpperCase();
      const isSell = side === "SELL";
      const pnl = num(e.realized_pnl_usd);
      const cls = pnl > 0 ? "pos" : pnl < 0 ? "neg" : "";
      return '<tr class="clickable ' + (e.mint === state.selectedMint ? "selected" : "") + '" data-mint="' + esc(e.mint) + '">' +
        '<td class="num" data-label="Time">' + esc(execTime(e)) + "</td>" +
        '<td data-label="Side"><span class="side-badge ' + (isSell ? "side-sell" : "side-buy") + '">' + esc(side || "--") + "</span></td>" +
        '<td><span class="coin">' + esc(e.symbol || shortMint(e.mint)) + "</span>" + (e.position_id != null ? '<span class="coin-sub">#' + esc(e.position_id) + "</span>" : "") + "</td>" +
        '<td class="num" data-label="Price">' + fmtPrice(e.price_usd) + "</td>" +
        '<td class="num" data-label="Amount">' + (e.amount_usd != null ? fmtUsd(e.amount_usd) : "--") + "</td>" +
        '<td class="num" data-label="Fee">' + (e.fee_usd != null ? fmtUsd(e.fee_usd) : "--") + "</td>" +
        '<td class="span-all" data-label="Reason">' + esc(clean(e.reason || "--")) + "</td>" +
        '<td class="num ' + (isSell ? cls : "") + '" data-label="Realized">' + (isSell && pnl != null ? fmtUsd(pnl, true) : '<span class="muted">--</span>') + "</td>" +
        "</tr>";
    }).join("");
  }

  function setHist(name) {
    state.hist = ["closed", "tx", "skips", "smart"].includes(name) ? name : "closed";
    document.querySelectorAll(".tab[data-hist]").forEach((b) => {
      const on = b.dataset.hist === state.hist;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });
    ["closed", "tx", "skips", "smart"].forEach((t) => { const el = $("hist-" + t); if (el) el.hidden = t !== state.hist; });
  }

  // ---------- inspector ----------
  function symbolFor(mint) {
    const bs = state.botState || {};
    const pos = (bs.open_positions || []).concat(closedTrades()).find((p) => p && p.mint === mint);
    if (pos && pos.symbol) return pos.symbol;
    const s = watchlist().find((r) => r.mint === mint) || skipsList().find((r) => r.mint === mint) ||
      (Array.isArray(bs.review_queue) ? bs.review_queue.find((r) => r && r.mint === mint) : null) ||
      pendingApprovals().find((r) => r.mint === mint);
    if (s && s.symbol) return s.symbol;
    const d = state.dexPairs.get(mint);
    if (d && d.symbol) return d.symbol;
    return shortMint(mint);
  }

  function scanRowFor(mint) {
    const bs = state.botState || {};
    return watchlist().find((r) => r.mint === mint) || skipsList().find((r) => r.mint === mint) ||
      (Array.isArray(bs.review_queue) ? bs.review_queue.find((r) => r && r.mint === mint) : null) || { mint };
  }

  function renderInspector() {
    const mint = state.selectedMint;
    setText("insp-symbol", mint ? symbolFor(mint) : "");
    const iframe = $("insp-dex-iframe");
    const empty = $("insp-dex-empty");
    const d = mint ? state.dexPairs.get(mint) : null;
    const venue = $("insp-venue");
    if (venue) {
      venue.outerHTML = mint ? venueHtml(mint, d && d.dexId).replace('class="venue', 'id="insp-venue" class="venue') || '<span class="venue" id="insp-venue"></span>' : '<span class="venue" id="insp-venue"></span>';
    }
    $("insp-links").innerHTML = mint ? linksHtml(mint) : "";
    if (mint && state.inspDexMint !== mint) {
      state.inspDexMint = mint;
      iframe.src = "https://dexscreener.com/solana/" + encodeURIComponent(mint) + "?embed=1&theme=dark&trades=0&info=0&chartTheme=dark&chartLeftToolbar=0&interval=1";
      iframe.hidden = false;
      empty.hidden = true;
    } else if (!mint) {
      iframe.hidden = true;
      empty.hidden = false;
    }
    renderMetrics();
    renderInspectorSafety();
  }

  function mItem(k, v) {
    return '<span class="m-item"><span class="k">' + k + '</span><span class="v">' + v + "</span></span>";
  }
  function tfPill(label, v) {
    const cls = v == null ? "" : v < 0 ? "neg" : v > 0 ? "pos" : "";
    return '<span class="pill-chg ' + cls + '"><small>' + label + "</small>" + (v == null ? "--" : fmtPctShort(v)) + "</span>";
  }

  function renderMetrics() {
    const box = $("insp-metrics");
    const notes = $("insp-notes");
    if (!box) return;
    const mint = state.selectedMint;
    if (!mint) {
      box.innerHTML = '<span class="muted">Select a coin from your positions or the radar.</span>';
      if (notes) notes.innerHTML = "";
      return;
    }
    const scan = scanRowFor(mint);
    const row = Object.assign({ mint }, scan);
    const d = state.dexPairs.get(mint);
    const a = activity(row);
    const price = (d && d.priceUsd) || num(scan.price_usd) || null;
    const top10 = num(scan.top10_pct);
    const largest = num(scan.largest_non_pool_holder_pct);
    const holders = top10 != null ? "Top 10 " + top10.toFixed(1) + "%" + (largest != null ? " · largest " + largest.toFixed(1) + "%" : "")
      : largest != null ? "Largest " + largest.toFixed(1) + "%" : "Not checked";
    const vl = a.volLiq != null ? a.volLiq.toFixed(2) + "x" : "--";
    const age = d && d.pairCreatedAt ? Math.max(0, (Date.now() - d.pairCreatedAt) / 60000) : null;
    const ageTxt = age == null ? "--" : age < 60 ? Math.round(age) + "m" : age < 1440 ? (age / 60).toFixed(1) + "h" : (age / 1440).toFixed(1) + "d";
    const badge = trendBadge(a);
    box.innerHTML =
      mItem("Price", fmtPrice(price)) +
      mItem("MCap", fmtUsd(a.mcap)) +
      mItem("Liquidity", a.liq ? fmtUsd(a.liq) : "--") +
      '<span class="m-pills">' + tfPill("5m", a.chg) + tfPill("1h", a.chg1h) + tfPill("6h", a.chg6h) + tfPill("24h", a.chg24h) + "</span>" +
      mItem("5m Vol", fmtUsd(a.vol)) +
      mItem("Vol/Liq", vl) +
      mItem("5m B/S", esc(ratioText(a) || "--")) +
      '<span class="flow-tag ' + badge.cls + '" data-trend="' + badge.key + '">' + esc(badge.label) + "</span>" +
      mItem("Holders", esc(holders)) +
      mItem("Age", ageTxt);

    if (!notes) return;
    const lines = [];
    const bs = state.botState || {};
    const posRow = openPositions().find((p) => p.mint === mint);
    const closedRow = closedTrades().filter((p) => p.mint === mint).sort((x, y) => new Date(y.exit_time || 0) - new Date(x.exit_time || 0))[0];
    const pend = pendingApprovals().find((r) => r.mint === mint);
    if (pend) lines.push("<div><strong>Waiting for your approval:</strong> " + esc(String(pend.action || "").toUpperCase()) + (pend.reason ? " — " + esc(clean(pend.reason)) : "") + "</div>");
    if (posRow) lines.push("<div><strong>Entry thesis:</strong> " + esc(thesisText(posRow)) + (posRow.management_note ? " · " + esc(clean(posRow.management_note)) : "") + "</div>");
    else if (closedRow) lines.push("<div><strong>Last trade #" + esc(closedRow.id) + ":</strong> " + fmtUsd(closedRow.realized_pnl_usd, true) + " (" + fmtPct(closedRow.realized_pnl_pct) + ") · " + esc(exitLabel(closedRow.exit_reason)) + (closedRow.thesis_summary ? " · " + esc(clean(closedRow.thesis_summary)) : "") + "</div>");
    if (!posRow && scan.thesis_summary) lines.push("<div><strong>Scan read:</strong> " + esc(clean(scan.thesis_summary)) + "</div>");
    else if (!posRow && scan.decision) {
      const rules = Array.isArray(scan.failed_rules) && scan.failed_rules.length ? " — " + scan.failed_rules.map(ruleLabel).join(" · ") : "";
      lines.push("<div><strong>Bot decision:</strong> " + esc(String(scan.decision).replace(/_/g, " ") + rules) + "</div>");
    }
    if (scan.why_borderline && !posRow) lines.push("<div><strong>Why borderline:</strong> " + esc(clean(scan.why_borderline)) + "</div>");
    notes.innerHTML = lines.join("");
    void bs;
  }

  function selectMint(mint) {
    if (!mint) return;
    state.selectedMint = mint;
    renderInspector();
    renderPositions();
    renderScanner();
    renderSkips();
    renderClosed();
    renderExecutions();
    renderSmartMoney();
    renderApprovals();
    if (!state.dexPairs.has(mint)) fetchDexPairs([mint]).then(() => renderInspector());
  }

  function renderAll() {
    renderTopBar();
    renderPositions();
    renderInspector();
    renderScanner();
    renderSkips();
    renderClosed();
    renderExecutions();
    renderSmartMoney();
    renderApprovals();
  }

  function bind() {
    document.querySelectorAll(".tab[data-hist]").forEach((b) => b.addEventListener("click", () => setHist(b.dataset.hist)));
    document.querySelectorAll("[data-sort]").forEach((el) => el.addEventListener("click", (e) => {
      e.stopPropagation();
      const key = el.dataset.sort;
      if (state.sortKey === key) state.sortDir = state.sortDir === "desc" ? "asc" : "desc";
      else { state.sortKey = key; state.sortDir = key === "symbol" ? "asc" : "desc"; }
      renderScanner();
    }));
    document.addEventListener("click", (e) => {
      const el = e.target.closest("[data-mint]");
      if (!el || e.target.closest("a")) return;
      selectMint(el.dataset.mint);
      if (window.innerWidth < 900) {
        const insp = $("coin-inspector");
        if (insp) insp.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    });
    $("mint-form").addEventListener("submit", (e) => {
      e.preventDefault();
      const input = $("mint-input");
      const raw = String(input.value || "").trim();
      const m = raw.match(/[1-9A-HJ-NP-Za-km-z]{32,44}/);
      const v = m ? m[0] : "";
      if (!BASE58_RE.test(v)) { showToast("Paste a Solana mint or DexScreener link."); return; }
      if (!state.manualMints.includes(v)) state.manualMints.unshift(v);
      state.manualMints = state.manualMints.slice(0, 4);
      input.value = "";
      selectMint(v);
    });
  }

  async function boot() {
    bind();
    await fetchBotState();
    setInterval(fetchBotState, 12000);
    setInterval(refreshMarketData, 20000);
    setInterval(renderTopBar, 15000);
  }

  boot();
})();
