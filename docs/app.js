// SolanaBot Journal — Trading Vault style dashboard.
// Reads the public live-state gist and live DexScreener pair data.
(function () {
  "use strict";

  const GIST_ID = "d61fd0fcc481611c3e13f11452a97f39";
  const GIST_OWNER = "jhatren927-ai";
  const GIST_FILE = "live-state.json";
  const GIST_API_URL = "https://api.github.com/gists/" + GIST_ID;
  const GIST_RAW_URL = "https://gist.githubusercontent.com/" + GIST_OWNER + "/" + GIST_ID + "/raw/" + GIST_FILE;
  const DEX_TOKENS_URL = "https://api.dexscreener.com/latest/dex/tokens/";
  const LIVE_MAX_AGE_MS = 3 * 60 * 1000;
  const STARTER_USD = 200;
  const HARD_STOP_PCT = 20;
  const MAX_OPEN = 4;

  const PT_CLOCK = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles", hour: "numeric", minute: "2-digit", second: "2-digit", hour12: true,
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
    radarTab: "clean",
    detail: null, // { kind: "open"|"closed", id }
    chartOpen: false,
    chartMint: null,
    dexPairs: new Map(),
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
  function fmtMoney(v, signed) {
    const n = num(v);
    if (n == null) return "--";
    const prefix = signed ? (n > 0 ? "+$" : n < 0 ? "-$" : "$") : (n < 0 ? "-$" : "$");
    return prefix + Math.abs(n).toFixed(2);
  }
  function fmtPrice(v) {
    const n = num(v);
    if (n == null || n <= 0) return "--";
    if (n >= 1) return "$" + n.toFixed(4);
    if (n >= 0.01) return "$" + n.toFixed(5);
    if (n >= 0.0001) return "$" + n.toFixed(6);
    return "$" + n.toPrecision(4);
  }
  function fmtPct(v, digits) {
    const n = num(v);
    if (n == null) return "--";
    const d = digits == null ? 1 : digits;
    return (n > 0 ? "+" : "") + n.toFixed(d) + "%";
  }
  function fmtShare(v) {
    const n = num(v);
    if (n == null) return "—";
    return n.toFixed(1) + "%";
  }
  function shortMint(m) {
    if (!m || m.length <= 12) return m || "";
    return m.slice(0, 4) + "…" + m.slice(-4);
  }
  function boolish(v) {
    if (v === true || v === 1 || v === "1" || v === "true") return true;
    if (v === false || v === 0 || v === "0" || v === "false") return false;
    return null;
  }
  function ptDayKey(iso) {
    const d = iso ? new Date(iso) : new Date();
    if (Number.isNaN(d.getTime())) return "";
    return PT_DAY.format(d);
  }
  function weekStartKey(dayKey) {
    // Monday of the PT calendar week containing dayKey (YYYY-MM-DD).
    const [y, m, d] = dayKey.split("-").map(Number);
    const utc = new Date(Date.UTC(y, m - 1, d));
    const dow = utc.getUTCDay(); // 0 Sun
    const back = dow === 0 ? 6 : dow - 1;
    utc.setUTCDate(utc.getUTCDate() - back);
    return utc.toISOString().slice(0, 10);
  }
  function pstShort(iso) {
    if (!iso) return "--";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "--";
    return PT_SHORT.format(d) + " PT";
  }
  function holdText(a, b) {
    const t0 = new Date(a || 0).getTime();
    const t1 = new Date(b || 0).getTime();
    if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 < t0 || !t0) return "--";
    const s = Math.round((t1 - t0) / 1000);
    if (s < 60) return s + "s";
    const m = Math.floor(s / 60);
    if (m < 60) return m + "m";
    const h = Math.floor(m / 60);
    if (h < 48) return h + "h " + (m % 60) + "m";
    return Math.floor(h / 24) + "d";
  }
  function fmtAge(sec) {
    if (sec == null) return "—";
    if (sec < 60) return "<1m";
    const m = Math.floor(sec / 60);
    if (m < 60) return m + "m";
    const h = Math.floor(m / 60);
    if (h < 24) return h + "h";
    return Math.floor(h / 24) + "d";
  }

  function bs() { return state.botState || {}; }
  function arr(v) { return Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : []; }

  function openPositions() { return arr(bs().open_positions); }
  function closedTrades() {
    const rows = Array.isArray(bs().closed_trades) ? bs().closed_trades : Array.isArray(bs().closed_positions) ? bs().closed_positions : [];
    return rows.filter((c) => c && typeof c === "object");
  }
  function executions() { return arr(bs().recent_executions); }
  function pendingApprovals() { return arr(bs().pending_approvals); }

  function radarRows() {
    const b = bs();
    if (Array.isArray(b.clean_radar)) return arr(b.clean_radar);
    const src = Array.isArray(b.radar) ? b.radar : Array.isArray(b.scanner) ? b.scanner : b.scanner_watchlist;
    return arr(src);
  }

  function isVerified(r) {
    if (!r) return false;
    if (r.hard_checks_passed === true) return true;
    if (Array.isArray(bs().clean_radar)) return true;
    const mintOk = authorityRevoked(r, "mint") === true;
    const freezeOk = authorityRevoked(r, "freeze") === true;
    const top = num(r.top10_pct);
    const largest = num(r.largest_non_pool_holder_pct);
    return mintOk && freezeOk && top != null && top <= 40 && largest != null && largest <= 10;
  }

  function cleanRadar() {
    const rows = radarRows();
    if (Array.isArray(bs().clean_radar)) return rows;
    const verified = rows.filter((r) => r.hard_checks_passed === true || (r.hard_checks_passed == null && isVerified(r)));
    return verified;
  }

  function pumpRows() {
    const b = bs();
    const dedicated = b.pumpfun_radar;
    let rows = [];
    if (Array.isArray(dedicated)) rows = arr(dedicated);
    else if (dedicated && typeof dedicated === "object") {
      rows = arr(dedicated.coins || dedicated.rows || dedicated.items || dedicated.tokens);
    }
    if (rows.length) return dedupe(rows);
    const pool = []
      .concat(arr(b.radar), arr(b.scanner_watchlist), arr(b.recent_skips), arr(b.skipped_setups), arr(b.setup_watchlist), arr(b.review_queue));
    const pump = pool.filter((r) => {
      const status = String(r.liquidity_status || "").toLowerCase();
      const grad = num(r.graduation_progress_pct);
      if (status.includes("pump.fun")) return true;
      if (grad != null && grad < 100 && String(r.mint || "").toLowerCase().endsWith("pump")) return true;
      return false;
    });
    return dedupe(pump);
  }

  function dedupe(rows) {
    const seen = new Set();
    const out = [];
    for (const r of rows) {
      const m = r.mint || r.address;
      if (!m || seen.has(m)) continue;
      seen.add(m);
      out.push(r);
    }
    return out;
  }

  function allCoinRows() {
    const b = bs();
    return dedupe([].concat(
      openPositions(), closedTrades(),
      arr(b.clean_radar), arr(b.pumpfun_radar),
      arr(b.radar), arr(b.scanner), arr(b.scanner_watchlist),
      arr(b.recent_skips), arr(b.skipped_setups),
      arr(b.setup_watchlist), arr(b.review_queue)
    ));
  }

  function findCoin(mint) {
    if (!mint) return { mint: "" };
    const hits = allCoinRows().filter((r) => r.mint === mint);
    const merged = { mint };
    for (const h of hits.slice().reverse()) Object.assign(merged, h);
    // Prefer non-null safety fields from any source.
    for (const h of hits) {
      for (const k of Object.keys(h)) {
        if ((merged[k] == null || merged[k] === "") && h[k] != null && h[k] !== "") merged[k] = h[k];
      }
    }
    if (Array.isArray(merged.top_holders) === false) {
      for (const h of hits) if (Array.isArray(h.top_holders) && h.top_holders.length) merged.top_holders = h.top_holders;
    }
    return merged;
  }

  function authorityRevoked(row, kind) {
    if (!row) return null;
    const direct = boolish(row[kind + "_auth_revoked"] != null ? row[kind + "_auth_revoked"] : row[kind + "_authority_revoked"]);
    if (direct != null) return direct;
    const present = boolish(row[kind + "_authority_present"] != null ? row[kind + "_authority_present"] : row[kind + "_authority_enabled"]);
    if (present != null) return !present;
    return null;
  }

  function pauseState() {
    const b = bs();
    const keys = ["paused", "trading_paused", "auto_buys_paused", "bot_paused", "hard_paused", "is_paused"];
    for (const k of keys) {
      const v = boolish(b[k]);
      if (v != null) return v;
    }
    if (b.status && typeof b.status === "object") {
      const v = boolish(b.status.paused);
      if (v != null) return v;
    }
    // live-state does not currently export the pause flag. The paper bot is hard-paused
    // until that field appears, so an absent flag is shown as paused rather than live.
    return true;
  }

  // ---------- market ----------
  async function fetchDexPairs(mints) {
    const all = Array.from(new Set(mints.filter(Boolean)));
    for (let i = 0; i < all.length; i += 5) await fetchDexChunk(all.slice(i, i + 5));
  }
  async function fetchDexChunk(list) {
    if (!list.length) return;
    try {
      const res = await fetch(DEX_TOKENS_URL + list.join(","), { cache: "no-store" });
      if (!res.ok) return;
      const payload = await res.json();
      const pairs = Array.isArray(payload) ? payload : (payload && Array.isArray(payload.pairs) ? payload.pairs : []);
      const best = new Map();
      for (const p of pairs) {
        if (!p || (p.chainId && p.chainId !== "solana")) continue;
        const m = p.baseToken && p.baseToken.address;
        if (!m || !list.includes(m)) continue;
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
    } catch (_e) { /* market data is optional */ }
  }
  function liveDex(mint) {
    const d = mint ? state.dexPairs.get(mint) : null;
    return d && Date.now() - d.ts < LIVE_MAX_AGE_MS ? d : null;
  }
  function activity(row) {
    const mint = row && row.mint;
    const live = liveDex(mint);
    const chg = live && live.chg5m != null ? live.chg5m : num(row && row.price_change_5m);
    const chg1h = live && live.chg1h != null ? live.chg1h : num(row && row.price_change_1h);
    const vol = live && live.vol5m != null ? live.vol5m : num(row && row.volume_5m_usd);
    const buys = live && live.buys5m != null ? live.buys5m : num(row && row.buys_5m);
    const sells = live && live.sells5m != null ? live.sells5m : num(row && row.sells_5m);
    const reported = row && row.liquidity_reported === false ? null : num(row && row.liquidity_usd);
    const liq = live && live.liquidityUsd ? live.liquidityUsd : (reported && reported > 0 ? reported : null);
    return {
      chg, chg1h, vol, buys, sells, live: !!live,
      chg6h: live && live.chg6h != null ? live.chg6h : num(row && row.price_change_6h),
      chg24h: live && live.chg24h != null ? live.chg24h : num(row && row.price_change_24h),
      mcap: live && live.mcapUsd ? live.mcapUsd : num(row && row.mcap_usd),
      liq,
      price: (live && live.priceUsd) || num(row && row.price_usd) || num(row && row.last_price_usd) || null,
      dexId: live ? live.dexId : "",
      vol1h: live ? live.vol1h : num(row && row.volume_1h_usd),
    };
  }
  function trendBadge(a) {
    const c5 = a.chg;
    const c1 = a.chg1h;
    const buys = a.buys;
    const sells = a.sells;
    if (c5 != null && (c5 <= -8 || (c5 <= -5 && c1 != null && c1 < 0))) return { label: "DUMPING", cls: "trend-dump" };
    if (c5 != null && c5 < -1) return { label: "FALLING", cls: "trend-fall" };
    const sellersLead = buys != null && sells != null && sells > buys;
    const up = c5 != null && c5 >= 3 && (c1 == null || c1 >= -5) && !(c1 != null && c1 <= -10) && !sellersLead;
    if (up) return { label: "BUYING / UP", cls: "trend-up" };
    return { label: "MIXED", cls: "trend-mixed" };
  }

  function tokenAgeSec(mint, row) {
    const d = state.dexPairs.get(mint);
    if (d && d.pairCreatedAt > 0) return Math.max(0, (Date.now() - d.pairCreatedAt) / 1000);
    const sec = num(row && row.token_age_sec);
    if (sec != null && sec >= 0) return sec;
    const mins = num(row && (row.token_age_minutes || row.pair_age_minutes));
    if (mins != null && mins >= 0) return mins * 60;
    return null;
  }

  function graduation(mint, row) {
    const d = liveDex(mint) || state.dexPairs.get(mint);
    const dexId = String((d && d.dexId) || "").toLowerCase();
    const status = String((row && row.liquidity_status) || "").toLowerCase();
    const pct = num(row && row.graduation_progress_pct);
    const isPumpMint = String(mint || "").toLowerCase().endsWith("pump");
    if (dexId === "pumpfun" || status.includes("pump.fun") || (pct != null && pct < 100 && isPumpMint && dexId !== "pumpswap" && !status.includes("graduated"))) {
      return { kind: "pre", pct: pct != null ? Math.max(0, Math.min(100, pct)) : null };
    }
    if (status.includes("graduated") || pct != null && pct >= 100 || ["pumpswap", "raydium", "meteora", "meteora-dlmm", "orca"].includes(dexId)) {
      return { kind: "graduated", pct: 100 };
    }
    if (pct != null) return { kind: pct >= 100 ? "graduated" : "pre", pct: Math.max(0, Math.min(100, pct)) };
    return { kind: "unknown", pct: null };
  }

  // ---------- performance ----------
  function tradePnl(c) { return num(c.realized_pnl_usd) || 0; }
  function inPerfWindow(c, tf) {
    if (tf === "all") return true;
    const key = ptDayKey(c.exit_time || c.entry_time);
    if (!key) return false;
    const today = ptDayKey(new Date().toISOString());
    if (tf === "today") return key === today;
    if (tf === "week") return key >= weekStartKey(today) && key <= today;
    return true;
  }
  function perfStats(tf) {
    const rows = closedTrades().filter((c) => inPerfWindow(c, tf));
    let wins = 0, losses = 0, be = 0, grossWin = 0, grossLoss = 0, net = 0;
    for (const c of rows) {
      const p = tradePnl(c);
      net += p;
      if (Math.abs(p) < 0.005) be += 1;
      else if (p > 0) { wins += 1; grossWin += p; }
      else { losses += 1; grossLoss += Math.abs(p); }
    }
    const start = num(bs().bankroll_usd) || 400;
    const decided = wins + losses;
    const avgWin = wins ? grossWin / wins : null;
    const avgLoss = losses ? grossLoss / losses : null;
    let rr = null;
    if (avgWin != null && avgLoss) rr = avgWin / avgLoss;
    else if (wins && !losses) rr = Infinity;
    return {
      n: rows.length, wins, losses, be, net,
      ret: start > 0 ? (net / start) * 100 : 0,
      rr,
      strike: decided ? (wins / decided) * 100 : null,
    };
  }

  function equityPoints(tf) {
    const start = num(bs().bankroll_usd) || 400;
    const closed = closedTrades().slice().sort((a, b) => new Date(a.exit_time || 0) - new Date(b.exit_time || 0));
    const today = ptDayKey(new Date().toISOString());
    let cutoff = null;
    if (tf === "1d") cutoff = today;
    if (tf === "1w") {
      const d = new Date(today + "T00:00:00Z");
      d.setUTCDate(d.getUTCDate() - 6);
      cutoff = d.toISOString().slice(0, 10);
    }
    let eq = start;
    const pts = [{ t: null, eq: start, label: "Start" }];
    for (const c of closed) {
      eq += tradePnl(c);
      const key = ptDayKey(c.exit_time || c.entry_time);
      if (cutoff && key && key < cutoff) {
        pts[0] = { t: c.exit_time, eq, label: "Start" };
        pts.length = 1;
        continue;
      }
      pts.push({ t: c.exit_time, eq, label: c.symbol || "" });
    }
    // If the window skipped earlier trades, the baseline is equity at window start.
    if (pts.length === 1 && closed.length && cutoff) {
      // all trades were before the window; flat at current closed equity
    }
    const opens = openPositions();
    if (opens.length) {
      const unreal = opens.reduce((s, p) => s + positionPnl(p).usd, 0);
      pts.push({ t: new Date().toISOString(), eq: pts[pts.length - 1].eq + unreal, label: "Now" });
    }
    return { start, pts, closedCount: closed.length };
  }

  function positionPnl(p) {
    const d = liveDex(p.mint);
    const px = (d && d.priceUsd) || num(p.current_price_usd) || num(p.entry_price_usd) || 0;
    const entry = num(p.entry_price_usd) || 0;
    const tokens = num(p.tokens_held) || 0;
    const cost = num(p.cost_basis_usd) || num(p.total_cost_usd) || 0;
    const value = tokens > 0 && px > 0 ? tokens * px : cost;
    return { px, value, usd: value - cost, pct: entry > 0 && px > 0 ? ((px - entry) / entry) * 100 : 0 };
  }

  // ---------- render header / performance ----------
  function renderClock() {
    const el = $("clock-pt");
    if (el) el.textContent = PT_CLOCK.format(new Date()) + " PT";
  }

  function renderHeader() {
    renderClock();
    const b = bs();
    const mode = String(b.mode || "PAPER").toUpperCase() === "LIVE" ? "LIVE" : "PAPER";
    const paused = pauseState();
    const badge = $("mode-badge");
    if (badge) {
      badge.textContent = mode + " · " + (paused ? "PAUSED" : "LIVE");
      badge.classList.toggle("is-live", !paused && mode === "PAPER" ? false : !paused);
      if (!paused) badge.classList.add("is-live");
      else badge.classList.remove("is-live");
    }
    const bank = num(b.bankroll_usd);
    const pill = $("acct-pill");
    if (pill) pill.textContent = (mode === "LIVE" ? "Live " : "Paper ") + (bank != null ? "$" + Math.round(bank) : "$400");

    const dot = $("sync-dot");
    const sync = $("sync-text");
    if (!state.botState) {
      if (sync) sync.textContent = state.syncError ? "Sync retrying…" : "Connecting…";
      if (dot) dot.className = "dot" + (state.syncError ? " error" : "");
      return;
    }
    const updatedMs = b.updated_at ? new Date(b.updated_at).getTime() : Date.now();
    const age = Math.max(0, Math.round((Date.now() - updatedMs) / 1000));
    const fresh = age <= 90 && !state.syncError;
    if (dot) dot.className = "dot " + (state.syncError ? "error" : fresh ? "live" : "stale");
    if (sync) sync.textContent = (state.syncError ? "retrying · " : "Bot ") + (b.updated_at_pt || pstShort(b.updated_at));
  }

  function renderPerformance() {
    const st = perfStats(state.perfTf);
    const net = $("perf-net");
    if (net) {
      net.textContent = fmtMoney(st.net, true);
      net.className = "metric-v num " + (st.net > 0 ? "pos" : st.net < 0 ? "neg" : "");
    }
    const ret = $("perf-ret");
    if (ret) {
      ret.textContent = (st.ret > 0 ? "+" : "") + st.ret.toFixed(2) + "%";
      ret.className = "metric-v num " + (st.ret > 0 ? "pos" : st.ret < 0 ? "neg" : "");
    }
    const rr = $("perf-rr");
    if (rr) rr.textContent = st.rr == null ? "--" : st.rr === Infinity ? "∞" : st.rr.toFixed(2);
    const sr = $("perf-sr");
    if (sr) sr.textContent = st.strike == null ? "--" : st.strike.toFixed(1) + "%";
    const wbl = $("perf-wbl");
    if (wbl) wbl.textContent = st.wins + "W · " + st.be + "BE · " + st.losses + "L";

    document.querySelectorAll("[data-perf]").forEach((b) => {
      const on = b.dataset.perf === state.perfTf;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });

    const b = bs();
    const opens = openPositions();
    const openValue = opens.reduce((s, p) => s + positionPnl(p).value, 0);
    const cash = num(b.cash_usd);
    const equity = cash != null ? cash + openValue : num(b.equity_usd);
    const start = num(b.bankroll_usd);
    setTxt("acct-equity", fmtMoney(equity != null ? equity : 400));
    setTxt("acct-cash", fmtMoney(cash != null ? cash : 400));
    setTxt("acct-start", fmtMoney(start != null ? start : 400));
    setTxt("acct-risk", "$" + STARTER_USD + " starter · -" + HARD_STOP_PCT + "% hard stop · " + MAX_OPEN + " max open");
  }
  function setTxt(id, txt) { const el = $(id); if (el) el.textContent = txt; }

  function renderEquity() {
    const box = $("equity-chart");
    const cap = $("equity-caption");
    if (!box) return;
    document.querySelectorAll("[data-eq]").forEach((b) => {
      const on = b.dataset.eq === state.eqTf;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });
    const { start, pts, closedCount } = equityPoints(state.eqTf);
    const fresh = closedCount === 0 && openPositions().length === 0;
    if (cap) {
      cap.textContent = fresh
        ? "Paper account reset to " + fmtMoney(start) + " · waiting for first trade"
        : "Closed-trade balance from " + fmtMoney(start) + " starting bankroll";
    }
    const w = 1000, h = 220, padL = 58, padR = 16, padT = 16, padB = 28;
    const values = pts.map((p) => p.eq);
    let min = Math.min.apply(null, values);
    let max = Math.max.apply(null, values);
    if (fresh || min === max) {
      min = start - Math.max(20, start * 0.05);
      max = start + Math.max(20, start * 0.05);
    } else {
      const pad = (max - min) * 0.18;
      min -= pad; max += pad;
    }
    const xAt = (i) => padL + (pts.length <= 1 ? 0 : (i / (pts.length - 1)) * (w - padL - padR));
    const yAt = (v) => padT + (1 - (v - min) / (max - min)) * (h - padT - padB);
    let line;
    if (pts.length <= 1) {
      const y = yAt(pts[0] ? pts[0].eq : start).toFixed(1);
      line = "M" + padL + " " + y + " L" + (w - padR) + " " + y;
    } else {
      line = pts.map((p, i) => (i ? "L" : "M") + xAt(i).toFixed(1) + " " + yAt(p.eq).toFixed(1)).join(" ");
    }
    const areaRight = pts.length <= 1 ? (w - padR) : xAt(pts.length - 1);
    const area = line + " L" + areaRight.toFixed(1) + " " + (h - padB) + " L" + padL + " " + (h - padB) + " Z";
    const ticks = [min, (min + max) / 2, max];
    const grid = ticks.map((v) => {
      const y = yAt(v);
      return '<line x1="' + padL + '" x2="' + (w - padR) + '" y1="' + y.toFixed(1) + '" y2="' + y.toFixed(1) + '" stroke="#1c2a40" />' +
        '<text x="' + (padL - 8) + '" y="' + (y + 4).toFixed(1) + '" text-anchor="end" fill="#8ea0b8" font-size="11">' + esc(fmtMoney(v)) + "</text>";
    }).join("");
    const dots = pts.map((p, i) => '<circle cx="' + xAt(i).toFixed(1) + '" cy="' + yAt(p.eq).toFixed(1) + '" r="3.2" fill="#7eb0ff"><title>' + esc((p.label || "") + " " + fmtMoney(p.eq)) + "</title></circle>").join("");
    box.innerHTML = '<svg viewBox="0 0 ' + w + " " + h + '" role="img" aria-label="Account balance">' +
      '<defs><linearGradient id="eqfill" x1="0" x2="0" y1="0" y2="1"><stop offset="0%" stop-color="#7eb0ff" stop-opacity="0.28"/><stop offset="100%" stop-color="#7eb0ff" stop-opacity="0"/></linearGradient></defs>' +
      grid +
      '<path d="' + area + '" fill="url(#eqfill)" />' +
      '<path d="' + line + '" fill="none" stroke="#7eb0ff" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round" />' +
      dots +
      "</svg>";
  }

  // ---------- badges ----------
  function authBadge(label, revoked) {
    if (revoked === true) return '<span class="badge ok">' + label + " ✓</span>";
    if (revoked === false) return '<span class="badge bad">' + label + " ✗</span>";
    return '<span class="badge unk">' + label + " —</span>";
  }
  function riskBadge(score) {
    const n = num(score);
    if (n == null) return '<span class="badge unk">Risk —</span>';
    const cls = n <= 4 ? "risk-low" : n <= 6 ? "risk-mid" : "risk-high";
    return '<span class="badge ' + cls + '">Risk ' + n + "/10</span>";
  }
  function safetyBadges(row) {
    return authBadge("Mint", authorityRevoked(row, "mint")) +
      authBadge("Freeze", authorityRevoked(row, "freeze")) +
      '<span class="badge">Top10 ' + fmtShare(row.top10_pct) + "</span>" +
      '<span class="badge">Max Wallet ' + fmtShare(row.largest_non_pool_holder_pct) + "</span>" +
      riskBadge(row.risk_score_10);
  }

  // ---------- trades ----------
  function renderTrades() {
    const opens = openPositions();
    const closed = closedTrades().slice().sort((a, b) => new Date(b.exit_time || 0) - new Date(a.exit_time || 0));
    const txs = executions();
    setTxt("open-count", String(opens.length));
    setTxt("closed-count", String(closed.length));
    setTxt("tx-count", String(txs.length));

    const openBox = $("trades-open");
    if (openBox) {
      openBox.innerHTML = opens.length ? opens.map((p) => {
        const pnl = positionPnl(p);
        const sel = state.detail && state.detail.kind === "open" && String(state.detail.id) === String(p.id);
        return '<button type="button" class="trade-row' + (sel ? " selected" : "") + '" data-trade="open" data-id="' + esc(p.id) + '" data-mint="' + esc(p.mint) + '">' +
          '<div class="row-top"><span class="sym">' + esc(p.symbol || shortMint(p.mint)) + '</span><span class="pnl num ' + (pnl.usd > 0 ? "pos" : pnl.usd < 0 ? "neg" : "") + '">' + fmtMoney(pnl.usd, true) + " · " + fmtPct(pnl.pct) + "</span></div>" +
          '<div class="meta-line"><span>Entry <b>' + fmtPrice(p.entry_price_usd) + '</b></span><span>Live <b>' + fmtPrice(pnl.px) + '</b></span><span>Size <b>' + fmtUsd(p.cost_basis_usd || p.initial_usd) + "</b></span></div>" +
          "</button>";
      }).join("") : '<div class="empty">No open trades. Paper cash is ready.</div>';
    }
    const closedBox = $("trades-closed");
    if (closedBox) {
      closedBox.innerHTML = closed.length ? closed.map((c) => {
        const pnl = tradePnl(c);
        const sel = state.detail && state.detail.kind === "closed" && String(state.detail.id) === String(c.id);
        return '<button type="button" class="trade-row' + (sel ? " selected" : "") + '" data-trade="closed" data-id="' + esc(c.id) + '" data-mint="' + esc(c.mint) + '">' +
          '<div class="row-top"><span class="sym">' + esc(c.symbol || shortMint(c.mint)) + '</span><span class="pnl num ' + (pnl > 0 ? "pos" : pnl < 0 ? "neg" : "") + '">' + fmtMoney(pnl, true) + " · " + fmtPct(c.realized_pnl_pct) + "</span></div>" +
          '<div class="meta-line"><span>' + fmtPrice(c.entry_price_usd) + " → " + fmtPrice(c.exit_price_usd) + '</span><span>' + esc(exitLabel(c.exit_reason)) + '</span><span>' + esc(pstShort(c.exit_time)) + "</span></div>" +
          "</button>";
      }).join("") : '<div class="empty">No closed trades yet.</div>';
    }
    const txBox = $("trades-tx");
    if (txBox) {
      txBox.innerHTML = txs.length ? txs.map((e) => {
        const side = String(e.side || "").toUpperCase();
        return '<div class="tx-row" data-mint="' + esc(e.mint || "") + '">' +
          '<div class="row-top"><span class="sym">' + esc(side) + " " + esc(e.symbol || shortMint(e.mint)) + '</span><span class="num">' + fmtUsd(e.amount_usd) + "</span></div>" +
          '<div class="meta-line"><span>' + esc(pstShort(e.timestamp)) + '</span><span>' + fmtPrice(e.price_usd) + '</span><span>' + esc(scrub(e.reason || "")) + "</span>" +
          (e.realized_pnl_usd != null ? '<span class="' + (num(e.realized_pnl_usd) > 0 ? "pos" : num(e.realized_pnl_usd) < 0 ? "neg" : "") + '">' + fmtMoney(e.realized_pnl_usd, true) + "</span>" : "") +
          "</div></div>";
      }).join("") : '<div class="empty">No transactions yet.</div>';
    }

    ["open", "closed", "tx"].forEach((t) => {
      const el = $("trades-" + t);
      if (el) el.hidden = t !== state.tradesTab;
    });
    document.querySelectorAll("[data-trades]").forEach((b) => {
      const on = b.dataset.trades === state.tradesTab;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });
    renderTradeDetail();
  }

  function exitLabel(raw) {
    const k = String(raw || "closed").toLowerCase().trim();
    const map = {
      hard_stop: "Stop loss",
      playbook_hard_stop: "Hard stop (-20%)",
      trailing_stop: "Trailing stop",
      breakeven_stop: "Breakeven stop",
      exit_plan_breakeven_floor: "Breakeven stop",
      manual_close: "Manual close",
      exit_plan_trim1: "Trim 1",
      exit_plan_trim2: "Trim 2",
    };
    return map[k] || scrub(k.replace(/_/g, " ")).replace(/\b\w/g, (c) => c.toUpperCase());
  }

  function ladderHtml(p, px) {
    const entry = num(p.entry_price_usd) || 0;
    if (!(entry > 0)) return "";
    const live = px > 0 ? px : entry;
    const stop = num(p.stop_price_usd) || num(p.invalidation_price_usd) || entry * 0.8;
    const add = entry * 1.15;
    const trim1 = num(p.trim1_price_usd) || entry * 1.35;
    const trim2 = num(p.trim2_price_usd) || entry * 1.8;
    const pctOf = (price) => ((price - entry) / entry) * 100;
    const lo = Math.min(-23, pctOf(live) - 3, pctOf(stop) - 3);
    const hi = Math.max(92, pctOf(live) + 5);
    const x = (pct) => Math.max(0, Math.min(100, ((pct - lo) / (hi - lo)) * 100));
    const marks = [
      { label: "-20% Stop", pct: pctOf(stop), cls: "lm-stop" },
      { label: "Entry", pct: 0, cls: "lm-entry" },
      { label: "+15% Add", pct: pctOf(add), cls: "" },
      { label: "+35% Trim 1", pct: pctOf(trim1), cls: "" },
      { label: "+80% Trim 2", pct: pctOf(trim2), cls: "" },
      { label: "15% Runner Trail", pct: Math.min(hi - 2, pctOf(trim2) + 8), cls: "" },
    ];
    const nowPct = pctOf(live);
    return '<div class="ladder" aria-label="Staged exit ladder">' +
      '<div class="ladder-track">' +
        marks.map((m) => '<span class="ladder-mark ' + m.cls + '" style="left:' + x(m.pct).toFixed(2) + '%" title="' + esc(m.label) + '"></span>').join("") +
        '<span class="ladder-now" style="left:' + x(nowPct).toFixed(2) + '%" title="Price ' + esc(fmtPrice(live)) + '"></span>' +
      "</div>" +
      '<div class="ladder-labels">' + marks.map((m, i) =>
        '<span class="ladder-label' + (i % 2 ? " ll-low" : "") + '" style="left:' + x(m.pct).toFixed(2) + '%">' + esc(m.label) + "</span>").join("") +
      "</div>" +
      '<div class="ladder-foot num"><span>Price ' + fmtPrice(live) + " · " + fmtPct(nowPct) + " from entry</span></div>" +
      "</div>";
  }

  function renderTradeDetail() {
    const box = $("trade-detail");
    if (!box) return;
    if (!state.detail) { box.hidden = true; box.innerHTML = ""; return; }
    const list = state.detail.kind === "open" ? openPositions() : closedTrades();
    const p = list.find((x) => String(x.id) === String(state.detail.id));
    if (!p) { box.hidden = true; box.innerHTML = ""; return; }
    const isOpen = state.detail.kind === "open";
    const pnl = isOpen ? positionPnl(p) : { px: num(p.exit_price_usd) || 0, usd: tradePnl(p), pct: num(p.realized_pnl_pct) || 0 };
    const thesis = scrub(p.thesis_summary || p.management_note || "").trim() || "No thesis recorded by the bot.";
    box.hidden = false;
    box.innerHTML =
      "<h3>" + esc(p.symbol || shortMint(p.mint)) + " · " + (isOpen ? "Open trade" : "Closed trade") + " #" + esc(p.id) + "</h3>" +
      '<div class="detail-grid">' +
        "<div><span>Entry</span><b class=\"num\">" + fmtPrice(p.entry_price_usd) + "</b></div>" +
        "<div><span>" + (isOpen ? "Live" : "Exit") + "</span><b class=\"num\">" + fmtPrice(isOpen ? pnl.px : p.exit_price_usd) + "</b></div>" +
        "<div><span>P&amp;L</span><b class=\"num " + (pnl.usd > 0 ? "pos" : pnl.usd < 0 ? "neg" : "") + "\">" + fmtMoney(pnl.usd, true) + " (" + fmtPct(pnl.pct) + ")</b></div>" +
        "<div><span>" + (isOpen ? "Held" : "Exit reason") + "</span><b>" + esc(isOpen ? holdText(p.entry_time, new Date().toISOString()) : exitLabel(p.exit_reason)) + "</b></div>" +
      "</div>" +
      ladderHtml(p, pnl.px) +
      '<p class="thesis"><strong>' + (isOpen ? "Entry thesis: " : "Exit / entry thesis: ") + "</strong>" + esc(thesis) + "</p>";
  }

  // ---------- radar ----------
  function coinRowHtml(r, extra) {
    const a = activity(r);
    const trend = trendBadge(a);
    const sel = r.mint === state.selectedMint;
    return '<button type="button" class="coin-row' + (sel ? " selected" : "") + '" data-mint="' + esc(r.mint) + '">' +
      '<div class="row-top"><span class="sym">' + esc(r.symbol || shortMint(r.mint)) + '</span><span class="trend ' + trend.cls + '">' + esc(trend.label) + "</span></div>" +
      '<div class="badges">' + safetyBadges(r) + "</div>" +
      '<div class="meta-line">' +
        "<span>5m <b class=\"" + (a.chg < 0 ? "neg" : a.chg > 0 ? "pos" : "") + "\">" + fmtPct(a.chg) + "</b></span>" +
        "<span>1h <b class=\"" + (a.chg1h < 0 ? "neg" : a.chg1h > 0 ? "pos" : "") + "\">" + fmtPct(a.chg1h) + "</b></span>" +
        "<span>5m vol <b>" + fmtUsd(a.vol) + "</b></span>" +
        "<span>Liq <b>" + (a.liq ? fmtUsd(a.liq) : "—") + "</b></span>" +
        "<span>MCap <b>" + fmtUsd(a.mcap) + "</b></span>" +
        (a.buys != null || a.sells != null ? "<span><b>" + (a.buys || 0) + "B / " + (a.sells || 0) + "S</b></span>" : "") +
      "</div>" + (extra || "") +
      "</button>";
  }

  function pumpExtra(r) {
    const g = graduation(r.mint, r);
    const pct = g.kind === "graduated" ? 100 : g.pct;
    const label = g.kind === "graduated" ? "Graduated" : "Graduation progress";
    const dev = num(r.dev_pct);
    const bund = num(r.bundler_pct != null ? r.bundler_pct : r.bundle_pct);
    const snip = num(r.sniper_pct != null ? r.sniper_pct : r.snipers_pct);
    const a = activity(r);
    return '<div class="grad"><div class="grad-top"><span>' + label + '</span><span class="num">' + (pct == null ? "—" : pct.toFixed(1) + "%") + "</span></div>" +
      '<div class="bar"><span style="width:' + (pct == null ? 0 : pct) + '%"></span></div></div>' +
      '<div class="meta-line">' +
        "<span>Dev <b>" + fmtShare(dev) + "</b></span>" +
        "<span>Top-10 <b>" + fmtShare(r.top10_pct) + "</b></span>" +
        "<span>Bundler <b>" + fmtShare(bund) + "</b></span>" +
        "<span>Sniper <b>" + fmtShare(snip) + "</b></span>" +
        "<span>Liq <b>" + (a.liq ? fmtUsd(a.liq) : "—") + "</b></span>" +
        "<span>MCap <b>" + fmtUsd(a.mcap) + "</b></span>" +
      "</div>" +
      '<div class="meta-line"><a href="https://pump.fun/coin/' + esc(r.mint) + '" target="_blank" rel="noopener">Pump.fun ↗</a></div>';
  }

  function renderRadar() {
    const cleanRows = cleanRadar();
    const pump = pumpRows();
    const wallets = arr(bs().tracked_wallets);
    const feed = arr(bs().smart_money_feed);
    setTxt("clean-count", String(cleanRows.length));
    setTxt("pump-count", String(pump.length));
    setTxt("smart-count", String(wallets.length));

    const cleanBox = $("radar-clean");
    if (cleanBox) {
      cleanBox.innerHTML = cleanRows.length
        ? cleanRows.map((r) => coinRowHtml(r)).join("")
        : '<div class="empty">No verified coins on the clean radar right now.</div>';
    }
    const pumpBox = $("radar-pump");
    if (pumpBox) {
      const sourceNote = Array.isArray(bs().pumpfun_radar) || (bs().pumpfun_radar && typeof bs().pumpfun_radar === "object")
        ? ""
        : '<div class="section-label">Pre-grad Pump.fun coins from the latest bot scan</div>';
      pumpBox.innerHTML = pump.length
        ? sourceNote + pump.map((r) => coinRowHtml(r, pumpExtra(r))).join("")
        : '<div class="empty">No live Pump.fun launches in the latest scan.</div>';
    }
    const smartBox = $("radar-smart");
    if (smartBox) {
      const walletHtml = wallets.map((w) => {
        const winners = Array.isArray(w.tracked_winner_tokens) ? w.tracked_winner_tokens.join(", ") : "";
        return '<div class="wallet-card">' +
          '<div class="row-top"><span class="sym">' + esc(w.label || w.wallet_short || "Trader") + '</span><span class="sub num">' + (w.win_rate_pct != null ? Number(w.win_rate_pct).toFixed(1) + "% wins" : "") + "</span></div>" +
          '<div class="meta-line"><span>' + esc(w.wins != null ? w.wins + " wins" : "") + (w.closed_round_trips != null ? " · " + w.closed_round_trips + " round trips" : "") + "</span>" +
          (w.net_realized_sol != null ? "<span>Net <b>" + Number(w.net_realized_sol).toFixed(1) + " SOL</b></span>" : "") + "</div>" +
          (w.trade_style ? '<div class="sub" style="margin-top:4px">' + esc(scrub(w.trade_style)) + "</div>" : "") +
          (winners ? '<div class="sub">Past winners: ' + esc(winners) + "</div>" : "") +
          (w.url ? '<div class="meta-line"><a href="' + esc(w.url) + '" target="_blank" rel="noopener">Solscan ↗</a></div>' : "") +
          "</div>";
      }).join("");
      const feedHtml = feed.length ? '<div class="section-label">Recent wallet hits</div>' + feed.map((f) =>
        '<button type="button" class="feed-row"' + (f.mint ? ' data-mint="' + esc(f.mint) + '"' : "") + ">" +
          '<div class="row-top"><span class="sym">' + esc(f.symbol || shortMint(f.mint)) + '</span><span class="sub">' + esc(f.action || "WATCH") + "</span></div>" +
          '<div class="meta-line"><span>' + esc(f.wallet_label || f.wallet_short || "") + "</span><span>" + esc(pstShort(f.timestamp_iso)) + "</span>" +
          (f.mcap_usd != null ? "<span>MCap <b>" + fmtUsd(f.mcap_usd) + "</b></span>" : "") + "</div>" +
          (f.note ? '<div class="sub">' + esc(scrub(f.note)) + "</div>" : "") +
        "</button>"
      ).join("") : '<div class="empty">No recent smart-money hits.</div>';
      smartBox.innerHTML = (walletHtml || '<div class="empty">No tracked wallets.</div>') + feedHtml;
    }

    ["clean", "pump", "smart"].forEach((t) => {
      const el = $("radar-" + t);
      if (el) el.hidden = t !== state.radarTab;
    });
    document.querySelectorAll("[data-radar]").forEach((b) => {
      const on = b.dataset.radar === state.radarTab;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });
  }

  // ---------- bubble map ----------
  function holderSlices(row) {
    const holders = Array.isArray(row.top_holders) ? row.top_holders.filter((h) => h && typeof h === "object") : [];
    if (holders.length) {
      const slices = holders.slice(0, 20).map((h, i) => {
        let pct = num(h.pct != null ? h.pct : h.percent != null ? h.percent : h.share_pct != null ? h.share_pct : h.percentage);
        if (pct != null && pct > 0 && pct <= 1) pct = pct * 100;
        const role = String(h.role || h.label || h.type || "").toLowerCase();
        let kind = "top";
        if (h.is_dev || role.includes("dev") || role.includes("creator")) kind = "dev";
        else if (h.is_pool || role.includes("pool") || role.includes("lp")) kind = "dist";
        else if (role.includes("bundle") || role.includes("cluster") || h.is_bundler) kind = "bundle";
        else if (i === 0 && !role) kind = "dev";
        const name = h.label || h.name || (h.owner || h.address || h.wallet ? shortMint(String(h.owner || h.address || h.wallet)) : "Holder " + (i + 1));
        return { label: String(name), pct: pct || 0, kind };
      }).filter((s) => s.pct > 0);
      const used = slices.reduce((s, x) => s + x.pct, 0);
      if (used < 99.5) slices.push({ label: "Distributed supply", pct: Math.max(0, 100 - used), kind: "dist" });
      return { slices, source: "Top holders from live state" };
    }

    const dev = num(row.dev_pct);
    const largest = num(row.largest_non_pool_holder_pct);
    const top10 = num(row.top10_pct);
    const bund = num(row.bundler_pct != null ? row.bundler_pct : row.bundle_pct);
    const slices = [];
    let accounted = 0;
    if (dev != null && dev > 0) {
      slices.push({ label: "Dev wallet", pct: dev, kind: "dev" });
      accounted += dev;
    }
    if (largest != null && largest > 0 && (dev == null || Math.abs(largest - dev) > 0.05)) {
      slices.push({ label: "Largest wallet", pct: largest, kind: "dev" });
      accounted += largest;
    } else if ((dev == null || dev <= 0) && largest != null && largest > 0) {
      slices.push({ label: "Largest wallet", pct: largest, kind: "dev" });
      accounted += largest;
    }
    if (top10 != null && top10 > accounted) {
      const rest = top10 - accounted;
      const parts = rest > 8 ? 3 : rest > 3 ? 2 : 1;
      for (let i = 0; i < parts; i++) slices.push({ label: "Top-10 holder group " + (i + 1), pct: rest / parts, kind: "top" });
      accounted = top10;
    }
    if (bund != null && bund > 0) {
      slices.push({ label: "Linked / bundler cluster", pct: bund, kind: "bundle" });
      accounted += bund;
    }
    const dist = Math.max(0, 100 - accounted);
    if (dist > 0.05) {
      const parts = dist > 40 ? 4 : dist > 15 ? 3 : 1;
      for (let i = 0; i < parts; i++) slices.push({ label: "Distributed supply", pct: dist / parts, kind: "dist" });
    }
    const known = [dev, largest, top10, bund].some((v) => v != null);
    return { slices, source: known ? "Proportional holder breakdown" : "Holder data not available yet" };
  }

  function packBubbles(slices, w, h) {
    const items = slices.map((s, i) => {
      const r = Math.max(14, Math.sqrt(Math.max(s.pct, 0.4)) * 11);
      return { ...s, r, i, x: w / 2, y: h / 2 };
    }).sort((a, b) => b.r - a.r);
    if (!items.length) return [];
    items[0].x = w / 2;
    items[0].y = h / 2;
    let angle = 0;
    for (let i = 1; i < items.length; i++) {
      const it = items[i];
      let placed = false;
      for (let step = 0; step < 240 && !placed; step++) {
        const rad = items[0].r + it.r + 8 + step * 1.6;
        angle += 0.55;
        const x = w / 2 + Math.cos(angle) * rad * 0.72;
        const y = h / 2 + Math.sin(angle) * rad * 0.62;
        const ok = items.slice(0, i).every((o) => Math.hypot(o.x - x, o.y - y) >= o.r + it.r + 4);
        const inside = x - it.r > 6 && x + it.r < w - 6 && y - it.r > 6 && y + it.r < h - 6;
        if (ok && inside) { it.x = x; it.y = y; placed = true; }
      }
      if (!placed) {
        it.x = 20 + it.r + (i * 28) % (w - 40);
        it.y = h - 20 - it.r;
      }
    }
    return items;
  }

  const COLORS = { dev: "#e0b15a", top: "#6ea8fe", bundle: "#b59cff", dist: "#3ecf8e" };

  function renderBubbles(row) {
    const stage = $("bubble-stage");
    const src = $("bubble-source");
    const link = $("bubble-link");
    if (!stage) return;
    const mint = row && row.mint;
    if (link) link.href = mint ? "https://v2.bubblemaps.io/map?chain=solana&address=" + encodeURIComponent(mint) : "https://v2.bubblemaps.io/";
    if (!mint) {
      stage.innerHTML = '<div class="empty">Select a coin to draw its holder map.</div>';
      if (src) src.textContent = "";
      return;
    }
    const { slices, source } = holderSlices(row);
    if (src) src.textContent = source;
    if (!slices.length) {
      stage.innerHTML = '<div class="empty">Holder percentages are not available for this coin yet.</div>';
      return;
    }
    const w = 640, h = 300;
    const packed = packBubbles(slices, w, h);
    stage.innerHTML = '<svg viewBox="0 0 ' + w + " " + h + '" role="img" aria-label="Holder bubble map for ' + esc(row.symbol || shortMint(mint)) + '">' +
      packed.map((b) => {
        const fill = COLORS[b.kind] || COLORS.top;
        const show = b.r >= 22;
        return '<g class="bubble" data-tip="' + esc(b.label + " · " + b.pct.toFixed(1) + "%") + '">' +
          '<circle cx="' + b.x.toFixed(1) + '" cy="' + b.y.toFixed(1) + '" r="' + b.r.toFixed(1) + '" fill="' + fill + '" fill-opacity="0.82" stroke="rgba(255,255,255,0.35)" stroke-width="1.2"></circle>' +
          (show ? '<text x="' + b.x.toFixed(1) + '" y="' + (b.y + 4).toFixed(1) + '" text-anchor="middle" fill="#0b1220" font-size="' + Math.min(13, b.r / 2.4).toFixed(1) + '" font-weight="700">' + esc(b.pct.toFixed(1) + "%") + "</text>" : "") +
          "<title>" + esc(b.label + " · " + b.pct.toFixed(1) + "%") + "</title></g>";
      }).join("") +
      "</svg>";
  }

  // ---------- intelligence ----------
  function renderIntel() {
    const mint = state.selectedMint;
    const row = mint ? findCoin(mint) : null;
    const head = $("intel-head");
    const badges = $("intel-badges");
    const links = $("intel-links");
    const flow = $("flow-block");
    if (!head) return;
    if (!mint || !row) {
      head.innerHTML = '<h2>Token Intelligence</h2><p class="muted">Select a coin from the radar.</p>';
      if (badges) badges.innerHTML = "";
      if (links) links.innerHTML = "";
      if (flow) flow.innerHTML = "";
      renderBubbles(null);
      syncChart();
      return;
    }
    const a = activity(row);
    const trend = trendBadge(a);
    const age = fmtAge(tokenAgeSec(mint, row));
    const d = state.dexPairs.get(mint);
    const symbol = row.symbol || (d && d.symbol) || shortMint(mint);
    head.innerHTML =
      '<div class="intel-title"><h2>' + esc(symbol) + '</h2><span class="trend ' + trend.cls + '">' + esc(trend.label) + "</span>" + riskBadge(row.risk_score_10) + "</div>" +
      '<div class="intel-price num">' + fmtPrice(a.price) + '</div>' +
      '<div class="intel-stats">' +
        '<div class="metric"><span class="metric-k">MCap</span><strong class="metric-v num">' + fmtUsd(a.mcap) + "</strong></div>" +
        '<div class="metric"><span class="metric-k">Liquidity</span><strong class="metric-v num">' + (a.liq ? fmtUsd(a.liq) : "—") + "</strong></div>" +
        '<div class="metric"><span class="metric-k">Age</span><strong class="metric-v num">' + esc(age) + "</strong></div>" +
      "</div>";
    if (badges) {
      badges.innerHTML = authBadge("Mint", authorityRevoked(row, "mint")) +
        authBadge("Freeze", authorityRevoked(row, "freeze")) +
        '<span class="badge">Top-10 ' + fmtShare(row.top10_pct) + "</span>" +
        '<span class="badge">Max Wallet ' + fmtShare(row.largest_non_pool_holder_pct) + "</span>" +
        '<span class="badge">Dev ' + fmtShare(row.dev_pct) + "</span>";
    }
    if (links) {
      const m = esc(mint);
      links.innerHTML =
        '<a class="lnk" href="https://dexscreener.com/solana/' + m + '" target="_blank" rel="noopener">DexScreener ↗</a>' +
        '<a class="lnk" href="https://v2.bubblemaps.io/map?chain=solana&address=' + m + '" target="_blank" rel="noopener">Bubblemaps ↗</a>' +
        '<a class="lnk" href="https://pump.fun/coin/' + m + '" target="_blank" rel="noopener">Pump.fun ↗</a>';
    }
    renderBubbles(row);

    const g = graduation(mint, row);
    const buys = a.buys || 0;
    const sells = a.sells || 0;
    const tot = buys + sells;
    const buyPct = tot ? (buys / tot) * 100 : 50;
    const gradHtml = g.kind === "pre"
      ? '<div class="grad"><div class="grad-top"><span>Pre-grad Pump.fun · Graduation progress</span><span class="num">' + (g.pct == null ? "—" : g.pct.toFixed(1) + "%") + '</span></div><div class="bar"><span style="width:' + (g.pct == null ? 0 : g.pct) + '%"></span></div></div>'
      : g.kind === "graduated"
        ? '<div class="grad"><div class="grad-top"><span>Graduation progress</span><span>Graduated</span></div><div class="bar"><span style="width:100%"></span></div></div>'
        : "";
    if (flow) {
      flow.innerHTML =
        '<div class="subhead"><h3>Graduation &amp; Flow</h3></div>' +
        gradHtml +
        '<div class="grad"><div class="grad-top"><span>5m buys vs sells</span><span class="num">' + buys + "B / " + sells + "S</span></div>" +
        '<div class="flowbar"><span class="buy" style="width:' + buyPct.toFixed(1) + '%"></span><span class="sell" style="width:' + (100 - buyPct).toFixed(1) + '%"></span></div></div>' +
        '<div class="meta-line">' +
          "<span>1h <b class=\"" + (a.chg1h < 0 ? "neg" : a.chg1h > 0 ? "pos" : "") + "\">" + fmtPct(a.chg1h) + "</b></span>" +
          "<span>6h <b class=\"" + (a.chg6h < 0 ? "neg" : a.chg6h > 0 ? "pos" : "") + "\">" + fmtPct(a.chg6h) + "</b></span>" +
          "<span>24h <b class=\"" + (a.chg24h < 0 ? "neg" : a.chg24h > 0 ? "pos" : "") + "\">" + fmtPct(a.chg24h) + "</b></span>" +
          "<span>5m vol <b>" + fmtUsd(a.vol) + "</b></span>" +
        "</div>";
    }
    syncChart();
  }

  function syncChart() {
    const btn = $("chart-toggle");
    const box = $("chart-box");
    const iframe = $("dex-iframe");
    if (!btn || !box || !iframe) return;
    btn.textContent = state.chartOpen ? "Hide Live Chart" : "Show Live Chart";
    btn.setAttribute("aria-expanded", state.chartOpen ? "true" : "false");
    if (!state.chartOpen || !state.selectedMint) {
      box.hidden = true;
      if (!state.chartOpen && iframe.getAttribute("src")) {
        iframe.removeAttribute("src");
        state.chartMint = null;
      }
      return;
    }
    box.hidden = false;
    if (state.chartMint !== state.selectedMint) {
      state.chartMint = state.selectedMint;
      iframe.src = "https://dexscreener.com/solana/" + encodeURIComponent(state.selectedMint) + "?embed=1&theme=dark&trades=0&info=0";
    }
  }

  function renderApprovals() {
    const rows = pendingApprovals();
    const strip = $("approval-strip");
    if (!strip) return;
    strip.hidden = rows.length === 0;
    setTxt("approval-count", String(rows.length));
    const list = $("approval-list");
    if (!list) return;
    list.innerHTML = rows.map((r) =>
      '<div class="approval-item"' + (r.mint ? ' data-mint="' + esc(r.mint) + '"' : "") + ">" +
        "<strong>" + esc(String(r.action || "BUY").toUpperCase()) + " " + esc(r.symbol || shortMint(r.mint)) + "</strong>" +
        (r.reason ? '<div class="sub">' + esc(scrub(r.reason)) + "</div>" : "") +
      "</div>"
    ).join("");
  }

  function renderAll() {
    renderHeader();
    renderPerformance();
    renderEquity();
    renderTrades();
    renderRadar();
    renderIntel();
    renderApprovals();
  }

  function selectMint(mint) {
    if (!mint) return;
    state.selectedMint = mint;
    renderRadar();
    renderIntel();
    if (!state.dexPairs.has(mint)) fetchDexPairs([mint]).then(() => { renderRadar(); renderIntel(); });
    if (window.innerWidth < 980) {
      const intel = $("token-intel");
      if (intel) intel.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }

  function chooseDefaultMint() {
    if (state.selectedMint) return;
    const op = openPositions();
    if (op.length && op[0].mint) { state.selectedMint = op[0].mint; return; }
    const cleanRows = cleanRadar();
    if (cleanRows.length && cleanRows[0].mint) { state.selectedMint = cleanRows[0].mint; return; }
    const radar = radarRows();
    if (radar.length && radar[0].mint) state.selectedMint = radar[0].mint;
  }

  async function refreshMarketData() {
    const mints = [];
    for (const r of cleanRadar()) mints.push(r.mint);
    for (const r of pumpRows()) mints.push(r.mint);
    for (const p of openPositions()) mints.push(p.mint);
    if (state.selectedMint) mints.push(state.selectedMint);
    await fetchDexPairs(mints.slice(0, 40));
    renderRadar();
    renderIntel();
    renderTrades();
    renderEquity();
  }

  function applyBotState(parsed) {
    state.botState = parsed;
    state.syncError = false;
    chooseDefaultMint();
    renderAll();
    refreshMarketData();
  }

  async function fetchBotState() {
    try {
      const headers = { Accept: "application/vnd.github+json" };
      if (state.gistEtag) headers["If-None-Match"] = state.gistEtag;
      const res = await fetch(GIST_API_URL, { headers, cache: "no-store" });
      if (res.status === 304) { state.syncError = false; renderHeader(); return; }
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
        renderHeader();
      }
    }
  }

  function bind() {
    document.querySelectorAll("[data-perf]").forEach((b) => b.addEventListener("click", () => { state.perfTf = b.dataset.perf; renderPerformance(); }));
    document.querySelectorAll("[data-eq]").forEach((b) => b.addEventListener("click", () => { state.eqTf = b.dataset.eq; renderEquity(); }));
    document.querySelectorAll("[data-trades]").forEach((b) => b.addEventListener("click", () => { state.tradesTab = b.dataset.trades; state.detail = null; renderTrades(); }));
    document.querySelectorAll("[data-radar]").forEach((b) => b.addEventListener("click", () => { state.radarTab = b.dataset.radar; renderRadar(); }));
    const refresh = $("refresh-btn");
    if (refresh) refresh.addEventListener("click", () => { state.gistEtag = null; fetchBotState(); });
    const chartBtn = $("chart-toggle");
    if (chartBtn) chartBtn.addEventListener("click", () => { state.chartOpen = !state.chartOpen; syncChart(); });

    document.addEventListener("click", (e) => {
      const trade = e.target.closest("[data-trade]");
      if (trade) {
        state.detail = { kind: trade.dataset.trade, id: trade.dataset.id };
        if (trade.dataset.mint) state.selectedMint = trade.dataset.mint;
        renderTrades();
        renderIntel();
        renderRadar();
        return;
      }
      const coin = e.target.closest("[data-mint]");
      if (!coin || e.target.closest("a")) return;
      selectMint(coin.dataset.mint);
    });

    const tip = $("bubble-tip");
    document.addEventListener("mousemove", (e) => {
      const g = e.target.closest && e.target.closest("[data-tip]");
      if (!tip) return;
      if (!g) { tip.hidden = true; return; }
      tip.hidden = false;
      tip.textContent = g.getAttribute("data-tip") || "";
      tip.style.left = Math.min(window.innerWidth - 180, e.clientX + 12) + "px";
      tip.style.top = (e.clientY + 14) + "px";
    });
  }

  async function boot() {
    bind();
    renderClock();
    await fetchBotState();
    setInterval(fetchBotState, 12000);
    setInterval(refreshMarketData, 20000);
    setInterval(renderHeader, 1000);
  }
  boot();
})();
