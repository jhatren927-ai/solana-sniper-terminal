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
        '<td class="r-coin"><span class="coin">' + esc(r.symbol || shortMint(r.mint)) + "</span>" + venueHtml(r.mint, a.dexId) + '<span class="coin-sub">' + esc(shortMint(r.mint)) + "</span></td>" +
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
    state.hist = ["closed", "tx", "skips"].includes(name) ? name : "closed";
    document.querySelectorAll(".tab[data-hist]").forEach((b) => {
      const on = b.dataset.hist === state.hist;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });
    ["closed", "tx", "skips"].forEach((t) => { const el = $("hist-" + t); if (el) el.hidden = t !== state.hist; });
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
