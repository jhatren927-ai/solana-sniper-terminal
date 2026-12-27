// SolanaBot · Real-Time Pro Command Center
// Reads the live-state Gist every 15 seconds + polls DexScreener every 5 seconds directly from the browser.
(function () {
  "use strict";

  const GIST_ID = "d61fd0fcc481611c3e13f11452a97f39";
  const GIST_OWNER = "jhatren927-ai";
  const GIST_FILE = "live-state.json";
  const GIST_API_URL = "https://api.github.com/gists/" + GIST_ID;
  const GIST_RAW_URL = "https://gist.githubusercontent.com/" + GIST_OWNER + "/" + GIST_ID + "/raw/" + GIST_FILE;
  const DEX_TOKENS_URL = "https://api.dexscreener.com/latest/dex/tokens/";
  const TICK_INTERVAL_SEC = 5;
  const GIST_INTERVAL_MS = 15000;
  const MAX_OPEN = 4;

  const PT_CLOCK = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles", hour: "numeric", minute: "2-digit", second: "2-digit", hour12: true,
  });
  const PT_HM = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles", hour: "numeric", minute: "2-digit", hour12: true,
  });
  const PT_SHORT = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", hour12: true,
  });
  const PT_DAY = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit",
  });

  const state = {
    botState: null,
    gistEtag: null,
    syncError: false,
    selectedMint: null,
    perfTf: "all",
    eqTf: "all",
    tradesTab: "open",
    feedTab: "decisions",
    decFilter: "all",
    dexPairs: new Map(),
    chartType: "usd",
    showTrades: true,
    lastChartSrc: "",
    chartPairByMint: new Map(),
    extSrc: "birdeye",
    lastExtSrc: "",
    knownOpenIds: null,
    userPickedCoin: false,
    prevPrices: new Map(),
    flashMap: new Map(), // mint -> "up" | "down"
    tickCountdown: TICK_INTERVAL_SEC,
    refreshing: false,
  };

  function $(id) { return document.getElementById(id); }
  function esc(v) {
    return String(v == null ? "" : v)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
  function num(v) {
    if (v == null || v === "") return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  function scrub(text) {
    return String(text || "")
      .replace(/moons*bag/gi, "Run")
      .replace(/\b(?:runner\s+)?trim\s*2\b/gi, "TP2")
      .replace(/\b(?:runner\s+|scalp\s+|dynamic momentum\s+|weak[- ]top\s+)?trim(?:med)?(?:\s*1)?\b/gi, "TP1")
      .replace(/\brunners?\b/gi, "Run")
      .replace(/bonding[s_-]*curve/gi, "pre-grad Pump.fun");
  }
  function fmtUsd(v, signed) {
    const n = num(v);
    if (n == null) return "--";
    const abs = Math.abs(n);
    const p = signed ? (n > 0 ? "+$" : n < 0 ? "-$" : "$") : (n < 0 ? "-$" : "$");
    if (abs >= 1e6) return p + (abs / 1e6).toFixed(2) + "M";
    if (abs >= 1e4) return p + (abs / 1e3).toFixed(1) + "K";
    if (abs >= 1e3) return p + (abs / 1e3).toFixed(2) + "K";
    return p + abs.toFixed(2);
  }
  function fmtMoney(v, signed) {
    const n = num(v);
    if (n == null) return "--";
    const p = signed ? (n > 0 ? "+$" : n < 0 ? "-$" : "$") : (n < 0 ? "-$" : "$");
    return p + Math.abs(n).toFixed(2);
  }
  function fmtPrice(v) {
    const n = num(v);
    if (n == null || n <= 0) return "--";
    if (n >= 1) return "$" + n.toFixed(4);
    if (n >= 0.01) return "$" + n.toFixed(5);
    if (n >= 0.0001) return "$" + n.toFixed(6);
    return "$" + n.toPrecision(4);
  }
  function fmtPct(v, d) {
    const n = num(v);
    if (n == null) return "--";
    const dec = d == null ? 1 : d;
    return (n > 0 ? "+" : "") + n.toFixed(dec) + "%";
  }
  function fmtAge(mins) {
    const m = num(mins);
    if (m == null) return "--";
    if (m < 60) return Math.round(m) + "m";
    if (m < 1440) return (m / 60).toFixed(1) + "h";
    return (m / 1440).toFixed(1) + "d";
  }
  function shortMint(m) {
    if (!m || m.length <= 12) return m || "";
    return m.slice(0, 4) + "…" + m.slice(-4);
  }
  function clsSign(v) {
    const n = num(v);
    if (n == null || n === 0) return "";
    return n > 0 ? "pos" : "neg";
  }
  function wtdTone(text) {
    const t = String(text || "").toUpperCase();
    if (t.startsWith("ENTERED") || t.startsWith("WATCH FOR ENTRY") || t.startsWith("WATCH —") || t.startsWith("REVIEW")) return "watch";
    if (t.startsWith("WAIT") || t.startsWith("CAUTION") || t.startsWith("WATCH GRADUATION")) return "wait";
    return "skip";
  }

  // --- Data fetching (Gist + 8s Live DexScreener Browser Ticker) ---
  async function fetchBotState(force) {
    if (state.refreshing) return;
    state.refreshing = true;
    try {
      let data = null;
      // Cache-busted raw gist read every poll so new trades appear without a page reload.
      try {
        const rRaw = await fetch(GIST_RAW_URL + "?_t=" + Date.now(), { cache: "no-store" });
        if (rRaw.ok) data = await rRaw.json();
      } catch (_) { data = null; }
      if (!data) {
        const resp = await fetch(GIST_API_URL + "?_t=" + Date.now(), { headers: { Accept: "application/vnd.github+json" }, cache: "no-store" });
        if (resp.ok) {
          const j = await resp.json();
          const f = j && j.files && j.files[GIST_FILE];
          if (f && f.content && !f.truncated) data = JSON.parse(f.content);
          else if (f && f.raw_url) {
            const r2 = await fetch(f.raw_url + (f.raw_url.includes("?") ? "&" : "?") + "_t=" + Date.now(), { cache: "no-store" });
            if (r2.ok) data = await r2.json();
          }
        }
      }
      if (data && typeof data === "object") {
        state.botState = data;
        state.syncError = false;
        ensureSelectedMint();
        renderAll();
        pollDexScreener();
      }
    } catch (e) {
      state.syncError = true;
      renderHeader();
    } finally {
      state.refreshing = false;
    }
  }

  function collectLiveMints() {
    const bs = state.botState;
    if (!bs) return [];
    const set = new Set();
    const add = (m) => { if (m && typeof m === "string" && m.length > 20 && set.size < 28) set.add(m); };
    if (state.selectedMint) add(state.selectedMint);
    (bs.open_positions || []).forEach(p => add(p.mint));
    (bs.radar || bs.scanner_watchlist || []).slice(0, 15).forEach(r => add(r.mint));
    (bs.recent_decisions || []).slice(0, 15).forEach(d => add(d.mint));
    return Array.from(set);
  }

  async function pollDexScreener() {
    const mints = collectLiveMints();
    if (!mints.length) return;
    try {
      const resp = await fetch(DEX_TOKENS_URL + encodeURIComponent(mints.join(",")), { cache: "no-store" });
      if (!resp.ok) return;
      const j = await resp.json();
      const pairs = Array.isArray(j && j.pairs) ? j.pairs : [];
      const bestByMint = new Map();
      for (const p of pairs) {
        if (!p || !p.baseToken || !p.baseToken.address) continue;
        const m = p.baseToken.address;
        const isEvm = m.startsWith("0x");
        if (!isEvm && p.chainId !== "solana") continue;
        const liq = num(p.liquidity && p.liquidity.usd) || 0;
        const prev = bestByMint.get(m);
        if (!prev || liq > (num(prev.liquidity && prev.liquidity.usd) || 0)) {
          bestByMint.set(m, p);
        }
      }
      state.flashMap.clear();
      for (const [m, p] of bestByMint.entries()) {
        const px = num(p.priceUsd);
        const oldPx = state.prevPrices.get(m);
        if (px != null && oldPx != null && px !== oldPx) {
          state.flashMap.set(m, px > oldPx ? "up" : "down");
        }
        if (px != null) state.prevPrices.set(m, px);
        state.dexPairs.set(m, p);
      }
      renderPerformance(); // keep all-time Net P&L in lockstep with live equity on every price tick
      renderAccountCard();
      renderTrades();
      renderFeed();
      renderInspector();
    } catch (_) {
      // silent retry on next 8s tick
    }
  }

  function newestOpen(opens) {
    return [...opens].sort((a, b) => Number(b.id) - Number(a.id))[0] || null;
  }

  function ensureSelectedMint() {
    const bs = state.botState;
    if (!bs) return;
    const opens = bs.open_positions || [];
    const ids = opens.map(p => Number(p.id));
    if (state.knownOpenIds === null) {
      // First load: auto-focus the newest open trade.
      state.knownOpenIds = new Set(ids);
      const n = newestOpen(opens);
      if (n) { state.selectedMint = n.mint; state.tradesTab = "open"; return; }
    } else {
      const fresh = opens.filter(p => !state.knownOpenIds.has(Number(p.id)));
      ids.forEach(id => state.knownOpenIds.add(id));
      if (fresh.length) {
        // A brand-new position opened: jump the inspector to it.
        state.selectedMint = newestOpen(fresh).mint;
        state.tradesTab = "open";
        state.userPickedCoin = false;
        document.querySelectorAll("[data-trades-tab]").forEach(b => b.classList.toggle("active", b.dataset.tradesTab === "open"));
        return;
      }
    }
    if (state.selectedMint) return;
    const candlesMap = bs.candles_by_mint || {};
    const decs = bs.recent_decisions || [];
    const shortlistedWithCandles = decs.find(d => d.shortlisted && candlesMap[d.mint]);
    if (shortlistedWithCandles) { state.selectedMint = shortlistedWithCandles.mint; return; }
    const radar = bs.radar || bs.scanner_watchlist || [];
    if (decs.length) { state.selectedMint = decs[0].mint; return; }
    if (radar.length) { state.selectedMint = radar[0].mint; }
  }

  function selectCoin(mint) {
    if (!mint) return;
    state.selectedMint = mint;
    state.userPickedCoin = true;
    renderTrades();
    renderFeed();
    renderInspector();
  }

  function getLivePrice(mint, fallback) {
    const p = state.dexPairs.get(mint);
    const live = p ? num(p.priceUsd) : null;
    return live != null ? live : num(fallback);
  }
  function getFlashClass(mint) {
    const f = state.flashMap.get(mint);
    return f === "up" ? "tick-up" : f === "down" ? "tick-down" : "";
  }

  // --- Render: Header ---
  function renderHeader() {
    const bs = state.botState;
    const pill = $("mode-pill");
    const pillTxt = $("mode-pill-text");
    const meta = $("sync-meta");
    if (!bs) {
      meta.textContent = state.syncError ? "Waiting for live-state gist…" : "Connecting to live telemetry…";
      return;
    }
    const isPaused = Boolean(bs.paused || bs.auto_entries_paused);
    const mode = bs.mode || "PAPER";
    pill.className = "pill " + (isPaused ? "pill-paused" : "pill-live");
    pillTxt.textContent = mode + " · " + (isPaused ? "PAUSED" : "LIVE");

    const updatedPt = bs.updated_at_pt || "--";
    const funnel = bs.scan_funnel || {};
    const scanTxt = funnel.scan_at_pt ? (" · Last scan " + funnel.scan_at_pt.replace(/^.*202ds+/, "")) : "";
    meta.textContent = (state.syncError ? "Sync warning · " : "") + "Bot synced " + updatedPt + scanTxt + " · PID " + (bs.daemon_pid || "--");
  }

  // --- Render: Performance Analytics Card ---
  function renderPerformance() {
    const bs = state.botState;
    if (!bs) return;
    const closed = Array.isArray(bs.closed_trades) ? bs.closed_trades : [];
    const now = new Date();
    const todayKey = PT_DAY.format(now);
    const weekAgoMs = now.getTime() - 7 * 86400 * 1000;

    // Realized P&L comes from every SELL fill (including partial TP1 / TP2 sells on still-open
    // positions such as Freenet TP1), not only fully CLOSED positions.
    const sells = Array.isArray(bs.recent_executions)
      ? bs.recent_executions.filter(e => String(e.side || "").toUpperCase() === "SELL")
      : [];
    const realizedRows = sells.length
      ? sells.map(e => ({ realized_pnl_usd: e.realized_pnl_usd, exit_time: e.timestamp }))
      : closed;

    const filtered = realizedRows.filter(t => {
      if (state.perfTf === "all") return true;
      const iso = t.exit_time || t.entry_time;
      if (!iso) return false;
      const dt = new Date(iso);
      if (Number.isNaN(dt.getTime())) return false;
      if (state.perfTf === "today") return PT_DAY.format(dt) === todayKey;
      return dt.getTime() >= weekAgoMs;
    });

    let wins = 0, be = 0, losses = 0, grossWin = 0, grossLoss = 0, netRealized = 0;
    let peakEq = num(bs.bankroll_usd) || 400;
    let curEq = peakEq;
    let maxDd = 0;

    for (const t of [...filtered].reverse()) {
      const r = num(t.realized_pnl_usd) || 0;
      netRealized += r;
      if (r > 0.25) { wins++; grossWin += r; }
      else if (r < -0.25) { losses++; grossLoss += Math.abs(r); }
      else { be++; }
      curEq += r;
      if (curEq > peakEq) peakEq = curEq;
      const dd = peakEq > 0 ? ((peakEq - curEq) / peakEq) * 100 : 0;
      if (dd > maxDd) maxDd = dd;
    }

    const liveUnreal = computeLiveUnrealized();
    let netTotal = netRealized + (state.perfTf === "all" || state.perfTf === "today" ? liveUnreal : 0);
    if (state.perfTf === "all") {
      // All-time Net P&L is defined as Account Equity - Start Bankroll so the two cards always reconcile.
      netTotal = computeAccountEquity().equity - (num(bs.bankroll_usd) || 400);
    }
    const bankroll = num(bs.bankroll_usd) || 400;
    const retPct = bankroll > 0 ? (netTotal / bankroll) * 100 : 0;
    const totalCount = wins + be + losses;
    const wr = totalCount > 0 ? (wins / totalCount) * 100 : null;
    const avgW = wins > 0 ? grossWin / wins : null;
    const avgL = losses > 0 ? grossLoss / losses : null;
    const rr = (avgW != null && avgL != null && avgL > 0) ? (avgW / avgL) : null;
    const pf = grossLoss > 0 ? (grossWin / grossLoss) : (grossWin > 0 ? Infinity : null);

    const netEl = $("perf-net-pnl");
    netEl.textContent = fmtMoney(netTotal, true);
    netEl.className = "perf-value mono " + clsSign(netTotal);
    $("perf-return").textContent = fmtPct(retPct, 2) + " return";
    $("perf-wins").textContent = wins + "W";
    $("perf-be").textContent = be + "BE";
    $("perf-losses").textContent = losses + "L";
    $("perf-wr").textContent = wr != null ? wr.toFixed(1) + "%" : "—";
    $("perf-rr").textContent = rr != null ? rr.toFixed(2) + "R" : "—";
    $("perf-pf").textContent = pf === Infinity ? "∞" : (pf != null ? pf.toFixed(2) : "—");
    $("perf-dd").textContent = maxDd.toFixed(1) + "%";
  }

  // Remaining cost basis of an open position after partial TP1 / TP2 sells (never the initial clip).
  function positionCostBasis(p) {
    const rem = num(p.remaining_usd_cost_basis);
    if (rem != null && rem > 0) return rem;
    const cb = num(p.cost_basis_usd);
    if (cb != null && cb > 0) return cb;
    if (String(p.status || "OPEN").toUpperCase() === "OPEN") return num(p.initial_usd) || 0;
    return cb != null ? cb : 0;
  }

  function positionMarketValue(p) {
    const px = getLivePrice(p.mint, p.current_price_usd);
    const tokens = num(p.tokens_held) || 0;
    if (px != null && px > 0 && tokens > 0) return px * tokens;
    return positionCostBasis(p) + (num(p.unrealized_pnl_usd) || 0);
  }

  function computeLiveUnrealized() {
    const bs = state.botState;
    if (!bs) return 0;
    let total = 0;
    for (const p of (bs.open_positions || [])) {
      total += positionMarketValue(p) - positionCostBasis(p);
    }
    return total;
  }

  // Equity = cash + recoverable rent locked + live market value of open positions.
  function computeAccountEquity() {
    const bs = state.botState || {};
    const cash = num(bs.cash_usd) || 0;
    const rentLocked = num(bs.rent_locked_usd) || 0;
    const open = Array.isArray(bs.open_positions) ? bs.open_positions : null;
    let deployed;
    let openValue;
    if (open) {
      deployed = 0;
      openValue = 0;
      for (const p of open) {
        deployed += positionCostBasis(p);
        openValue += positionMarketValue(p);
      }
    } else {
      deployed = num(bs.deployed_usd) || 0;
      openValue = deployed + (num(bs.unrealized_pnl_usd) || 0);
    }
    const unreal = openValue - deployed;
    return { cash, rentLocked, deployed, openValue, unreal, equity: cash + rentLocked + openValue };
  }

  // --- Render: Account & Playbook Card ---
  function renderAccountCard() {
    const bs = state.botState;
    if (!bs) return;
    const acct = computeAccountEquity();
    const cash = acct.cash;
    const deployed = acct.deployed;
    const start = num(bs.bankroll_usd) || 400;
    const unreal = acct.unreal;
    const equity = acct.equity;
    const openCnt = (bs.open_positions || []).length;

    $("acct-open-badge").textContent = openCnt + " / " + MAX_OPEN + " OPEN";
    $("acct-equity").textContent = fmtMoney(equity, false);
    const uEl = $("acct-unreal");
    uEl.textContent = fmtMoney(unreal, true);
    uEl.className = "acct-unreal-val mono " + clsSign(unreal);
    $("acct-cash").textContent = fmtMoney(cash, false);
    $("acct-deployed").textContent = fmtMoney(deployed, false);
    $("acct-start").textContent = fmtMoney(start, false);
    renderExpectancy();
  }

  // --- Live expectancy feedback: what the bot learned from closed trades + verified shadow checks ---
  function renderExpectancy() {
    const strip = document.querySelector(".playbook-strip");
    if (!strip) return;
    let box = document.getElementById("expectancy-learn");
    if (!box) {
      box = document.createElement("div");
      box.id = "expectancy-learn";
      box.className = "muted-tag mono";
      box.style.marginTop = "6px";
      strip.parentNode.insertBefore(box, strip.nextSibling);
    }
    const ex = (state.botState && state.botState.expectancy_buckets) || {};
    const groups = [ex.buckets || {}, ex.velocity_tiers || {}];
    const names = { fresh_high_risk: "Fresh / High-Risk", core_young: "Core 30m-6h", core_mature: "Core 6h-7d", high_vel: "High velocity", standard_vel: "Standard velocity" };
    const parts = [];
    groups.forEach(g => Object.keys(g).forEach(k => {
      const b = g[k] || {};
      const mult = num(b.size_multiplier);
      parts.push((names[k] || k) + " " + (mult == null ? "1.00" : mult.toFixed(2)) + "x (" + (b.samples || 0) + ")");
    }));
    box.textContent = parts.length ? "Live expectancy sizing: " + parts.join(" · ") : "Live expectancy sizing: learning";
  }

  // --- Render: Scan Funnel & Top Skip Reasons ---
  function renderFunnel() {
    const bs = state.botState;
    const wrap = $("funnel-bars");
    const skipWrap = $("skip-bars");
    if (!bs || !bs.scan_funnel) {
      wrap.innerHTML = '<div class="empty-box">Waiting for scan funnel telemetry…</div>';
      skipWrap.innerHTML = "";
      return;
    }
    const f = bs.scan_funnel;
    $("funnel-scan-time").textContent = f.scan_at_pt ? f.scan_at_pt.replace(/^.*202ds+/, "") : "Live";
    const maxN = Math.max(1, num(f.scanned) || 1);
    const steps = [
      { label: "Scanned", val: num(f.scanned) || 0, color: "#64748b" },
      { label: "Passed 8 Safety", val: num(f.passed_hard) || 0, color: "#38bdf8" },
      { label: "Real 1m Candles", val: num(f.has_candles) || 0, color: "#818cf8" },
      { label: "Shortlisted ≤4/10", val: num(f.shortlisted) || 0, color: "#10b981" },
      { label: "Traded", val: num(f.traded) || 0, color: "#f59e0b" },
    ];
    wrap.innerHTML = steps.map(s => {
      const pct = Math.max(s.val > 0 ? 5 : 0, Math.round((s.val / maxN) * 100));
      return '<div class="fn-row">' +
        '<span class="fn-lbl">' + esc(s.label) + '</span>' +
        '<div class="fn-track"><div class="fn-fill" style="width:' + pct + '%;background:' + s.color + '"></div></div>' +
        '<span class="fn-cnt" style="color:' + (s.val > 0 ? '#e6edf7' : '#64748b') + '">' + s.val + '</span>' +
      '</div>';
    }).join("");

    const skips = Array.isArray(f.top_skip_reasons) ? f.top_skip_reasons.slice(0, 4) : [];
    const maxSk = Math.max(1, ...skips.map(x => num(x.count) || 0));
    if (!skips.length) {
      skipWrap.innerHTML = '<div class="muted-tag">No rejections in latest scan</div>';
    } else {
      skipWrap.innerHTML = skips.map(sk => {
        const w = Math.max(8, Math.round(((num(sk.count) || 0) / maxSk) * 100));
        return '<div class="sk-row">' +
          '<span class="sk-lbl" title="' + esc(scrub(sk.reason)) + '">' + esc(scrub(sk.reason)) + '</span>' +
          '<div class="sk-track"><div class="sk-fill" style="width:' + w + '%"></div></div>' +
          '<span class="sk-cnt">' + sk.count + '</span>' +
        '</div>';
      }).join("");
    }
  }

  // --- Render: Account Equity Curve SVG ---
  function renderEquityChart() {
    const bs = state.botState;
    const wrap = $("equity-chart-wrap");
    if (!bs) return;
    const start = num(bs.bankroll_usd) || 400;
    const closed = [...(bs.closed_trades || [])].reverse();
    const nowMs = Date.now();
    const cutoff = state.eqTf === "1d" ? nowMs - 86400000 : state.eqTf === "1w" ? nowMs - 7 * 86400000 : 0;

    const pts = [{ t: cutoff || nowMs - 3600000, y: start }];
    let running = start;
    for (const tr of closed) {
      running += (num(tr.realized_pnl_usd) || 0);
      const ms = tr.exit_time ? new Date(tr.exit_time).getTime() : nowMs;
      if (ms >= cutoff) pts.push({ t: ms, y: running });
    }
    const liveEq = computeAccountEquity().equity;
    pts.push({ t: nowMs, y: liveEq });

    const W = 320, H = 148, padL = 44, padR = 12, padT = 14, padB = 22;
    const ys = pts.map(p => p.y).concat([start]);
    let minY = Math.min(...ys), maxY = Math.max(...ys);
    if (maxY - minY < 10) { minY -= 8; maxY += 8; }
    const xOf = (i) => padL + (i / Math.max(1, pts.length - 1)) * (W - padL - padR);
    const yOf = (y) => padT + (1 - (y - minY) / (maxY - minY)) * (H - padT - padB);

    const lineD = pts.map((p, i) => (i === 0 ? "M" : "L") + xOf(i).toFixed(1) + "," + yOf(p.y).toFixed(1)).join(" ");
    const areaD = lineD + " L" + xOf(pts.length - 1).toFixed(1) + "," + (H - padB) + " L" + padL + "," + (H - padB) + " Z";
    const baseY = yOf(start);
    const strokeCol = liveEq >= start ? "#10b981" : "#f43f5e";

    wrap.innerHTML =
      '<svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" height="100%" preserveAspectRatio="none">' +
        '<defs><linearGradient id="eqGrad" x1="0" y1="0" x2="0" y2="1">' +
          '<stop offset="0%" stop-color="' + strokeCol + '" stop-opacity="0.28"/>' +
          '<stop offset="100%" stop-color="' + strokeCol + '" stop-opacity="0.0"/>' +
        '</linearGradient></defs>' +
        '<line x1="' + padL + '" y1="' + baseY.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + baseY.toFixed(1) + '" stroke="#475569" stroke-dasharray="3,3" stroke-width="1"/>' +
        '<text x="4" y="' + (padT + 8) + '" fill="#64748b" font-size="9.5" font-family="JetBrains Mono">$' + maxY.toFixed(0) + '</text>' +
        '<text x="4" y="' + (H - padB) + '" fill="#64748b" font-size="9.5" font-family="JetBrains Mono">$' + minY.toFixed(0) + '</text>' +
        '<text x="' + (padL + 4) + '" y="' + (baseY - 4).toFixed(1) + '" fill="#94a3b8" font-size="9" font-family="JetBrains Mono">Start $' + start.toFixed(0) + '</text>' +
        '<path d="' + areaD + '" fill="url(#eqGrad)"/>' +
        '<path d="' + lineD + '" fill="none" stroke="' + strokeCol + '" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>' +
        '<circle cx="' + xOf(pts.length - 1).toFixed(1) + '" cy="' + yOf(liveEq).toFixed(1) + '" r="3.5" fill="' + strokeCol + '"/>' +
        '<text x="' + (W - padR) + '" y="' + (H - 5) + '" text-anchor="end" fill="#94a3b8" font-size="9.5" font-family="JetBrains Mono">Now: ' + fmtMoney(liveEq, false) + '</text>' +
      '</svg>';
  }

  // --- Render: Open / Closed / TX History ---
  function renderTrades() {
    const bs = state.botState;
    const body = $("trades-body");
    if (!bs) return;
    const opens = bs.open_positions || [];
    const closed = bs.closed_trades || [];
    const txs = bs.recent_executions || [];
    $("cnt-open").textContent = opens.length;
    $("cnt-closed").textContent = closed.length;
    $("cnt-tx").textContent = txs.length;

    if (state.tradesTab === "open") {
      if (!opens.length) {
        body.innerHTML = '<div class="empty-box"><strong>0 open positions</strong> — Full-auto scanner is running every 60s, enforcing all 8 hard safety checks + Risk ≤4/10 + verified 1m structure before a dynamic entry (Core $45–$75 / High-Risk $20–$35, scaled by live expectancy &amp; liquidity).</div>';
        return;
      }
      body.innerHTML = opens.map(p => {
        const px = getLivePrice(p.mint, p.current_price_usd);
        const entry = num(p.entry_price_usd) || 0;
        const tokens = num(p.tokens_held) || 0;
        const cost = num(p.cost_basis_usd) || 0;
        const unreal = (px != null && tokens > 0) ? (px * tokens - cost) : (num(p.unrealized_pnl_usd) || 0);
        const pct = (px != null && entry > 0) ? ((px - entry) / entry) * 100 : (num(p.unrealized_pnl_pct) || 0);
        const prog = Math.max(0, Math.min(100, ((pct + 20) / 55) * 100)); // Stop to TP1
        const flash = getFlashClass(p.mint);
        const sel = state.selectedMint === p.mint ? " selected" : "";
        return '<div class="trade-row' + sel + '" data-open-id="' + p.id + '" data-mint="' + esc(p.mint) + '">' +
          '<div><div class="tr-sym">#' + esc(p.id) + ' ' + esc(p.symbol) + '</div><div class="tr-sub mono">Entry ' + fmtPrice(entry) + ' · ' + fmtAge(p.age_minutes) + '</div></div>' +
          '<div><div class="mono ' + flash + '">' + fmtPrice(px) + '</div><div class="tr-sub mono">Cost ' + fmtMoney(cost, false) + '</div></div>' +
          '<div><div class="mono ' + clsSign(unreal) + ' ' + flash + '">' + fmtMoney(unreal, true) + ' (' + fmtPct(pct, 1) + ')</div>' +
          '<div class="ladder-mini" title="Progress from Stop to TP1"><div class="ladder-mini-fill" style="width:' + prog.toFixed(0) + '%"></div></div></div>' +
          '<div><span class="badge badge-accent">Ladder →</span></div>' +
        '</div>';
      }).join("");
      body.querySelectorAll("[data-open-id]").forEach(el => {
        el.addEventListener("click", () => selectCoin(el.dataset.mint));
      });
    } else if (state.tradesTab === "closed") {
      if (!closed.length) {
        body.innerHTML = '<div class="empty-box">No closed trades yet on this fresh $400.00 bankroll.</div>';
        return;
      }
      body.innerHTML = closed.slice(0, 25).map(t => {
        const pnl = num(t.realized_pnl_usd) || 0;
        const pct = num(t.realized_pnl_pct) || 0;
        const sel = state.selectedMint === t.mint ? " selected" : "";
        return '<div class="trade-row' + sel + '" data-closed-id="' + t.id + '" data-mint="' + esc(t.mint || "") + '">' +
          '<div><div class="tr-sym">#' + esc(t.id) + ' ' + esc(t.symbol) + '</div><div class="tr-sub">' + esc(scrub(t.exit_reason || "Closed")) + '</div></div>' +
          '<div class="mono">' + fmtPrice(t.entry_price_usd) + ' → ' + fmtPrice(t.exit_price_usd) + '</div>' +
          '<div class="mono ' + clsSign(pnl) + '">' + fmtMoney(pnl, true) + ' (' + fmtPct(pct, 1) + ')</div>' +
          '<div><span class="badge">Detail →</span></div>' +
        '</div>';
      }).join("");
      body.querySelectorAll("[data-closed-id]").forEach(el => {
        el.addEventListener("click", () => selectCoin(el.dataset.mint));
      });
    } else {
      if (!txs.length) {
        body.innerHTML = '<div class="empty-box">No executions recorded yet on this fresh $400.00 bankroll.</div>';
        return;
      }
      body.innerHTML = txs.slice(0, 30).map(tx => {
        const side = String(tx.side || "").toUpperCase();
        return '<div class="trade-row">' +
          '<div><span class="badge ' + (side === "BUY" ? "badge-pos" : "badge-neg") + '">' + esc(side) + '</span> <strong style="margin-left:6px">' + esc(tx.symbol || shortMint(tx.mint)) + '</strong></div>' +
          '<div class="mono">' + fmtMoney(tx.amount_usd, false) + '</div>' +
          '<div class="mono">' + fmtPrice(tx.price_usd) + '</div>' +
          '<div class="tr-sub">' + esc(scrub(tx.reason || "")) + '</div>' +
        '</div>';
      }).join("");
    }
  }

  // --- Render: Multi-Feed Intelligence Hub ---
  function renderFeed() {
    const bs = state.botState;
    const body = $("feed-body");
    const fltBar = $("decision-filters");
    if (!bs) return;

    const decisions = bs.recent_decisions || [];
    const radar = bs.radar || bs.scanner_watchlist || [];
    const pfRows = bs.pumpfun_radar || [];
    const wallets = bs.tracked_wallets || [];

    $("cnt-decisions").textContent = decisions.length;
    $("cnt-radar").textContent = radar.length;
    $("cnt-pumpfun").textContent = pfRows.length;
    $("cnt-smart").textContent = wallets.length;

    fltBar.classList.toggle("hidden", state.feedTab !== "decisions");

    if (state.feedTab === "decisions") {
      const list = decisions.filter(d => {
        if (state.decFilter === "passed") return Boolean(d.hard_checks_passed);
        if (state.decFilter === "shortlisted") return Boolean(d.shortlisted);
        if (state.decFilter === "skipped") return !d.hard_checks_passed;
        return true;
      });
      if (!list.length) {
        body.innerHTML = '<div class="empty-box">No evaluated coins match this filter yet.</div>';
        return;
      }
      body.innerHTML = list.map(d => {
        const pair = state.dexPairs.get(d.mint);
        const livePx = pair ? num(pair.priceUsd) : null;
        const chg5 = pair ? num(pair.priceChange && pair.priceChange.m5) : num(d.price_change_5m);
        const flash = getFlashClass(d.mint);
        const hc = d.hard_checks || {};
        const pills = [
          ["Liq", hc.liquidity],
          ["Age", hc.age_minutes],
          ["Mint", hc.mint_auth_revoked],
          ["Frz", hc.freeze_auth_revoked],
          ["Top10", hc.top10_pct],
          ["MaxW", hc.largest_non_pool_holder_pct],
          ["1m", hc.verified_candles],
          ["Flow", hc.not_dead_flow],
        ].map(([lbl, st]) => {
          const s = String(st || "").toUpperCase();
          const c = s === "PASS" ? "chk-pass" : s === "FAIL" ? "chk-fail" : "chk-unk";
          return '<span class="chk-pill ' + c + '">' + lbl + (s === "PASS" ? " ✓" : s === "FAIL" ? " ✕" : " ?") + '</span>';
        }).join("");

        const riskBadge = d.risk_score_10 != null
          ? '<span class="badge ' + (d.risk_score_10 <= 2 ? "badge-pos" : d.risk_score_10 <= 4 ? "badge-accent" : "badge-neg") + ' mono">Risk ' + d.risk_score_10 + '/10</span>'
          : '';
        const verdictBadge = d.shortlisted
          ? '<span class="badge badge-pos">SHORTLISTED</span>'
          : d.hard_checks_passed
            ? '<span class="badge badge-accent">PASSED SAFETY</span>'
            : '<span class="badge">SKIPPED</span>';

        const tone = wtdTone(d.what_to_do);
        const sel = state.selectedMint === d.mint ? " selected" : "";

        return '<div class="dec-card' + sel + '" data-select-mint="' + esc(d.mint) + '">' +
          '<div class="dec-top">' +
            '<div class="dec-left"><span class="dec-sym">' + esc(d.symbol) + '</span>' + verdictBadge + riskBadge +
              '<span class="muted-tag">' + esc(scrub(d.skip_label || "")) + '</span></div>' +
            '<div class="dec-right mono">' +
              (livePx != null ? '<span class="' + flash + '">' + fmtPrice(livePx) + '</span>' : '') +
              '<span class="' + clsSign(chg5) + ' ' + flash + '">' + fmtPct(chg5, 1) + ' 5m</span>' +
              '<span class="muted-tag">' + esc(d.time_pt ? d.time_pt.replace(/^.*202ds+/, "") : "") + '</span>' +
            '</div>' +
          '</div>' +
          '<div class="dec-meta mono">' +
            '<span>Liq ' + fmtUsd(d.liquidity_usd, false) + '</span>' +
            '<span>Age ' + fmtAge(d.age_minutes) + '</span>' +
            '<span>5m Vol ' + fmtUsd(d.volume_5m, false) + '</span>' +
            '<span>Top-10 ' + (d.top10_pct != null ? d.top10_pct + "%" : "—") + '</span>' +
            '<span>MaxW ' + (d.largest_non_pool_holder_pct != null ? d.largest_non_pool_holder_pct + "%" : "—") + '</span>' +
            '<span>1m Bars ' + (d.candles_1m_count || 0) + '</span>' +
          '</div>' +
          '<div class="pill-matrix">' + pills + '</div>' +
          '<div class="wtd-line ' + tone + '"><strong>What to do:</strong> ' + esc(scrub(d.what_to_do)) + '</div>' +
        '</div>';
      }).join("");
    } else if (state.feedTab === "radar") {
      if (!radar.length) {
        body.innerHTML = '<div class="empty-box">No active Clean Radar rows right now.</div>';
        return;
      }
      const cMap = bs.candles_by_mint || {};
      body.innerHTML = radar.map(r => {
        const pair = state.dexPairs.get(r.mint);
        const px = getLivePrice(r.mint, r.price_usd);
        const chg5 = pair ? num(pair.priceChange && pair.priceChange.m5) : num(r.price_change_5m);
        const flash = getFlashClass(r.mint);
        const sel = state.selectedMint === r.mint ? " selected" : "";
        const spark = miniSparkSvg(cMap[r.mint] && cMap[r.mint].candles);
        return '<div class="dec-card' + sel + '" data-select-mint="' + esc(r.mint) + '">' +
          '<div class="dec-top">' +
            '<div class="dec-left"><span class="dec-sym">' + esc(r.symbol) + '</span>' +
              (r.risk_score_10 != null ? '<span class="badge badge-accent mono">Risk ' + r.risk_score_10 + '/10</span>' : '') +
              (r.mint_auth_revoked ? '<span class="chk-pill chk-pass">Mint ✓</span>' : '') +
              (r.freeze_auth_revoked ? '<span class="chk-pill chk-pass">Frz ✓</span>' : '') +
            '</div>' +
            '<div class="dec-right mono">' + spark +
              '<span class="' + flash + '">' + fmtPrice(px) + '</span>' +
              '<span class="' + clsSign(chg5) + ' ' + flash + '">' + fmtPct(chg5, 1) + '</span>' +
            '</div>' +
          '</div>' +
          '<div class="dec-meta mono">' +
            '<span>Liq ' + fmtUsd(r.liquidity_usd, false) + '</span>' +
            '<span>MCap ' + fmtUsd(r.mcap_usd, false) + '</span>' +
            '<span>5m Vol ' + fmtUsd(r.volume_5m, false) + '</span>' +
            '<span>Top-10 ' + (r.top10_pct != null ? Number(r.top10_pct).toFixed(1) + "%" : "—") + '</span>' +
            '<span>Holders ' + ((r.top_holders && r.top_holders.length) ? r.top_holders.length + " wallets" : "cached") + '</span>' +
          '</div>' +
        '</div>';
      }).join("");
    } else if (state.feedTab === "pumpfun") {
      const banner = '<div class="info-callout"><strong>Live Pump.fun Feed &amp; Vetting:</strong> Real-time active Pump.fun movers with live Dev %, Top-10 %, Bundler %, Sniper %, Swaps &amp; Volume used directly in coin vetting. Auto-entries run on graduated pools in <strong>High-Risk</strong> ($8K+ liq fresh launches) and <strong>Core</strong> ($15K+ liq, 30m+) velocity baskets.</div>';
      if (!pfRows.length) {
        body.innerHTML = banner + '<div class="empty-box">No live Pump.fun board rows cached yet.</div>';
        return;
      }
      body.innerHTML = banner + pfRows.map(p => {
        const gp = num(p.graduation_progress_pct) || 0;
        const sel = state.selectedMint === p.mint ? " selected" : "";
        return '<div class="pf-card' + sel + '" data-select-mint="' + esc(p.mint) + '">' +
          '<div class="dec-top">' +
            '<div class="dec-left"><span class="dec-sym">' + esc(p.symbol) + '</span>' +
              (p.complete ? '<span class="badge badge-pos">GRADUATED</span>' : '<span class="badge badge-warn">PRE-GRAD</span>') +
              (p.narrative ? '<span class="badge badge-accent">' + esc(p.narrative) + '</span>' : '') +
            '</div>' +
            '<div class="dec-right mono"><span>MCap ' + fmtUsd(p.mcap_usd, false) + '</span>' +
              (p.volume_24h_usd != null ? '<span>Vol ' + fmtUsd(p.volume_24h_usd, false) + '</span>' : '') +
              (p.swaps != null ? '<span>' + p.swaps + ' swaps</span>' : '') +
              '<a class="ext-link" href="' + esc(p.url) + '" target="_blank" rel="noopener" onclick="event.stopPropagation()">Pump.fun ↗</a>' +
            '</div>' +
          '</div>' +
          '<div class="grad-bar-wrap">' +
            '<div class="grad-bar-top"><span>Graduation Progress</span><strong class="mono">' + gp.toFixed(1) + '%</strong></div>' +
            '<div class="grad-track"><div class="grad-fill" style="width:' + Math.min(100, gp) + '%"></div></div>' +
          '</div>' +
          '<div class="pf-metrics mono">' +
            '<div class="pf-m"><span>Dev %</span><strong>' + (p.dev_pct != null ? p.dev_pct + "%" : "—") + '</strong></div>' +
            '<div class="pf-m"><span>Top-10 %</span><strong>' + (p.top10_pct != null ? p.top10_pct + "%" : "—") + '</strong></div>' +
            '<div class="pf-m"><span>Bundler %</span><strong>' + (p.bundler_pct != null ? p.bundler_pct + "%" : "—") + '</strong></div>' +
            '<div class="pf-m"><span>Sniper %</span><strong>' + (p.sniper_pct != null ? p.sniper_pct + "%" : "—") + '</strong></div>' +
          '</div>' +
          '<div class="wtd-line wait" style="margin-top:7px">' + esc(scrub(p.why_tracked)) + '</div>' +
        '</div>';
      }).join("");
    } else {
      const banner = '<div class="info-callout"><strong>Smart Money Rule:</strong> Tracked skilled wallets act as high-conviction confirmation <em>only</em> when a coin also passes all 8 hard safety checks (Risk ≤4/10). Never copy-buy blindly if safety fails.</div>';
      const smHits = bs.smart_money_feed || [];
      body.innerHTML = banner + wallets.map(w => {
        const winners = Array.isArray(w.tracked_winner_tokens) ? w.tracked_winner_tokens.slice(0, 6).join(", ") : "—";
        return '<div class="sm-card">' +
          '<div class="dec-top">' +
            '<div class="dec-left"><span class="dec-sym">' + esc(w.label) + '</span>' +
              '<span class="badge badge-pos mono">' + (w.wins || 0) + ' Wins</span>' +
              (w.win_rate_pct != null ? '<span class="badge badge-accent mono">' + w.win_rate_pct + '% WR</span>' : '') +
              (w.net_realized_sol != null ? '<span class="badge mono">' + w.net_realized_sol + ' SOL</span>' : '') +
            '</div>' +
            '<a class="ext-link" href="' + esc(w.url) + '" target="_blank" rel="noopener">Solscan ↗</a>' +
          '</div>' +
          '<div class="sm-guide"><strong>Why tracked:</strong> ' + esc(w.why_tracked || "Verified repeat winner wallet.") + '</div>' +
          '<div class="sm-guide"><strong>How to use:</strong> ' + esc(w.how_to_use || "Treat as confirmation on safety-verified setups.") + '</div>' +
          '<div class="dec-meta mono"><span>Past Winners: ' + esc(winners) + '</span></div>' +
        '</div>';
      }).join("") +
      (smHits.length ? '<div class="sub-kicker" style="margin-top:6px">Recent Tracked Wallet Token Overlaps</div>' +
        smHits.slice(0, 8).map(h =>
          '<div class="dec-card" data-select-mint="' + esc(h.mint || "") + '">' +
            '<div class="dec-top"><strong>' + esc(h.symbol || "--") + '</strong><span class="muted-tag">' + esc(h.wallet_label || "") + ' · ' + esc(h.action || "WATCH") + '</span></div>' +
          '</div>'
        ).join("") : "");
    }

    body.querySelectorAll("[data-select-mint]").forEach(el => {
      el.addEventListener("click", () => selectCoin(el.dataset.selectMint));
    });
  }

  function miniSparkSvg(candles) {
    if (!Array.isArray(candles) || candles.length < 3) return "";
    const closes = candles.map(c => num(c[4])).filter(v => v != null);
    if (closes.length < 3) return "";
    const mn = Math.min(...closes), mx = Math.max(...closes);
    const span = mx - mn || 1;
    const W = 54, H = 18;
    const pts = closes.map((v, i) => ((i / (closes.length - 1)) * W).toFixed(1) + "," + (H - ((v - mn) / span) * (H - 4) - 2).toFixed(1)).join(" ");
    const col = closes[closes.length - 1] >= closes[0] ? "#10b981" : "#f43f5e";
    return '<svg width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '"><polyline fill="none" stroke="' + col + '" stroke-width="1.5" points="' + pts + '"/></svg>';
  }

  // --- Render: Deep Selected-Coin Command Inspector ---
  function findCoinData(mint) {
    const bs = state.botState || {};
    const dec = (bs.recent_decisions || []).find(x => x.mint === mint) || null;
    const rad = (bs.radar || bs.scanner_watchlist || []).find(x => x.mint === mint) || null;
    const pf = (bs.pumpfun_radar || []).find(x => x.mint === mint) || null;
    const open = (bs.open_positions || []).find(x => x.mint === mint) || null;
    const pair = state.dexPairs.get(mint) || null;
    const candlesObj = (bs.candles_by_mint || {})[mint] || null;
    const closed = (bs.closed_trades || []).find(x => x.mint === mint) || null;
    const holders = (bs.holders_by_mint || {})[mint] || (rad && rad.top_holders) || [];
    const social = (bs.social_by_mint || {})[mint] || null;
    return { dec, rad, pf, open, closed, pair, candlesObj, holders, social };
  }

  function renderInspector() {
    const mint = state.selectedMint;
    if (!mint || !state.botState) return;
    const { dec, rad, pf, open, closed, pair, candlesObj, holders, social } = findCoinData(mint);

    const sym = (open && open.symbol) || (dec && dec.symbol) || (rad && rad.symbol) || (pf && pf.symbol) || (pair && pair.baseToken && pair.baseToken.symbol) || shortMint(mint);
    const dex = (dec && dec.dex) || (rad && rad.dex) || (pair && pair.dexId) || (pf ? "pumpfun" : "solana");
    const px = getLivePrice(mint, (open && open.current_price_usd) || (rad && rad.price_usd));
    const chg5 = pair ? num(pair.priceChange && pair.priceChange.m5) : num(dec ? dec.price_change_5m : rad && rad.price_change_5m);
    const liq = (pair && num(pair.liquidity && pair.liquidity.usd)) ?? (dec && num(dec.liquidity_usd)) ?? (rad && num(rad.liquidity_usd)) ?? (pf && num(pf.liquidity_usd));
    const mcap = (pair && num(pair.marketCap || pair.fdv)) ?? (dec && num(dec.mcap_usd)) ?? (rad && num(rad.mcap_usd)) ?? (pf && num(pf.mcap_usd));
    const age = (dec && num(dec.age_minutes)) ?? (rad && rad.token_age_sec != null ? rad.token_age_sec / 60 : null);
    const flash = getFlashClass(mint);

    $("insp-symbol").textContent = sym;
    $("insp-dex").textContent = String(dex).toUpperCase();
    const copyBtn = $("insp-copy-mint");
    copyBtn.textContent = shortMint(mint) + " ⧉";
    copyBtn.onclick = () => {
      if (navigator.clipboard) navigator.clipboard.writeText(mint).catch(() => {});
      copyBtn.textContent = "Copied ✓";
      setTimeout(() => { copyBtn.textContent = shortMint(mint) + " ⧉"; }, 1200);
    };

    const pxEl = $("insp-price");
    pxEl.textContent = fmtPrice(px);
    pxEl.className = "insp-price mono " + flash;
    const chgEl = $("insp-chg5");
    chgEl.textContent = fmtPct(chg5, 1) + " (5m)";
    chgEl.className = "insp-chg mono " + clsSign(chg5) + " " + flash;
    $("insp-sub-metrics").textContent = "Liq " + fmtUsd(liq, false) + " · MCap " + fmtUsd(mcap, false) + " · Age " + fmtAge(age);

    $("insp-links").innerHTML =
      '<a class="ext-link" href="https://dexscreener.com/' + esc(chainFor(mint)) + '/' + esc(mint) + '" target="_blank" rel="noopener">DexScreener ↗</a>' +
      '<a class="ext-link" href="https://v2.bubblemaps.io/map?chain=solana&address=' + esc(mint) + '" target="_blank" rel="noopener">Bubblemaps ↗</a>' +
      '<a class="ext-link" href="https://pump.fun/coin/' + esc(mint) + (chainFor(mint) !== "solana" ? "?chain=" + esc(chainFor(mint)) : "") + '" target="_blank" rel="noopener">Pump.fun ↗</a>';

    // Risk Gauge (0-10)
    const risk = dec && dec.risk_score_10 != null ? dec.risk_score_10 : (rad && rad.risk_score_10 != null ? rad.risk_score_10 : null);
    $("insp-risk-score").textContent = risk != null ? (risk + " / 10 " + (risk <= 2 ? "(Low)" : risk <= 4 ? "(Qualified)" : "(Elevated)")) : "Unscored / Failed Gate";
    let segHtml = "";
    for (let i = 1; i <= 10; i++) {
      let cls = "rm-seg";
      if (risk != null && i <= risk) cls += risk <= 2 ? " on-low" : risk <= 4 ? " on-mid" : " on-high";
      segHtml += '<span class="' + cls + '"></span>';
    }
    $("insp-risk-segments").innerHTML = segHtml;
    const reasons = (dec && dec.risk_reasons) || (rad && rad.risk_reasons) || [];
    $("insp-risk-reasons").innerHTML = reasons.length
      ? reasons.map(r => '<span class="rm-chip">' + esc(scrub(r)) + '</span>').join("")
      : '<span class="rm-chip">Risk breakdown runs after all 8 hard safety checks pass</span>';

    // Action Banner ("What To Do")
    const wtd = (dec && dec.what_to_do) || (pf && pf.why_tracked) || "Monitoring live structure and on-chain safety before considering entry.";
    const ab = $("insp-action-banner");
    ab.className = "action-banner " + wtdTone(wtd);
    $("insp-action-text").textContent = scrub(wtd);

    // 8-Check Hard Safety Gate
    const hc = (dec && dec.hard_checks) || {};
    const checkDefs = [
      ["Liq ≥$15K", hc.liquidity],
      ["Age (Core 30m–7d / High-Risk fresh)", hc.age_minutes],
      ["Mint Off", hc.mint_auth_revoked || (rad && rad.mint_auth_revoked === true ? "PASS" : rad && rad.mint_auth_revoked === false ? "FAIL" : "")],
      ["Frz Off", hc.freeze_auth_revoked || (rad && rad.freeze_auth_revoked === true ? "PASS" : rad && rad.freeze_auth_revoked === false ? "FAIL" : "")],
      ["Top10 ≤40%", hc.top10_pct],
      ["MaxW ≤10%", hc.largest_non_pool_holder_pct],
      ["1m Candles", hc.verified_candles || (candlesObj ? "PASS" : "")],
      ["Flow OK", hc.not_dead_flow],
    ];
    let passCnt = 0;
    $("insp-checks-grid").innerHTML = checkDefs.map(([lbl, st]) => {
      const s = String(st || "").toUpperCase();
      if (s === "PASS") passCnt++;
      const c = s === "PASS" ? "pass" : s === "FAIL" ? "fail" : "";
      const b = s === "PASS" ? '<b class="pos">PASS</b>' : s === "FAIL" ? '<b class="neg">FAIL</b>' : '<b class="muted-tag">—</b>';
      return '<div class="chk-tile ' + c + '"><span>' + lbl + '</span>' + b + '</div>';
    }).join("");
    $("insp-gate-summary").textContent = passCnt + " / 8 PASS";

    renderPositionPanel(open, closed, mint);

    // Live DexScreener TradingView chart (iframe src only changes when coin/toggle changes)
    renderTvChart(mint, pair);

    // Real Per-Wallet Interactive SVG Holder Bubble Map
    renderHolderBubbleMap(holders, dec || open || closed, rad || open || closed);

    // Live Pump.fun activity + social discourse
    renderSocialPanel(mint, social, pf, pair);

    // 5m Buy vs Sell Flow + Multi-Timeframe Strip
    renderFlowAndMtf(pair, dec, rad);
  }

  // --- Live DexScreener TradingView embed (main chart slot) ---
  // Pair address is locked per mint on first resolution so background 5s/15s polls never change the URL.
  function lockedPairFor(mint, pair) {
    if (state.chartPairByMint.has(mint)) return state.chartPairByMint.get(mint);
    const pa = (pair && pair.pairAddress) || ((state.dexPairs.get(mint) || {}).pairAddress) || null;
    // Lock the first identifier actually shown (pair if known, else mint) so later polls never swap the URL.
    state.chartPairByMint.set(mint, pa || mint);
    return pa || mint;
  }

  function chainFor(mint) {
    const dp = state.dexPairs.get(mint);
    if (dp && dp.chainId) return dp.chainId;
    return (mint && String(mint).startsWith("0x")) ? "ink" : "solana";
  }

  function tvChartSrc(mint, pair) {
    const target = lockedPairFor(mint, pair) || mint;
    return "https://dexscreener.com/" + encodeURIComponent(chainFor(mint)) + "/" + encodeURIComponent(target) +
      "?embed=1&loadChartSettings=0&trades=" + (state.showTrades ? 1 : 0) +
      "&tabs=0&info=0&chartLeftToolbar=1&chartTheme=dark&theme=dark&chartStyle=1&chartType=" + state.chartType +
      "&interval=5";
  }

  function renderTvChart(mint, pair) {
    const frame = $("tv-chart-frame");
    if (!frame) return;
    const src = tvChartSrc(mint, pair);
    // ANTI-RELOAD: only touch iframe.src when the computed URL actually differs.
    if (state.lastChartSrc !== src) {
      state.lastChartSrc = src;
      frame.src = src;
      frame.dataset.mint = mint;
    }
    const link = $("tv-dex-link");
    if (link) link.href = "https://dexscreener.com/" + encodeURIComponent(chainFor(mint)) + "/" + encodeURIComponent(lockedPairFor(mint, pair) || mint);
    document.querySelectorAll("[data-chart-type]").forEach(b => b.classList.toggle("active", b.dataset.chartType === state.chartType));
    document.querySelectorAll("[data-chart-trades]").forEach(b => b.classList.toggle("active", (b.dataset.chartTrades === "1") === state.showTrades));
    renderExternalLiveView(mint, pair);
  }

  // --- External Live Views: only sources whose servers allow embedding ---
  const EXT_SOURCES = [
    { key: "birdeye", label: "Birdeye TV", url: (mint) => "https://embed.birdeye.so/tv-widget/" + encodeURIComponent(mint) + "?chain=solana&viewMode=pair&chartInterval=5&chartType=Candle&theme=dark", open: (mint) => "https://birdeye.so/token/" + encodeURIComponent(mint) + "?chain=solana" },
    { key: "gecko", label: "GeckoTerminal", url: (mint, pa) => "https://www.geckoterminal.com/solana/pools/" + encodeURIComponent(pa || mint) + "?embed=1&info=1&swaps=1&grayscale=0&light_chart=0", open: (mint, pa) => "https://www.geckoterminal.com/solana/pools/" + encodeURIComponent(pa || mint) },
    { key: "rugcheck", label: "RugCheck", url: (mint) => "https://rugcheck.xyz/tokens/" + encodeURIComponent(mint), open: (mint) => "https://rugcheck.xyz/tokens/" + encodeURIComponent(mint) },
  ];

  function renderExternalLiveView(mint, pair) {
    const tabs = $("ext-live-tabs");
    const frame = $("ext-live-frame");
    if (!tabs || !frame) return;
    const pa = lockedPairFor(mint, pair);
    if (!tabs.childElementCount) {
      tabs.innerHTML = EXT_SOURCES.map(s => '<button class="tf-pill" data-ext-src="' + s.key + '" type="button">' + s.label + '</button>').join("");
      tabs.querySelectorAll("[data-ext-src]").forEach(b => b.addEventListener("click", () => {
        state.extSrc = b.dataset.extSrc;
        if (state.selectedMint) renderInspector();
      }));
      const blocked = $("ext-live-blocked");
      if (blocked) blocked.innerHTML = 'Blocked from embedding by the site itself (open directly): ' +
        '<a class="ext-link" data-blk="pump" target="_blank" rel="noopener">Pump.fun ↗</a> · ' +
        '<a class="ext-link" data-blk="gmgn" target="_blank" rel="noopener">GMGN ↗</a> · ' +
        '<a class="ext-link" data-blk="bubble" target="_blank" rel="noopener">Bubblemaps ↗</a>';
    }
    const src = EXT_SOURCES.find(s => s.key === state.extSrc) || EXT_SOURCES[0];
    tabs.querySelectorAll("[data-ext-src]").forEach(b => b.classList.toggle("active", b.dataset.extSrc === src.key));
    const url = src.url(mint, pa);
    if (state.lastExtSrc !== url) {
      state.lastExtSrc = url;
      frame.src = url;
      frame.dataset.mint = mint;
    }
    const link = $("ext-live-link");
    if (link) link.href = src.open(mint, pa);
    const setBlk = (k, href) => { const el = document.querySelector('[data-blk="' + k + '"]'); if (el) el.href = href; };
    setBlk("pump", "https://pump.fun/coin/" + encodeURIComponent(mint));
    setBlk("gmgn", "https://gmgn.ai/sol/token/" + encodeURIComponent(mint));
    setBlk("bubble", "https://v2.bubblemaps.io/map?chain=solana&address=" + encodeURIComponent(mint));
    const t = $("ext-live-title");
    if (t) t.textContent = "External Live Views · " + src.label;
  }

  function renderHolderBubbleMap(holders, dec, rad) {
    const wrap = $("bubble-map-wrap");
    const hud = $("bubble-hud");
    const takeaway = $("holder-takeaway");

    const top10 = (dec && num(dec.top10_pct)) ?? (rad && num(rad.top10_pct));
    const maxW = (dec && num(dec.largest_non_pool_holder_pct)) ?? (rad && num(rad.largest_non_pool_holder_pct));
    const devP = rad && num(rad.dev_pct);

    let nodes = [];
    if (Array.isArray(holders) && holders.length) {
      nodes = holders.slice(0, 15).map(h => ({
        a: h.a || shortMint(h.full),
        full: h.full || "",
        p: num(h.p) || 0.5,
        r: h.r || "holder",
      }));
    } else if (top10 != null) {
      // Clean fallback proportional visual when per-wallet list hasn't refreshed yet
      if (devP != null && devP > 0) nodes.push({ a: "Dev", full: "", p: devP, r: "dev" });
      if (maxW != null && maxW > 0) nodes.push({ a: "MaxW", full: "", p: maxW, r: "top10" });
      const rem = Math.max(0, top10 - (maxW || 0));
      const chunks = [0.24, 0.19, 0.16, 0.14, 0.11, 0.09, 0.07];
      chunks.forEach((f, i) => {
        if (rem * f > 0.2) nodes.push({ a: "W" + (i + 2), full: "", p: +(rem * f).toFixed(1), r: "top10" });
      });
      const rest = Math.max(5, 100 - top10);
      nodes.push({ a: "Rest", full: "", p: +Math.min(28, rest / 3).toFixed(1), r: "holder" });
    }

    if (!nodes.length) {
      hud.textContent = "On-chain holder data not scanned for this coin yet";
      wrap.innerHTML = '<div style="height:100%;display:grid;place-items:center;color:#64748b;font-size:12px;">Select a safety-scanned coin to view its live wallet bubble cluster.</div>';
      takeaway.textContent = "Holder concentration unverified (UNKNOWN = FAIL — bot blocks auto-entry).";
      return;
    }

    // Deterministic spiral placement with collision separation
    const W = 460, H = 210, cx = W / 2, cy = H / 2;
    const maxP = Math.max(...nodes.map(n => n.p), 5);
    const placed = [];
    nodes.forEach((nd, i) => {
      const r = Math.max(13, Math.min(34, 11 + Math.sqrt(nd.p / maxP) * 23));
      let x = cx, y = cy;
      if (i > 0) {
        for (let step = 0; step < 260; step++) {
          const ang = step * 0.52 + i * 1.3;
          const dist = 10 + step * 1.15;
          const tx = cx + Math.cos(ang) * dist * 1.45;
          const ty = cy + Math.sin(ang) * dist * 0.72;
          if (tx - r < 8 || tx + r > W - 8 || ty - r < 8 || ty + r > H - 8) continue;
          const hit = placed.some(o => Math.hypot(o.x - tx, o.y - ty) < (o.r + r + 4));
          if (!hit) { x = tx; y = ty; break; }
        }
      }
      placed.push({ ...nd, x, y, r });
    });

    const roleColor = {
      dev: { fill: "rgba(245,158,11,0.28)", stroke: "#f59e0b", txt: "#fde68a" },
      top10: { fill: "rgba(56,189,248,0.22)", stroke: "#38bdf8", txt: "#e0f2fe" },
      pool: { fill: "rgba(167,139,250,0.24)", stroke: "#a78bfa", txt: "#ede9fe" },
      holder: { fill: "rgba(16,185,129,0.20)", stroke: "#10b981", txt: "#d1fae5" },
    };

    // Subtle cluster links between top10 whales
    let lines = "";
    const topNodes = placed.filter(p => p.r === "top10" || p.r === "dev");
    for (let i = 1; i < Math.min(topNodes.length, 6); i++) {
      lines += '<line x1="' + topNodes[0].x.toFixed(1) + '" y1="' + topNodes[0].y.toFixed(1) + '" x2="' + topNodes[i].x.toFixed(1) + '" y2="' + topNodes[i].y.toFixed(1) + '" stroke="rgba(56,189,248,0.14)" stroke-dasharray="3,3"/>';
    }

    const circles = placed.map((p, idx) => {
      const c = roleColor[p.r] || roleColor.holder;
      return '<g class="b-node" data-bidx="' + idx + '" style="cursor:pointer">' +
        '<circle cx="' + p.x.toFixed(1) + '" cy="' + p.y.toFixed(1) + '" r="' + p.r.toFixed(1) + '" fill="' + c.fill + '" stroke="' + c.stroke + '" stroke-width="1.5"/>' +
        '<text x="' + p.x.toFixed(1) + '" y="' + (p.y + 3).toFixed(1) + '" text-anchor="middle" fill="' + c.txt + '" font-size="' + (p.r >= 22 ? 10 : 8.5) + '" font-weight="700" font-family="JetBrains Mono">' + p.p.toFixed(1) + '%</text>' +
      '</g>';
    }).join("");

    wrap.innerHTML = '<svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" height="100%">' + lines + circles + '</svg>';
    hud.textContent = (Array.isArray(holders) && holders.length ? ("Live on-chain top " + placed.length + " wallets · ") : "Summary cluster · ") + "Hover bubble for wallet details";

    wrap.querySelectorAll(".b-node").forEach(el => {
      const p = placed[Number(el.dataset.bidx)];
      el.addEventListener("mouseenter", () => {
        hud.textContent = p.r.toUpperCase() + " · " + p.a + " · " + p.p.toFixed(2) + "% supply" + (p.full ? " (click for Solscan)" : "");
      });
      el.addEventListener("click", () => {
        if (p.full) window.open("https://solscan.io/account/" + encodeURIComponent(p.full), "_blank", "noopener");
      });
    });

    // Plain-English concentration takeaway
    if (top10 != null) {
      const okT10 = top10 <= 40;
      const okMw = maxW == null || maxW <= 10;
      if (okT10 && okMw) {
        takeaway.innerHTML = '<strong class="pos">Healthy distribution:</strong> Top-10 holds <strong>' + top10.toFixed(1) + '%</strong> (≤40% cap)' + (maxW != null ? (' and largest non-pool wallet holds <strong>' + maxW.toFixed(1) + '%</strong> (≤10% cap)') : '') + '. Low single-whale dump risk.';
      } else {
        takeaway.innerHTML = '<strong class="neg">Concentrated supply risk:</strong> Top-10 holds <strong>' + top10.toFixed(1) + '%</strong>' + (maxW != null ? (', max wallet <strong>' + maxW.toFixed(1) + '%</strong>') : '') + '. High whale-dump exposure — bot blocks auto-entry.';
      }
    } else {
      takeaway.textContent = "Holder concentration is still syncing from on-chain RPC.";
    }
  }

  function renderFlowAndMtf(pair, dec, rad) {
    const buys = (pair && pair.txns && pair.txns.m5 && num(pair.txns.m5.buys)) ?? (dec && num(dec.buys_5m)) ?? (rad && num(rad.buys_5m)) ?? 0;
    const sells = (pair && pair.txns && pair.txns.m5 && num(pair.txns.m5.sells)) ?? (dec && num(dec.sells_5m)) ?? (rad && num(rad.sells_5m)) ?? 0;
    const vol5 = (pair && pair.volume && num(pair.volume.m5)) ?? (dec && num(dec.volume_5m)) ?? (rad && num(rad.volume_5m));
    const tot = buys + sells;
    const buyPct = tot > 0 ? (buys / tot) * 100 : 50;

    $("flow-vol-lbl").textContent = "5m Vol " + fmtUsd(vol5, false);
    $("flow-bar-wrap").innerHTML =
      '<div class="flow-track"><div class="flow-buy" style="width:' + buyPct.toFixed(1) + '%"></div><div class="flow-sell" style="width:' + (100 - buyPct).toFixed(1) + '%"></div></div>' +
      '<div class="flow-nums mono"><span class="pos">' + buys + ' Buys (' + buyPct.toFixed(0) + '%)</span><span class="neg">' + sells + ' Sells (' + (100 - buyPct).toFixed(0) + '%)</span></div>';

    const pc = (pair && pair.priceChange) || {};
    const mtf = [
      ["5m", num(pc.m5) ?? (dec && num(dec.price_change_5m))],
      ["1h", num(pc.h1) ?? (dec && num(dec.price_change_1h))],
      ["6h", num(pc.h6)],
      ["24h", num(pc.h24)],
    ];
    $("mtf-grid").innerHTML = mtf.map(([k, v]) =>
      '<div class="mtf-tile"><span>' + k + '</span><strong class="mono ' + clsSign(v) + '">' + fmtPct(v, 1) + '</strong></div>'
    ).join("");
  }


  // --- Live Position P&L + Staged Exit Ladder in the inspector ---
  function renderPositionPanel(open, closed, mint) {
    const el = $("insp-position-panel");
    if (!el) return;
    const item = open || closed;
    if (!item) { el.classList.add("hidden"); el.innerHTML = ""; return; }
    el.classList.remove("hidden");
    const isOpen = Boolean(open);
    const entry = num(item.entry_price_usd) || 0;
    let html = "";
    if (isOpen) {
      const px = getLivePrice(mint, item.current_price_usd);
      const tokens = num(item.tokens_held) || 0;
      const cost = num(item.cost_basis_usd) || 0;
      const unreal = (px != null && tokens > 0) ? (px * tokens - cost) : (num(item.unrealized_pnl_usd) || 0);
      const pct = (px != null && entry > 0) ? ((px - entry) / entry) * 100 : (num(item.unrealized_pnl_pct) || 0);
      const flash = getFlashClass(mint);
      const lad = item.ladder || {};
      const steps = [
        ["Stop (-20%)", num(lad.stop_price_usd) || entry * 0.8, "neg", false],
        ["TP1 (momentum shift)", num(lad.trim1_price_usd) || entry * 1.35, "pos", Boolean(lad.trim1_done)],
        ["TP2", num(lad.trim2_price_usd) || entry * 1.8, "pos", Boolean(lad.trim2_done)],
        ["Run (trail)", num(lad.runner_trail_price_usd) || 0, "pos", Boolean(lad.trim2_done)],
      ];
      html = '<div class="pos-panel">' +
        '<div class="pos-head"><span class="badge badge-pos">OPEN TRADE #' + esc(item.id) + ' ' + esc(item.symbol) + '</span>' +
        '<span class="muted-tag mono">Held ' + fmtAge(item.age_minutes) + ' · Cost ' + fmtMoney(cost, false) + '</span></div>' +
        '<div class="pos-grid">' +
          '<div class="mini-stat"><span class="ms-lbl">Entry</span><strong class="ms-val mono">' + fmtPrice(entry) + '</strong></div>' +
          '<div class="mini-stat"><span class="ms-lbl">Live Price</span><strong class="ms-val mono ' + flash + '">' + fmtPrice(px) + '</strong></div>' +
          '<div class="mini-stat"><span class="ms-lbl">Unrealized P&amp;L</span><strong class="ms-val mono ' + clsSign(unreal) + ' ' + flash + '">' + fmtMoney(unreal, true) + '</strong></div>' +
          '<div class="mini-stat"><span class="ms-lbl">vs Entry</span><strong class="ms-val mono ' + clsSign(pct) + '">' + fmtPct(pct, 2) + '</strong></div>' +
        '</div>' +
        '<div class="pos-ladder"><div class="sub-kicker">Staged Exit Ladder</div>' +
        steps.map(([lbl, lvl, tone, done]) => {
          const dist = (px != null && lvl > 0) ? ((lvl - px) / px) * 100 : null;
          return '<div class="pos-step"><span>' + lbl + (done ? ' <span class="badge badge-pos">DONE</span>' : '') + '</span><strong class="mono ' + tone + '">' + fmtPrice(lvl) +
            (dist != null ? '<span class="dist">' + fmtPct(dist, 1) + ' away</span>' : '') + '</strong></div>';
        }).join("") + '</div>' +
        (item.management_note ? '<div class="social-note">' + esc(scrub(item.management_note)) + '</div>' : '') +
      '</div>';
    } else {
      const pnl = num(item.realized_pnl_usd) || 0;
      html = '<div class="pos-panel">' +
        '<div class="pos-head"><span class="badge">CLOSED TRADE #' + esc(item.id) + ' ' + esc(item.symbol) + '</span>' +
        '<span class="muted-tag">' + esc(scrub(item.exit_reason || "Closed")) + '</span></div>' +
        '<div class="pos-grid">' +
          '<div class="mini-stat"><span class="ms-lbl">Entry</span><strong class="ms-val mono">' + fmtPrice(entry) + '</strong></div>' +
          '<div class="mini-stat"><span class="ms-lbl">Exit</span><strong class="ms-val mono">' + fmtPrice(item.exit_price_usd) + '</strong></div>' +
          '<div class="mini-stat"><span class="ms-lbl">Realized P&amp;L</span><strong class="ms-val mono ' + clsSign(pnl) + '">' + fmtMoney(pnl, true) + '</strong></div>' +
          '<div class="mini-stat"><span class="ms-lbl">Peak</span><strong class="ms-val mono">' + fmtPrice(item.peak_price_usd) + '</strong></div>' +
        '</div>' +
        (item.thesis_summary ? '<div class="social-note">' + esc(scrub(item.thesis_summary)) + '</div>' : '') +
      '</div>';
    }
    el.innerHTML = html;
  }

  // --- Live Pump.fun Activity & Social Discourse ---
  function fmtWhen(iso) {
    if (!iso) return "";
    const d = new Date(typeof iso === "number" ? iso : iso);
    if (Number.isNaN(d.getTime())) return "";
    return PT_SHORT.format(d) + " PT";
  }
  function renderSocialPanel(mint, social, pf, pair) {
    const el = $("social-panel");
    if (!el) return;
    const meta = (social && social.pumpfun_meta) || {};
    const upd = $("social-updated");
    if (upd) upd.textContent = social && social.fetched_at ? ("Pump.fun data " + fmtWhen(social.fetched_at)) : "";

    const pumpUrl = (social && social.pumpfun_url) || ("https://pump.fun/coin/" + mint);
    const xUrl = (social && social.x_search_url) || ("https://x.com/search?q=" + encodeURIComponent(mint) + "&f=live");

    let complete = meta.complete;
    if (complete == null && pf) complete = Boolean(pf.complete);
    let grad = num(meta.graduation_progress_pct);
    if (grad == null && pf) grad = num(pf.graduation_progress_pct);
    if (grad == null && complete) grad = 100;
    const pick = (a, b) => (a != null ? a : (b != null ? b : null));
    const dev = pick(meta.dev_pct, pf && pf.dev_pct);
    const top10 = pick(meta.top10_pct, pf && pf.top10_pct);
    const bund = pick(meta.bundler_pct, pf && pf.bundler_pct);
    const snip = pick(meta.sniper_pct, pf && pf.sniper_pct);
    const replies = meta.reply_count;
    const pctTxt = (v) => v == null ? "—" : Number(v).toFixed(1) + "%";

    const statusBadge = complete === true
      ? '<span class="badge badge-pos">GRADUATED · LIVE ON DEX</span>'
      : complete === false
        ? '<span class="badge badge-warn">PRE-GRADUATION PUMP.FUN</span>'
        : (meta.listed_on_pumpfun === false ? '<span class="badge">NOT A PUMP.FUN LAUNCH</span>' : '<span class="badge">PUMP.FUN STATUS UNKNOWN</span>');

    let socials = Array.isArray(social && social.socials) ? social.socials.slice() : [];
    if (!socials.length && pair && pair.info) {
      (pair.info.socials || []).forEach(x => { if (x && x.url) socials.push({ type: x.type || "link", url: x.url }); });
      (pair.info.websites || []).forEach(x => { if (x && x.url) socials.push({ type: "website", url: x.url }); });
    }
    const label = { twitter: "X / Twitter", telegram: "Telegram", website: "Website" };

    const comments = (social && Array.isArray(social.comments)) ? social.comments : [];
    const discourse = (social && Array.isArray(social.discourse)) ? social.discourse : [];

    let feed = "";
    if (comments.length) {
      feed = '<div class="sub-kicker" style="margin-top:8px">Recent Pump.fun Comments</div><div class="discourse-list">' +
        comments.slice(0, 8).map(c => '<div class="discourse-item"><div class="d-head"><span class="d-user">' + esc(c.user || "anon") + '</span><span>' + esc(fmtWhen(c.ts)) + '</span></div>' + esc(scrub(c.text)) + '</div>').join("") + '</div>';
    } else {
      if (social && social.discourse_summary) {
        feed += '<div class="social-desc"><strong>Pump.fun discourse summary:</strong> ' + esc(scrub(social.discourse_summary)) + '</div>';
      }
      if (discourse.length) {
        feed += '<div class="sub-kicker" style="margin-top:8px">Recent Pump.fun Callouts (real posts about this coin)</div><div class="discourse-list">' +
          discourse.slice(0, 6).map(c => '<div class="discourse-item"><div class="d-head"><span class="d-user">@' + esc(c.user || "anon") + '</span><span>' + esc(fmtWhen(c.ts)) + '</span></div>' + esc(scrub(c.text)) + '</div>').join("") + '</div>';
      }
      feed += '<div class="social-note">Pump.fun comment replies are not available from Pump.fun\'s public API right now' +
        (social ? '' : ' and this coin is outside the bot\'s social export set') +
        (discourse.length || (social && social.discourse_summary) ? '' : ', and Pump.fun has no public callouts for this coin') +
        '. Open the live comment stream directly:</div>';
    }

    el.innerHTML =
      '<div class="social-status-row">' + statusBadge +
        (meta.holders != null ? '<span class="muted-tag mono">' + Number(meta.holders).toLocaleString() + ' holders</span>' : '') +
        (meta.creator ? '<span class="muted-tag mono">Creator ' + esc(shortMint(meta.creator)) + '</span>' : '') +
      '</div>' +
      (complete === true ? '' : '<div class="grad-bar-wrap"><div class="grad-bar-top"><span>Graduation Progress</span><strong class="mono">' + (grad != null ? grad.toFixed(1) + "%" : "—") + '</strong></div><div class="grad-track"><div class="grad-fill" style="width:' + Math.min(100, grad || 0) + '%"></div></div></div>') +
      '<div class="social-metrics mono">' +
        '<div class="pf-m"><span>Dev %</span><strong>' + pctTxt(dev) + '</strong></div>' +
        '<div class="pf-m"><span>Top-10 %</span><strong>' + pctTxt(top10) + '</strong></div>' +
        '<div class="pf-m"><span>Bundler %</span><strong>' + pctTxt(bund) + '</strong></div>' +
        '<div class="pf-m"><span>Sniper %</span><strong>' + pctTxt(snip) + '</strong></div>' +
        '<div class="pf-m"><span>Replies</span><strong>' + (replies != null ? esc(replies) : "—") + '</strong></div>' +
      '</div>' +
      (meta.description ? '<div class="social-desc">' + esc(scrub(meta.description)) + '</div>' : '') +
      '<div class="social-pills">' + (socials.length
        ? socials.map(x => '<a class="social-pill" href="' + esc(x.url) + '" target="_blank" rel="noopener">' + esc(label[x.type] || x.type || "Link") + ' ↗</a>').join("")
        : '<span class="muted-tag">No linked X / Telegram / Website</span>') + '</div>' +
      feed +
      '<div class="social-launch">' +
        '<a href="' + esc(pumpUrl) + '" target="_blank" rel="noopener">Live Pump.fun Comments ↗</a>' +
        '<a class="x-btn" href="' + esc(xUrl) + '" target="_blank" rel="noopener">Live X Discourse ↗</a>' +
      '</div>';
    el.dataset.mint = mint;
  }

  // --- Trade Detail Drawer ---
  function openDrawer(kind, id) {
    const bs = state.botState;
    if (!bs) return;
    const list = kind === "open" ? (bs.open_positions || []) : (bs.closed_trades || []);
    const item = list.find(x => Number(x.id) === id);
    if (!item) return;

    $("drawer-kicker").textContent = kind === "open" ? "Open Position · Staged Exit Ladder" : "Closed Trade · Execution Recap";
    $("drawer-title").textContent = item.symbol + " (" + shortMint(item.mint) + ")";
    const ladder = item.ladder && Array.isArray(item.ladder.steps) ? item.ladder.steps : [];
    const ladderHtml = ladder.length
      ? ladder.map(s => '<div class="ladder-step"><span>' + esc(s.label || s.name) + '</span><strong class="mono">' + fmtPrice(s.target_price_usd) + ' (' + esc(s.status || "armed") + ')</strong></div>').join("")
      : '<div class="ladder-step"><span>Stop (-20%)</span><strong class="mono neg">Armed</strong></div>' +
        '<div class="ladder-step"><span>TP1</span><strong class="mono pos">Sell part on momentum shift</strong></div>' +
        '<div class="ladder-step"><span>TP2</span><strong class="mono pos">Sell more, trail the Run</strong></div>' +
        '<div class="ladder-step"><span>Run</span><strong class="mono pos">Trails under swing lows / VWAP</strong></div>';

    $("drawer-body").innerHTML =
      '<div class="mini-grid-3">' +
        '<div class="mini-stat"><span class="ms-lbl">Entry</span><strong class="ms-val mono">' + fmtPrice(item.entry_price_usd) + '</strong></div>' +
        '<div class="mini-stat"><span class="ms-lbl">Peak</span><strong class="ms-val mono">' + fmtPrice(item.peak_price_usd) + '</strong></div>' +
        '<div class="mini-stat"><span class="ms-lbl">P&amp;L</span><strong class="ms-val mono ' + clsSign(kind === "open" ? item.unrealized_pnl_usd : item.realized_pnl_usd) + '">' + fmtMoney(kind === "open" ? item.unrealized_pnl_usd : item.realized_pnl_usd, true) + '</strong></div>' +
      '</div>' +
      '<div style="margin-top:12px"><div class="sub-kicker" style="margin-bottom:6px">Exit Ladder</div>' + ladderHtml + '</div>' +
      '<div style="margin-top:12px"><div class="sub-kicker" style="margin-bottom:4px">Thesis</div><div class="takeaway-box">' + esc(scrub(item.thesis_summary || "Strict 8-check safety + 1m structure setup.")) + '</div></div>';
    $("trade-drawer-backdrop").classList.remove("hidden");
  }

  function renderAll() {
    renderHeader();
    renderPerformance();
    renderAccountCard();
    renderFunnel();
    renderEquityChart();
    renderTrades();
    renderFeed();
    renderInspector();
  }

  // --- Wire UI Events ---
  function bindEvents() {
    document.querySelectorAll("[data-perf-tf]").forEach(btn => {
      btn.addEventListener("click", () => {
        document.querySelectorAll("[data-perf-tf]").forEach(b => b.classList.remove("active"));
        btn.classList.add("active");
        state.perfTf = btn.dataset.perfTf;
        renderPerformance();
      });
    });
    document.querySelectorAll("[data-eq-tf]").forEach(btn => {
      btn.addEventListener("click", () => {
        document.querySelectorAll("[data-eq-tf]").forEach(b => b.classList.remove("active"));
        btn.classList.add("active");
        state.eqTf = btn.dataset.eqTf;
        renderEquityChart();
      });
    });
    document.querySelectorAll("[data-trades-tab]").forEach(btn => {
      btn.addEventListener("click", () => {
        document.querySelectorAll("[data-trades-tab]").forEach(b => b.classList.remove("active"));
        btn.classList.add("active");
        state.tradesTab = btn.dataset.tradesTab;
        renderTrades();
      });
    });
    document.querySelectorAll("[data-feed-tab]").forEach(btn => {
      btn.addEventListener("click", () => {
        document.querySelectorAll("[data-feed-tab]").forEach(b => b.classList.remove("active"));
        btn.classList.add("active");
        state.feedTab = btn.dataset.feedTab;
        renderFeed();
      });
    });
    document.querySelectorAll("[data-dec-filter]").forEach(btn => {
      btn.addEventListener("click", () => {
        document.querySelectorAll("[data-dec-filter]").forEach(b => b.classList.remove("active"));
        btn.classList.add("active");
        state.decFilter = btn.dataset.decFilter;
        renderFeed();
      });
    });
    document.querySelectorAll("[data-chart-type]").forEach(btn => {
      btn.addEventListener("click", () => {
        state.chartType = btn.dataset.chartType;
        if (state.selectedMint) renderInspector();
      });
    });
    document.querySelectorAll("[data-chart-trades]").forEach(btn => {
      btn.addEventListener("click", () => {
        state.showTrades = btn.dataset.chartTrades === "1";
        if (state.selectedMint) renderInspector();
      });
    });
    $("refresh-btn").addEventListener("click", () => {
      state.tickCountdown = TICK_INTERVAL_SEC;
      fetchBotState(true);
    });
    $("drawer-close").addEventListener("click", () => $("trade-drawer-backdrop").classList.add("hidden"));
    $("trade-drawer-backdrop").addEventListener("click", (e) => {
      if (e.target === $("trade-drawer-backdrop")) $("trade-drawer-backdrop").classList.add("hidden");
    });
  }

  // --- Timers: 1s PT Clock + 8s DexScreener Live Ticker + 20s Gist Sync ---
  function startLoops() {
    const tickClock = () => {
      $("pt-clock").textContent = PT_CLOCK.format(new Date()) + " PT";
      state.tickCountdown--;
      if (state.tickCountdown <= 0) {
        state.tickCountdown = TICK_INTERVAL_SEC;
        pollDexScreener();
      }
      $("tick-countdown").textContent = "Live tick in " + state.tickCountdown + "s";
    };
    tickClock();
    setInterval(tickClock, 1000);
    setInterval(() => fetchBotState(false), GIST_INTERVAL_MS);
  }

  bindEvents();
  startLoops();
  fetchBotState(true);
})();
