// Solana Sniper — Live Trading Desk (decluttered)
// Gist state sync (12s) + Jupiter v3 live prices for open positions (5s)
// + DexScreener live pair data (5m change, volume, txn counts) for honest flow display.

(function () {
  "use strict";

  const GIST_ID = "d61fd0fcc481611c3e13f11452a97f39";
  const GIST_OWNER = "jhatren927-ai";
  const GIST_FILE = "live-state.json";
  const GIST_API_URL = "https://api.github.com/gists/" + GIST_ID;
  const GIST_RAW_URL = "https://gist.githubusercontent.com/" + GIST_OWNER + "/" + GIST_ID + "/raw/" + GIST_FILE;
  const DEX_BATCH_URL = "https://api.dexscreener.com/tokens/v1/solana/";
  const JUP_PRICE_URL = "https://lite-api.jup.ag/price/v3?ids=";
  const RUGCHECK_URL = "https://api.rugcheck.xyz/v1/tokens/";
  const BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
  const STALE_SCAN_MS = 20 * 60 * 1000;

  const PT_TIME = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles", hour: "numeric", minute: "2-digit", second: "2-digit", hour12: true,
  });
  const PT_SHORT = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles", hour: "numeric", minute: "2-digit", hour12: true,
  });

  const EXIT_REASON_MAP = {
    hard_stop: "Stop loss",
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
  };

  const state = {
    botState: null,
    gistEtag: null,
    syncError: false,
    selectedMint: null,
    inspDexMint: null,
    tab: "scanner",
    ledger: "closed",
    skipFilter: "FILTERED",
    jupPrices: new Map(),   // mint -> { priceUsd, ts }
    dexPairs: new Map(),    // mint -> live DexScreener pair snapshot
    holders: new Map(),     // mint -> holder summary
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
      else if ((parsed.scanner_watchlist || []).length) state.selectedMint = parsed.scanner_watchlist[0].mint;
    }
    renderAll();
    refreshMarketData();
    if (state.selectedMint) loadHolders(state.selectedMint);
  }

  function watchlist() {
    const rows = state.botState && state.botState.scanner_watchlist;
    return Array.isArray(rows) ? rows.filter((r) => r && r.mint) : [];
  }
  function skipsList() {
    const bs = state.botState || {};
    if (Array.isArray(bs.recent_skips)) return bs.recent_skips.filter((r) => r && r.mint);
    // Older payloads: fall back to skipped rows inside the watchlist.
    return watchlist().filter(isSkip);
  }
  function pendingApprovals() {
    const rows = state.botState && state.botState.pending_approvals;
    return Array.isArray(rows) ? rows.filter((r) => r && (r.mint || r.symbol)) : [];
  }
  // Client-side safety net mirroring the backend Clean Radar scam exclusion.
  const SCAM_RULES = ["duplicate_symbol_clone", "ticker_clone", "dead_no_social_coin", "bump_bot_fake_flow", "wash_dominated", "rug_flag", "honeypot", "serial_rugger_deployer"];
  function isScamRow(r) {
    if (!r) return false;
    if (r.bump_bot_flag === true) return true;
    const syb = num(r.sybil_equal_balance_pct);
    if (syb != null && syb >= 50) return true;
    const rules = Array.isArray(r.failed_rules) ? r.failed_rules.map((x) => String(x).toLowerCase()) : [];
    if (rules.some((x) => SCAM_RULES.some((k) => x.includes(k)))) return true;
    const mc = num(r.mcap_usd);
    if (mc != null && mc > 5000000) return true;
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

  // ---------- live market data ----------
  async function fetchJupiterPrices() {
    const mints = new Set(openPositions().map((p) => p.mint).filter(Boolean));
    if (state.selectedMint) mints.add(state.selectedMint);
    if (!mints.size) return;
    try {
      const res = await fetch(JUP_PRICE_URL + Array.from(mints).slice(0, 50).join(","), { cache: "no-store" });
      if (!res.ok) return;
      const data = await res.json();
      const now = Date.now();
      for (const [mint, v] of Object.entries(data || {})) {
        const px = v && num(v.usdPrice);
        if (px && px > 0) state.jupPrices.set(mint, { priceUsd: px, ts: now });
      }
      renderTopBar();
      renderPositions();
      renderSide();
    } catch (_e) {}
  }

  async function fetchDexPairs(mints) {
    const list = Array.from(new Set(mints.filter(Boolean))).slice(0, 30);
    if (!list.length) return;
    try {
      const res = await fetch(DEX_BATCH_URL + list.join(","), { cache: "no-store" });
      if (!res.ok) return;
      const pairs = await res.json();
      if (!Array.isArray(pairs)) return;
      const best = new Map();
      for (const p of pairs) {
        const m = p && p.baseToken && p.baseToken.address;
        if (!m) continue;
        const liq = num(p.liquidity && p.liquidity.usd) || 0;
        if (!best.has(m) || liq > best.get(m).liq) best.set(m, { p, liq });
      }
      const now = Date.now();
      for (const [m, { p, liq }] of best.entries()) {
        state.dexPairs.set(m, {
          symbol: (p.baseToken && p.baseToken.symbol) || "",
          priceUsd: num(p.priceUsd),
          mcapUsd: num(p.marketCap) || num(p.fdv),
          liquidityUsd: liq,
          vol5m: num(p.volume && p.volume.m5),
          vol1h: num(p.volume && p.volume.h1),
          buys5m: p.txns && p.txns.m5 ? num(p.txns.m5.buys) : null,
          sells5m: p.txns && p.txns.m5 ? num(p.txns.m5.sells) : null,
          chg5m: p.priceChange && p.priceChange.m5 != null ? num(p.priceChange.m5) : null,
          chg1h: p.priceChange && p.priceChange.h1 != null ? num(p.priceChange.h1) : null,
          pairCreatedAt: num(p.pairCreatedAt),
          ts: now,
        });
      }
    } catch (_e) {}
  }

  async function refreshMarketData() {
    const mints = [];
    for (const p of openPositions()) mints.push(p.mint);
    for (const r of watchlist()) mints.push(r.mint);
    for (const r of skipsList()) mints.push(r.mint);
    if (state.selectedMint) mints.push(state.selectedMint);
    for (const m of state.manualMints) mints.push(m);
    await fetchDexPairs(mints);
    renderPositions();
    renderScanner();
    renderSkips();
    renderSide();
    renderPicker();
  }

  async function loadHolders(mint) {
    if (!mint || state.holders.has(mint)) return;
    state.holders.set(mint, { loading: true });
    try {
      const res = await fetch(RUGCHECK_URL + mint + "/report", { cache: "no-store" });
      if (!res.ok) { state.holders.set(mint, { error: true }); }
      else state.holders.set(mint, summarizeHolders(await res.json()));
    } catch (_e) {
      state.holders.set(mint, { error: true });
    }
    if (state.selectedMint === mint) renderSide();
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
    return {
      top10Pct: top10.length ? top10.reduce((s, h) => s + (num(h.pct) || 0), 0) : null,
      largestPct: top10.length ? num(top10[0].pct) : null,
      holders: d.totalHolders != null ? num(d.totalHolders) : null,
    };
  }

  // ---------- honest 5m flow ----------
  // Returns a normalized view of a coin's 5m activity.
  // Live DexScreener pair data (fresh) wins for 5m change, volume and txn counts,
  // because the bot's scan snapshot can be minutes old.
  function activity(row) {
    const mint = row && row.mint;
    const d = mint ? state.dexPairs.get(mint) : null;
    const live = d && Date.now() - d.ts < 3 * 60 * 1000 ? d : null;
    const chg = live && live.chg5m != null ? live.chg5m : num(row && row.price_change_5m);
    const vol = live && live.vol5m != null ? live.vol5m : num(row && (row.volume_5m_usd != null ? row.volume_5m_usd : row.vol5m));
    const buys = live && live.buys5m != null ? live.buys5m : num(row && row.buys_5m);
    const sells = live && live.sells5m != null ? live.sells5m : num(row && row.sells_5m);
    const source = String((row && (row.vol_flow_source || row.flow_source)) || "");
    const alt = String((row && row.flow_source) || "");
    const helius = source === "helius_swaps" || alt === "helius_swaps";
    return {
      chg, vol, buys, sells, helius, live: !!live,
      buyUsd: helius ? num(row.buy_vol_5m_usd) : null,
      sellUsd: helius ? num(row.sell_vol_5m_usd) : null,
      botLabel: String((row && row.vol_flow_label) || "").toUpperCase(),
      mcap: live && live.mcapUsd ? live.mcapUsd : num(row && row.mcap_usd),
      liq: live && live.liquidityUsd ? live.liquidityUsd : num(row && row.liquidity_usd),
    };
  }

  function chgHtml(chg) {
    if (chg == null) return '<span class="muted">--</span>';
    const cls = chg < 0 ? "neg" : chg > 0 ? "pos" : "";
    return '<span class="chg ' + cls + '">' + fmtPct(chg) + "</span>";
  }

  function flowHtml(row) {
    const a = activity(row);
    const dumping = a.chg != null && a.chg <= -10;
    const falling = a.chg != null && a.chg <= -5;

    if (a.helius && a.buyUsd != null && a.sellUsd != null && a.buyUsd + a.sellUsd > 0) {
      const total = a.buyUsd + a.sellUsd;
      const pct = (a.buyUsd / total) * 100;
      let label, cls;
      if (dumping) { label = "DUMPING (" + fmtPct(a.chg) + ")"; cls = "tag-dump"; }
      else if (a.buyUsd > a.sellUsd * 1.35 && !falling) { label = "BUY-DRIVEN"; cls = "tag-buy"; }
      else if (a.sellUsd > a.buyUsd * 1.35 || falling) { label = "SELL-DRIVEN"; cls = "tag-sell"; }
      else { label = "MIXED"; cls = "tag-mixed"; }
      if (falling && label === "BUY-DRIVEN") { label = "MIXED"; cls = "tag-mixed"; }
      return '<div class="flow">' +
        '<div class="flow-line"><span class="flow-tag ' + cls + '">' + esc(label) + '</span><span class="flow-src">Helius $</span></div>' +
        (dumping ? "" : '<div class="bar" title="Real on-chain buy vs sell dollars"><span style="width:' + pct.toFixed(1) + '%"></span></div>') +
        '<div class="flow-sub num">Buy ' + fmtUsd(a.buyUsd) + " · Sell " + fmtUsd(a.sellUsd) + "</div>" +
        "</div>";
    }

    // Estimate only (DexScreener txn counts). Never show fabricated buy/sell dollars.
    let label, cls;
    if (dumping) { label = "DUMPING (" + fmtPct(a.chg) + ")"; cls = "tag-dump"; }
    else if (falling) { label = "PRICE FALLING"; cls = "tag-sell"; }
    else if (a.chg != null && a.chg >= 5) { label = "PRICE RISING"; cls = "tag-buy"; }
    else { label = "FLAT / MIXED"; cls = "tag-neutral"; }
    const txns = a.buys != null || a.sells != null ? " · txns " + fmtInt(a.buys || 0) + "B / " + fmtInt(a.sells || 0) + "S" : "";
    return '<div class="flow">' +
       '<div class="flow-line"><span class="flow-tag ' + cls + '">' + esc(label) + '</span><span class="flow-src" title="DexScreener trade counts only, not dollar flow">est.</span></div>' +
      '<div class="flow-sub num">5m vol ' + fmtUsd(a.vol) + txns + "</div>" +
      "</div>";
  }

  // ---------- top bar ----------
  function livePositionPrice(p) {
    const j = state.jupPrices.get(p.mint);
    if (j && Date.now() - j.ts < 60000) return j.priceUsd;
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
      px,
      usd: value - cost,
      pct: entry > 0 && px > 0 ? ((px - entry) / entry) * 100 : 0,
    };
  }

  function renderTopBar() {
    const bs = state.botState;
    const dot = $("sync-dot");
    const sync = $("sync-text");
    if (!bs) {
      if (state.syncError && sync) sync.textContent = "Sync retrying…";
      if (state.syncError && dot) dot.className = "dot error";
      return;
    }
    const opens = openPositions();
    const unreal = opens.reduce((s, p) => s + positionPnl(p).usd, 0);
    const cash = num(bs.cash_usd) || 0;
    const deployed = opens.reduce((s, p) => s + (num(p.cost_basis_usd) || 0), 0);
    const equity = cash + deployed + unreal;
    const realized = num(bs.realized_pnl_usd) || 0;

    $("kpi-equity").textContent = fmtUsd(equity);
    $("kpi-cash").textContent = fmtUsd(cash);
    const u = $("kpi-unrealized");
    u.textContent = fmtUsd(unreal, true);
    u.className = "num " + (unreal > 0 ? "pos" : unreal < 0 ? "neg" : "");
    const r = $("kpi-realized");
    r.textContent = fmtUsd(realized, true);
    r.className = "num " + (realized > 0 ? "pos" : realized < 0 ? "neg" : "");
    $("mode-badge").textContent = bs.mode === "LIVE" ? "Live" : "Paper";
    const ap = $("approval-pill");
    if (ap) ap.hidden = bs.require_user_approval !== true;
    const wr = $("kpi-winrate");
    if (wr) {
      const wins = num(bs.wins) || 0;
      const losses = num(bs.losses) || 0;
      const rate = num(bs.win_rate_pct);
      wr.textContent = (wins + losses) ? wins + "W–" + losses + "L (" + (rate != null ? rate : (wins / (wins + losses) * 100)).toFixed(1) + "%)" : "--";
    }

    const updatedMs = bs.updated_at ? new Date(bs.updated_at).getTime() : Date.now();
    const age = Math.max(0, Math.round((Date.now() - updatedMs) / 1000));
    const fresh = age <= 60 && !state.syncError;
    dot.className = "dot " + (state.syncError ? "error" : fresh ? "live" : "stale");
    sync.textContent = (state.syncError ? "Sync retrying · " : "") + "Synced " + pst(bs.updated_at || new Date(updatedMs).toISOString(), true);
  }

  // ---------- positions + exit plan ----------
  function exitPlan(p) {
    const plan = p.exit_plan && typeof p.exit_plan === "object" ? p.exit_plan : {};
    const pick = (...vals) => { for (const v of vals) { const n = num(v); if (n != null && n > 0) return n; } return null; };
    const manual = [p.sleeve, p.strategy, p.risk_basket, p.exit_mode, plan.mode].some((x) => String(x || "").toLowerCase() === "manual") || p.manual === true;
    let mode = String(p.exit_mode || plan.mode || "").toLowerCase();
    if (manual) mode = "manual";
    else if (!mode) {
      const s = String(p.strategy || p.sleeve || "").toLowerCase();
      mode = s.includes("runner") ? "runner" : s.includes("scalp") ? "scalp" : "";
    }
    let invalidation = pick(p.invalidation_price_usd, p.invalidation_usd, plan.invalidation_price_usd, plan.invalidation, plan.invalidation_usd);
    let trim1 = pick(p.trim1_price_usd, p.trim_1_price_usd, plan.trim1_price_usd, plan.trim_1, plan.trim1);
    let trim2 = pick(p.trim2_price_usd, p.trim_2_price_usd, plan.trim2_price_usd, plan.trim_2, plan.trim2);
    // Agreed exit plan for the manual 1SOL starter, used only until the bot publishes levels.
    if (manual && p.mint === "77jmiNVuizhaZeCeUpgqBicmg1U7sWxg5jDpUDqipump") {
      if (invalidation == null) invalidation = 0.00147;
      if (trim1 == null) trim1 = 0.00205;
      if (trim2 == null) trim2 = 0.00228;
    }
    return { mode, invalidation, trim1, trim2, manual };
  }

  function levelCell(price, entry) {
    if (price == null) return '<span class="muted">Not set</span>';
    const pct = entry > 0 ? ((price - entry) / entry) * 100 : null;
    return fmtPrice(price) + (pct != null ? '<span class="lvl-sub num">' + fmtPct(pct) + "</span>" : "");
  }

  function renderPositions() {
    const tbody = $("open-tbody");
    if (!tbody) return;
    const opens = openPositions();
    $("open-count").textContent = String(opens.length);
    const table = $("open-table");
    const panel = $("positions");
    if (!opens.length) {
      const cash = state.botState ? num(state.botState.cash_usd) : null;
      if (table) table.classList.add("compact");
      if (panel) panel.classList.add("is-empty");
      tbody.innerHTML = '<tr><td colspan="9" class="empty empty-line">No open positions' + (cash != null ? " — " + fmtUsd(cash) + " cash ready" : "") + "</td></tr>";
      return;
    }
    if (table) table.classList.remove("compact");
    if (panel) panel.classList.remove("is-empty");
    tbody.innerHTML = opens.map((p) => {
      const pnl = positionPnl(p);
      const plan = exitPlan(p);
      const entry = num(p.entry_price_usd) || 0;
      const cls = pnl.usd > 0 ? "pos" : pnl.usd < 0 ? "neg" : "";
      const modeTxt = plan.mode ? plan.mode.charAt(0).toUpperCase() + plan.mode.slice(1) : "Auto";
      const modeCls = plan.mode === "manual" ? "mode-manual" : plan.mode === "runner" ? "mode-runner" : plan.mode === "scalp" ? "mode-scalp" : "";
      return '<tr class="clickable ' + (p.mint === state.selectedMint ? "selected" : "") + '" data-mint="' + esc(p.mint) + '">' +
        '<td><span class="coin">' + esc(p.symbol || shortMint(p.mint)) + '</span><span class="coin-sub">' + esc(shortMint(p.mint)) + "</span></td>" +
        '<td class="num">' + fmtPrice(entry) + "</td>" +
        '<td class="num">' + fmtPrice(pnl.px) + "</td>" +
        '<td class="num">' + fmtUsd(p.cost_basis_usd) + "</td>" +
        '<td class="num"><div class="pnl ' + cls + '"><span>' + fmtUsd(pnl.usd, true) + "</span><small>" + fmtPct(pnl.pct) + "</small></div></td>" +
        '<td><span class="mode-tag ' + modeCls + '">' + esc(modeTxt) + "</span></td>" +
        '<td class="num">' + levelCell(plan.invalidation, entry) + "</td>" +
        '<td class="num">' + levelCell(plan.trim1, entry) + "</td>" +
        '<td class="num">' + levelCell(plan.trim2, entry) + "</td>" +
        "</tr>";
    }).join("");
  }

  // ---------- scanner / skips ----------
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
    const live = state.dexPairs.get(r.mint);
    if (live && Date.now() - live.ts < 3 * 60 * 1000) return !(live.vol5m > 0);
    return seenMs(r) > 0 && Date.now() - seenMs(r) > STALE_SCAN_MS;
  }

  function renderScanner() {
    const tbody = $("scanner-tbody");
    if (!tbody || !state.botState) return;
    const rows = scannerCandidates().filter((r) => !isDeadOrStale(r));
    rows.sort((a, b) => (activity(b).vol || 0) - (activity(a).vol || 0));
    $("scanner-count").textContent = String(rows.length);
    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="7" class="empty">No clean coins passing scam filters right now.</td></tr>';
      return;
    }
    tbody.innerHTML = rows.map((r) => {
      const a = activity(r);
      const dec = String(r.decision || "").toUpperCase();
      const bot = dec.includes("BUY") || dec.includes("ENTER") ? "Bought" : isSkip(r) ? "Skipped" : "Watching";
      return '<tr class="clickable ' + (r.mint === state.selectedMint ? "selected" : "") + '" data-mint="' + esc(r.mint) + '">' +
        '<td><span class="coin">' + esc(r.symbol || shortMint(r.mint)) + '</span><span class="coin-sub">' + esc(shortMint(r.mint)) + "</span></td>" +
        '<td class="num">' + fmtUsd(a.mcap) + "</td>" +
        '<td class="num">' + fmtUsd(a.liq) + "</td>" +
        '<td class="num">' + fmtUsd(a.vol) + "</td>" +
        '<td class="num">' + chgHtml(a.chg) + "</td>" +
        "<td>" + flowHtml(r) + "</td>" +
        "<td>" + bot + "</td>" +
        "</tr>";
    }).join("");
  }

  function skipCategory(r) {
    if (r.skip_category) return r.skip_category;
    return isScamRow(r) ? "SCAM / BOT" : "FILTERED";
  }

  function renderSkips() {
    const tbody = $("skips-tbody");
    if (!tbody || !state.botState) return;
    const all = skipsList().slice().sort((a, b) => seenMs(b) - seenMs(a));
    const filtered = all.filter((r) => skipCategory(r) === "FILTERED");
    const scam = all.filter((r) => skipCategory(r) === "SCAM / BOT");
    $("skips-count").textContent = String(all.length);
    $("skip-filtered-count").textContent = String(filtered.length);
    $("skip-scam-count").textContent = String(scam.length);
    $("skip-all-count").textContent = String(all.length);
    document.querySelectorAll("[data-skipfilter]").forEach((b) => {
      const on = b.dataset.skipfilter === state.skipFilter;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });
    const rows = state.skipFilter === "ALL" ? all : state.skipFilter === "SCAM / BOT" ? scam : filtered;
    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="8" class="empty">' + (state.skipFilter === "FILTERED" ? "No filtered coins right now." : "No skips in this view.") + "</td></tr>";
      return;
    }
    tbody.innerHTML = rows.map((r) => {
      const a = activity(r);
      const cat = skipCategory(r);
      const reasons = Array.isArray(r.failed_rules) && r.failed_rules.length ? r.failed_rules.map(ruleLabel).join(" · ") : "Skipped";
      return '<tr class="clickable ' + (r.mint === state.selectedMint ? "selected" : "") + '" data-mint="' + esc(r.mint) + '">' +
        '<td><span class="coin">' + esc(r.symbol || shortMint(r.mint)) + '</span><span class="coin-sub">' + esc(shortMint(r.mint)) + "</span></td>" +
        '<td><span class="cat-badge ' + (cat === "SCAM / BOT" ? "cat-scam" : "cat-filtered") + '">' + esc(cat === "SCAM / BOT" ? "Scam / Bot" : "Filtered") + "</span></td>" +
        '<td class="reason">' + esc(reasons) + "</td>" +
        '<td class="num">' + fmtUsd(a.mcap) + "</td>" +
        '<td class="num">' + fmtUsd(a.vol) + "</td>" +
        '<td class="num">' + chgHtml(a.chg) + "</td>" +
        "<td>" + flowHtml(r) + "</td>" +
        '<td class="num">' + esc(pst(r.last_seen_at)) + "</td>" +
        "</tr>";
    }).join("");
  }

  // ---------- pending approvals ----------
  function renderApprovals() {
    const strip = $("approval-strip");
    if (!strip || !state.botState) return;
    const rows = pendingApprovals();
    strip.hidden = rows.length === 0;
    $("approval-count").textContent = String(rows.length);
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

  const STRATEGY_MAP = {
    early_read: "Early Read",
    confirmed_chart: "Confirmed Chart",
    manual: "Manual",
    core: "Core",
    pullback: "Pullback",
    runner: "Runner",
    scalp: "Scalp",
  };
  function strategyLabel(c) {
    const k = String(c.strategy || c.sleeve || "").toLowerCase();
    if (!k) return "--";
    return STRATEGY_MAP[k] || k.replace(/_/g, " ").replace(/\b\w/g, (ch) => ch.toUpperCase());
  }

  function closedTrades() {
    const rows = state.botState && state.botState.closed_trades;
    return Array.isArray(rows) ? rows.slice().sort((a, b) => new Date(b.exit_time || 0) - new Date(a.exit_time || 0)) : [];
  }

  function renderClosed() {
    const tbody = $("closed-tbody");
    if (!tbody || !state.botState) return;
    const closed = closedTrades();
    $("closed-count").textContent = String(closed.length);
    if (!closed.length) {
      tbody.innerHTML = '<tr><td colspan="7" class="empty">No closed trades yet.</td></tr>';
      return;
    }
    tbody.innerHTML = closed.map((c) => {
      const pnl = num(c.realized_pnl_usd) || 0;
      const cls = pnl > 0 ? "pos" : pnl < 0 ? "neg" : "";
      return '<tr class="clickable ' + (c.mint === state.selectedMint ? "selected" : "") + '" data-mint="' + esc(c.mint) + '">' +
        '<td class="c-coin"><span class="coin">' + esc(c.symbol || shortMint(c.mint)) + '</span><span class="coin-sub">#' + esc(c.id) + "</span></td>" +
        '<td class="c-strategy">' + esc(strategyLabel(c)) + "</td>" +
        '<td class="num c-prices">' + fmtPrice(c.entry_price_usd) + " → " + fmtPrice(c.exit_price_usd) + "</td>" +
        '<td class="num c-size">' + fmtUsd(c.total_cost_usd) + "</td>" +
        '<td class="num c-pnl"><div class="pnl ' + cls + '"><span>' + fmtUsd(pnl, true) + "</span><small>" + fmtPct(c.realized_pnl_pct) + "</small></div></td>" +
        '<td class="c-reason">' + esc(exitLabel(c.exit_reason)) + "</td>" +
        '<td class="num c-time">' + esc(pst(c.exit_time, true)) + "</td>" +
        "</tr>";
    }).join("");
  }

  // ---------- TX / execution history ----------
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
    $("tx-count").textContent = String(rows.length);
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
        '<td class="num x-time">' + esc(execTime(e)) + "</td>" +
        '<td class="x-side"><span class="side-badge ' + (isSell ? "side-sell" : "side-buy") + '">' + esc(side || "--") + "</span></td>" +
        '<td class="x-coin"><span class="coin">' + esc(e.symbol || shortMint(e.mint)) + '</span>' + (e.position_id != null ? '<span class="coin-sub">#' + esc(e.position_id) + "</span>" : "") + "</td>" +
        '<td class="num x-price">' + fmtPrice(e.price_usd) + "</td>" +
        '<td class="num x-amount">' + (e.amount_usd != null ? fmtUsd(e.amount_usd) : "--") + "</td>" +
        '<td class="num x-fee">' + (e.fee_usd != null ? fmtUsd(e.fee_usd) : "--") + "</td>" +
        '<td class="x-reason">' + esc(e.reason || "--") + "</td>" +
        '<td class="num x-pnl ' + (isSell ? cls : "") + '">' + (isSell && pnl != null ? fmtUsd(pnl, true) : '<span class="muted">--</span>') + "</td>" +
        "</tr>";
    }).join("");
  }

  function setLedger(name) {
    state.ledger = name === "tx" ? "tx" : "closed";
    document.querySelectorAll(".pill[data-ledger]").forEach((b) => {
      const on = b.dataset.ledger === state.ledger;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });
    $("ledger-closed").hidden = state.ledger !== "closed";
    $("ledger-tx").hidden = state.ledger !== "tx";
  }

  // ---------- review queue ----------
  function renderReview() {
    const tbody = $("review-tbody");
    if (!tbody || !state.botState) return;
    const rows = Array.isArray(state.botState.review_queue) ? state.botState.review_queue.filter((r) => r && r.mint) : [];
    $("review-count").textContent = String(rows.length);
    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="7" class="empty">No borderline setups waiting for your call right now.</td></tr>';
      return;
    }
    tbody.innerHTML = rows.map((r) =>
      '<tr class="clickable ' + (r.mint === state.selectedMint ? "selected" : "") + '" data-mint="' + esc(r.mint) + '">' +
        '<td><span class="coin">' + esc(r.symbol || shortMint(r.mint)) + '</span><span class="coin-sub">' + esc(shortMint(r.mint)) + "</span></td>" +
        '<td class="num">' + fmtUsd(r.mcap_usd) + "</td>" +
        '<td class="num">' + fmtUsd(r.liquidity_usd) + "</td>" +
        "<td>" + esc(r.helius_flow || "--") + "</td>" +
        '<td class="num">' + (r.avg_trade_usd != null ? fmtUsd(r.avg_trade_usd) : "--") + "</td>" +
        '<td class="reason">' + esc(clean(r.why_borderline || "Borderline")) + "</td>" +
        '<td class="num">' + esc(pst(r.updated_at)) + "</td>" +
        "</tr>").join("");
  }

  // ---------- inspector ----------
  function symbolFor(mint) {
    const bs = state.botState || {};
    const pos = (bs.open_positions || []).concat(bs.closed_trades || []).find((p) => p.mint === mint);
    if (pos && pos.symbol) return pos.symbol;
    const s = watchlist().find((r) => r.mint === mint) || skipsList().find((r) => r.mint === mint) ||
      (Array.isArray(bs.review_queue) ? bs.review_queue.find((r) => r && r.mint === mint) : null) ||
      pendingApprovals().find((r) => r.mint === mint);
    if (s && s.symbol) return s.symbol;
    const d = state.dexPairs.get(mint);
    if (d && d.symbol) return d.symbol;
    return shortMint(mint);
  }

  function renderPicker() {
    const wrap = $("insp-pills");
    if (!wrap) return;
    const items = [];
    const seen = new Set();
    const add = (mint, sym, kind) => { if (mint && !seen.has(mint)) { seen.add(mint); items.push({ mint, sym, kind }); } };
    for (const p of openPositions()) add(p.mint, p.symbol, "Open");
    for (const m of state.manualMints) add(m, symbolFor(m), "Pasted");
    const active = scannerCandidates().filter((r) => !isDeadOrStale(r)).sort((a, b) => (activity(b).vol || 0) - (activity(a).vol || 0));
    for (const r of active.slice(0, 6)) add(r.mint, r.symbol, "");
    if (state.selectedMint) add(state.selectedMint, symbolFor(state.selectedMint), "");
    wrap.innerHTML = items.map((it) =>
      '<button class="pick ' + (it.mint === state.selectedMint ? "active" : "") + '" data-mint="' + esc(it.mint) + '">' +
      (it.kind ? "<small>" + it.kind + "</small>" : "") + esc(it.sym || shortMint(it.mint)) + "</button>").join("");
  }

  function renderInspector() {
    const mint = state.selectedMint;
    $("insp-symbol").textContent = mint ? symbolFor(mint) : "";
    const iframe = $("insp-dex-iframe");
    const empty = $("insp-dex-empty");
    const link = $("insp-dex-open");
    link.href = mint ? "https://dexscreener.com/solana/" + mint : "#";
    link.hidden = !mint;
    if (mint && state.inspDexMint !== mint) {
      state.inspDexMint = mint;
      iframe.src = "https://dexscreener.com/solana/" + encodeURIComponent(mint) + "?embed=1&theme=dark&trades=0&info=0&chartTheme=dark&chartLeftToolbar=0&interval=1";
      iframe.hidden = false;
      empty.hidden = true;
    } else if (!mint) {
      iframe.hidden = true;
      empty.hidden = false;
    }
    renderPicker();
    renderSide();
  }

  function reasonHtml(scan, posRow, pend) {
    const lines = [];
    if (pend) lines.push("<div><strong>Waiting for your approval:</strong> " + esc(String(pend.action || "").toUpperCase()) + (pend.reason ? " — " + esc(clean(pend.reason)) : "") + "</div>");
    if (posRow && posRow.thesis_summary) lines.push("<div><strong>Trade thesis:</strong> " + esc(clean(posRow.thesis_summary)) + "</div>");
    else if (scan.thesis_summary) lines.push("<div><strong>Thesis:</strong> " + esc(clean(scan.thesis_summary)) + "</div>");
    const dec = String(scan.decision || "").toUpperCase();
    if (dec) {
      const cat = scan.skip_category ? " · " + scan.skip_category : "";
      lines.push("<div><strong>Bot decision:</strong> " + esc(dec.replace(/_/g, " ") + cat) + "</div>");
    }
    if (Array.isArray(scan.failed_rules) && scan.failed_rules.length) {
      lines.push("<div><strong>Why skipped:</strong> " + esc(scan.failed_rules.map(ruleLabel).join(" · ")) + "</div>");
    }
    if (scan.why_borderline) lines.push("<div><strong>Why borderline:</strong> " + esc(clean(scan.why_borderline)) + "</div>");
    if (scan.bump_bot_flag) lines.push("<div><strong>Bump bot:</strong> " + esc(clean(scan.bump_bot_reason || "flagged")) + "</div>");
    const syb = num(scan.sybil_equal_balance_pct);
    if (syb != null && syb >= 50) lines.push("<div><strong>Equal-balance wallets:</strong> " + syb.toFixed(0) + "% (sybil pattern)</div>");
    if (scan.avg_trade_usd != null) lines.push("<div><strong>Avg trade:</strong> " + fmtUsd(scan.avg_trade_usd) + "</div>");
    return lines.length ? '<div class="reason-block">' + lines.join("") + "</div>" : "";
  }

  function renderSide() {
    const side = $("insp-side");
    if (!side) return;
    const mint = state.selectedMint;
    if (!mint) { side.innerHTML = '<div class="empty">Select a coin.</div>'; return; }
    const scan = watchlist().find((r) => r.mint === mint) || skipsList().find((r) => r.mint === mint) ||
      (Array.isArray(state.botState.review_queue) ? state.botState.review_queue.find((r) => r && r.mint === mint) : null) || { mint };
    const posRow = (state.botState.open_positions || []).concat(state.botState.closed_trades || []).find((p) => p && p.mint === mint);
    const pend = pendingApprovals().find((r) => r.mint === mint);
    const row = Object.assign({ mint }, scan);
    const d = state.dexPairs.get(mint);
    const j = state.jupPrices.get(mint);
    const price = (j && j.priceUsd) || (d && d.priceUsd) || null;
    const a = activity(row);
    const h = state.holders.get(mint);
    const top10 = h && h.top10Pct != null ? h.top10Pct : null;
    const largest = h && h.largestPct != null ? h.largestPct : null;
    const holderNote = h && h.loading ? "Loading…" : h && h.error ? "Unavailable" : null;
    const pct = (v) => (v == null ? (holderNote || "--") : v.toFixed(1) + "%");
    const distLabel = scan.distribution_label ? clean(String(scan.distribution_label).replace(/_/g, " ")) : "";
    const age = d && d.pairCreatedAt ? Math.max(0, (Date.now() - d.pairCreatedAt) / 60000) : null;
    const ageTxt = age == null ? "--" : age < 60 ? Math.round(age) + "m" : age < 1440 ? (age / 60).toFixed(1) + "h" : (age / 1440).toFixed(1) + "d";

    side.innerHTML =
      '<div class="side-title"><h3>' + esc(symbolFor(mint)) + '</h3><span class="px num">' + fmtPrice(price) + "</span></div>" +
      '<div class="kv num">' +
        "<span>Market cap</span><strong>" + fmtUsd(a.mcap) + "</strong>" +
        "<span>Liquidity</span><strong>" + fmtUsd(a.liq) + "</strong>" +
        "<span>Age</span><strong>" + ageTxt + "</strong>" +
        "<span>5m change</span><strong>" + chgHtml(a.chg) + "</strong>" +
        "<span>1h change</span><strong>" + (d && d.chg1h != null ? chgHtml(d.chg1h) : "--") + "</strong>" +
      "</div>" +
      reasonHtml(scan, posRow, pend) +
      '<div class="flow-block">' + flowHtml(row) + "</div>" +
      '<div class="side-sec"><h4><span>Distribution</span><a href="https://v2.bubblemaps.io/map?chain=solana&address=' + esc(mint) + '" target="_blank" rel="noopener">Bubblemaps ↗</a></h4>' +
        '<div class="kv num">' +
          "<span>Top 10 holders</span><strong>" + pct(top10) + "</strong>" +
          "<span>Largest holder (excl. pool)</span><strong>" + pct(largest) + "</strong>" +
          (h && h.holders != null ? "<span>Holders</span><strong>" + fmtInt(h.holders) + "</strong>" : "") +
          (distLabel ? "<span>Bot check</span><strong>" + esc(distLabel) + "</strong>" : "") +
        "</div></div>" +
      '<div class="side-sec"><h4><span>Pump.fun</span><a href="https://pump.fun/coin/' + esc(mint) + '" target="_blank" rel="noopener">Open ↗</a></h4>' +
        '<div class="kv num">' +
          "<span>5m volume</span><strong>" + fmtUsd(a.vol) + "</strong>" +
          "<span>5m trades</span><strong>" + fmtInt(a.buys || 0) + " buys / " + fmtInt(a.sells || 0) + " sells</strong>" +
          "<span>1h volume</span><strong>" + (d && d.vol1h != null ? fmtUsd(d.vol1h) : "--") + "</strong>" +
        "</div></div>";
  }

  function selectMint(mint) {
    if (!mint) return;
    state.selectedMint = mint;
    renderInspector();
    renderPositions();
    renderScanner();
    renderSkips();
    renderReview();
    renderClosed();
    renderExecutions();
    renderApprovals();
    loadHolders(mint);
    if (!state.dexPairs.has(mint)) fetchDexPairs([mint]).then(() => { renderSide(); renderPicker(); $("insp-symbol").textContent = symbolFor(mint); });
    fetchJupiterPrices();
  }

  function renderAll() {
    renderTopBar();
    renderPositions();
    renderInspector();
    renderScanner();
    renderSkips();
    renderReview();
    renderClosed();
    renderExecutions();
    renderApprovals();
  }

  function setTab(name) {
    state.tab = name;
    document.querySelectorAll(".tab").forEach((b) => {
      const on = b.dataset.tab === name;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });
    ["scanner", "review", "skips"].forEach((t) => { $("tab-" + t).hidden = t !== name; });
  }

  function bind() {
    document.querySelectorAll(".tab").forEach((b) => b.addEventListener("click", () => setTab(b.dataset.tab)));
    document.querySelectorAll("[data-skipfilter]").forEach((b) => b.addEventListener("click", () => {
      state.skipFilter = b.dataset.skipfilter;
      renderSkips();
    }));
    document.querySelectorAll(".pill[data-ledger]").forEach((b) => b.addEventListener("click", () => setLedger(b.dataset.ledger)));
    document.addEventListener("click", (e) => {
      const el = e.target.closest("[data-mint]");
      if (!el || e.target.closest("a")) return;
      selectMint(el.dataset.mint);
      if (el.tagName === "TR") {
        const insp = $("coin-inspector");
        if (insp && window.innerWidth < 900) insp.scrollIntoView({ behavior: "smooth", block: "start" });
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
    await fetchJupiterPrices();
    setInterval(fetchBotState, 12000);
    setInterval(fetchJupiterPrices, 5000);
    setInterval(refreshMarketData, 20000);
    setInterval(() => {
      renderTopBar();
      if (state.selectedMint) loadHolders(state.selectedMint);
    }, 15000);
  }

  boot();
})();
