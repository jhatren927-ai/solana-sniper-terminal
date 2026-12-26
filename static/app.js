// Solana Memecoin Trading Terminal — ES Module Frontend

const state = {
  tokens: new Map(),         // mint -> normalized token
  tape: [],                  // ring buffer up to 400 trades
  bot: null,
  analytics: null,
  meta: null,
  activeView: "pulse",
  search: "",
  sourceFilter: "all",
  selectedMint: null,
  chartMode: "mcap",         // "mcap" | "price"
  chartHistory: new Map(),   // mint -> [{time, mcapUsd, priceUsd}]
  tokenTape: [],
  ws: null,
  wsBackoff: 1000,
  dirtyPulse: false,
  dirtyTape: false,
  dirtyChart: false,
  lwChart: null,
  lwSeries: null,
  scatterHitBoxes: [],
};

const ROW_HEIGHT = 28;
const MAX_TAPE = 400;

// ---------- Formatters ----------
const fmtUsd = (n) => {
  const v = Number(n || 0);
  const abs = Math.abs(v);
  const sign = v < 0 ? "-" : "";
  if (abs >= 1e9) return `${sign}$${(abs / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${sign}$${(abs / 1e3).toFixed(1)}k`;
  if (abs >= 1) return `${sign}$${abs.toFixed(2)}`;
  if (abs > 0) return `${sign}$${abs.toFixed(4)}`;
  return "$0";
};

const fmtPrice = (n) => {
  const v = Number(n || 0);
  if (v <= 0) return "$0";
  if (v >= 1) return "$" + v.toFixed(3);
  if (v >= 0.001) return "$" + v.toFixed(5);
  return "$" + v.toExponential(2);
};

const fmtPct = (n) => {
  const v = Number(n || 0);
  return `${v >= 0 ? "+" : ""}${v.toFixed(1)}%`;
};

const fmtAge = (createdSec) => {
  if (!createdSec) return "--";
  const diff = Math.max(0, Math.floor(Date.now() / 1000 - createdSec));
  if (diff < 60) return `${diff}s`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  return `${Math.floor(diff / 86400)}d`;
};

const fmtTime = (ms) => {
  if (!ms) return "--";
  const d = new Date(ms);
  return d.toLocaleTimeString([], { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
};

const esc = (s) =>
  String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

function showToast(msg) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => { el.hidden = true; }, 3200);
}

// ---------- Initial Load & WebSocket ----------
async function boot() {
  bindUI();
  try {
    const res = await fetch("/api/snapshot");
    const snap = await res.json();
    hydrateSnapshot(snap);
  } catch (err) {
    showToast("Failed to load initial snapshot: " + err.message);
  }
  connectWS();
  setInterval(updateLiveAges, 3000);
}

function hydrateSnapshot(snap) {
  state.meta = snap.meta || {};
  state.bot = snap.bot || {};
  state.analytics = snap.analytics || {};

  state.tokens.clear();
  for (const col of ["bonding", "graduating", "migrated"]) {
    for (const tok of snap.pulse?.[col] || []) {
      state.tokens.set(tok.mint, tok);
    }
  }
  state.tape = (snap.tape || []).slice(0, MAX_TAPE);

  renderTopBar();
  renderPulse();
  renderVirtualizedTape();
  renderAnalytics();
  renderChartSwitcher();

  // Default selected token for Chart view
  if (!state.selectedMint) {
    const firstPos = state.analytics?.positions?.[0]?.mint;
    const firstTok = state.tokens.keys().next().value;
    if (firstPos || firstTok) {
      state.selectedMint = firstPos || firstTok;
    }
  }
}

function connectWS() {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const url = `${proto}//${location.host}/ws/live`;
  setWsBadge("connecting");

  const ws = new WebSocket(url);
  state.ws = ws;

  ws.onopen = () => {
    state.wsBackoff = 1000;
    setWsBadge("live");
    if (state.selectedMint) {
      ws.send(JSON.stringify({ action: "watch", mint: state.selectedMint }));
    }
  };

  ws.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      handleWsMessage(msg);
    } catch { /* ignore malformed */ }
  };

  ws.onclose = () => {
    setWsBadge("offline");
    setTimeout(() => {
      state.wsBackoff = Math.min(state.wsBackoff * 1.8, 15000);
      connectWS();
    }, state.wsBackoff);
  };

  ws.onerror = () => {
    try { ws.close(); } catch { /* ignore */ }
  };
}

function setWsBadge(mode) {
  const dot = document.getElementById("ws-dot");
  const status = document.getElementById("ws-status");
  dot.className = "brand-dot " + (mode === "live" ? "live" : mode === "offline" ? "offline" : "");
  status.className = "pill pill-ws " + (mode === "live" ? "live" : mode === "offline" ? "offline" : "");
  status.textContent = mode === "live" ? "LIVE WS" : mode === "offline" ? "RECONNECTING" : "CONNECTING";
}

function handleWsMessage(msg) {
  if (msg.meta) {
    state.meta = msg.meta;
    renderTopBar();
  }

  if (msg.type === "watch.ack") {
    if (msg.token) state.tokens.set(msg.token.mint, msg.token);
    if (msg.mint && Array.isArray(msg.history)) {
      state.chartHistory.set(msg.mint, msg.history);
    }
    if (msg.mint === state.selectedMint) {
      state.tokenTape = msg.tape || [];
      renderChartView();
    }
    return;
  }

  if (msg.type !== "batch" || !Array.isArray(msg.events)) return;

  for (const ev of msg.events) {
    if (ev.type === "token.new" || ev.type === "token.update" || ev.type === "migration") {
      const tok = ev.token;
      if (!tok || !tok.mint) continue;
      const prev = state.tokens.get(tok.mint);
      if (prev && tok.mcapUsd && prev.mcapUsd && tok.mcapUsd !== prev.mcapUsd) {
        tok._flash = tok.mcapUsd > prev.mcapUsd ? "flash-up" : "flash-down";
      }
      state.tokens.set(tok.mint, tok);
      state.dirtyPulse = true;

      if (tok.mint === state.selectedMint) {
        appendChartPoint(tok.mint, Math.floor(Date.now() / 1000), tok.mcapUsd, tok.priceUsd);
        state.dirtyChart = true;
      }
    } else if (ev.type === "trade.tick") {
      const tr = ev.trade;
      if (!tr) continue;
      state.tape.unshift(tr);
      if (state.tape.length > MAX_TAPE) state.tape.length = MAX_TAPE;
      state.dirtyTape = true;

      if (tr.mint === state.selectedMint) {
        state.tokenTape.unshift(tr);
        if (state.tokenTape.length > 120) state.tokenTape.length = 120;
        appendChartPoint(tr.mint, Math.floor((tr.ts || Date.now()) / 1000), tr.mcapUsd, tr.priceUsd);
        state.dirtyChart = true;
      }
    } else if (ev.type === "bot.snapshot") {
      state.bot = ev.bot;
      state.analytics = ev.analytics;
      renderTopBar();
      renderAnalytics();
      showToast("Bot snapshot updated");
    }
  }

  scheduleFrame();
}

function appendChartPoint(mint, tsSec, mcapUsd, priceUsd) {
  if (!mcapUsd && !priceUsd) return;
  let arr = state.chartHistory.get(mint);
  if (!arr) {
    arr = [];
    state.chartHistory.set(mint, arr);
  }
  const pt = { time: tsSec, mcapUsd: Number(mcapUsd || 0), priceUsd: Number(priceUsd || 0) };
  if (arr.length && arr[arr.length - 1].time === tsSec) {
    arr[arr.length - 1] = pt;
  } else {
    arr.push(pt);
    if (arr.length > 400) arr.shift();
  }
}

let framePending = false;
function scheduleFrame() {
  if (framePending) return;
  framePending = true;
  requestAnimationFrame(() => {
    framePending = false;
    if (state.dirtyPulse && state.activeView === "pulse") {
      state.dirtyPulse = false;
      renderPulse();
    }
    if (state.dirtyTape && state.activeView === "pulse") {
      state.dirtyTape = false;
      renderVirtualizedTape();
    }
    if (state.dirtyChart && state.activeView === "chart") {
      state.dirtyChart = false;
      renderChartView(true);
    }
  });
}

// ---------- Top Bar ----------
function renderTopBar() {
  const m = state.meta || {};
  const b = state.bot || {};

  const pumpEl = document.getElementById("pump-status");
  pumpEl.textContent = m.pumpConnected ? "PUMP: LIVE" : "PUMP: SYNC";
  pumpEl.className = "pill " + (m.pumpConnected ? "pill-green" : "pill-gold");

  document.getElementById("tps-counter").textContent = `${Number(m.ticksPerSec || 0).toFixed(1)} t/s`;
  document.getElementById("sol-price").textContent = `SOL $${Number(m.solUsd || 0).toFixed(2)}`;

  const eq = Number(b.equityUsd ?? 0);
  const pnl = Number(b.realizedTodayUsd ?? 0);
  const cap = Number(b.dailyCapUsd ?? 40);

  document.getElementById("hdr-equity").textContent = fmtUsd(eq);
  const pnlEl = document.getElementById("hdr-pnl");
  pnlEl.textContent = (pnl >= 0 ? "+" : "") + fmtUsd(pnl);
  pnlEl.className = "acct-val " + (pnl >= 0 ? "pos" : "neg");

  const lossUsed = pnl < 0 ? Math.abs(pnl) : 0;
  const pct = cap > 0 ? Math.min(100, (lossUsed / cap) * 100) : 0;
  const fill = document.getElementById("hdr-cap-fill");
  fill.style.width = pct.toFixed(1) + "%";
  fill.className = "cap-bar-fill " + (lossUsed >= cap ? "breach" : pct >= 70 ? "warn" : "");

  const capText = document.getElementById("hdr-cap-text");
  capText.textContent = lossUsed >= cap
    ? `-${fmtUsd(lossUsed)} / ${fmtUsd(cap)} HIT`
    : `${fmtUsd(lossUsed)} / ${fmtUsd(cap)}`;
  capText.className = "cap-text " + (lossUsed >= cap ? "neg" : "");

  document.getElementById("snapshot-meta").textContent =
    `Snapshot: ${b.generatedAt || "--"} · ${state.tokens.size} tokens · ${m.botSource || ""}`;
}

// ---------- View 1: 3-Column Axiom Pulse ----------
function filteredTokens() {
  const q = state.search.trim().toLowerCase();
  const src = state.sourceFilter;
  const out = [];
  for (const t of state.tokens.values()) {
    if (src === "live" && t.source !== "pumpportal") continue;
    if (src === "bot" && t.source === "pumpportal") continue;
    if (q) {
      const hay = `${t.symbol} ${t.name} ${t.mint}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }
    out.push(t);
  }
  return out;
}

function renderPulse() {
  const list = filteredTokens();
  const cols = { bonding: [], graduating: [], migrated: [] };

  for (const t of list) {
    const phase = t.migrated || (t.mcapUsd || 0) >= 69000
      ? "migrated"
      : (t.mcapUsd || 0) >= 35000
      ? "graduating"
      : "bonding";
    cols[phase].push(t);
  }

  cols.bonding.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  cols.graduating.sort((a, b) => (b.bondingPct || 0) - (a.bondingPct || 0));
  cols.migrated.sort((a, b) => (b.vol5mUsd || 0) - (a.vol5mUsd || 0) || (b.mcapUsd || 0) - (a.mcapUsd || 0));

  for (const key of ["bonding", "graduating", "migrated"]) {
    const arr = cols[key].slice(0, 40);
    document.getElementById(`count-${key}`).textContent = String(arr.length);
    const body = document.getElementById(`col-${key}`);
    if (!arr.length) {
      body.innerHTML = `<div class="empty-state">Waiting for ${key} tokens...</div>`;
      continue;
    }
    body.innerHTML = arr.map((t) => renderTokenCard(t, key)).join("");
    for (const t of arr) { t._flash = null; }
  }
}

function renderTokenCard(t, phase) {
  const buys = Number(t.buys5m || 0);
  const sells = Number(t.sells5m || 0);
  const totalTx = buys + sells;
  const buyPct = totalTx > 0 ? Math.round((buys / totalTx) * 100) : 50;
  const bondingPct = t.migrated ? 100 : Math.min(99.9, Math.max(0, Number(t.bondingPct || ((t.mcapUsd || 0) / 69000) * 100)));

  const badges = [];
  if (t.top10Pct != null) {
    const cls = t.top10Pct > 35 ? "badge-warn" : "badge-good";
    badges.push(`<span class="badge ${cls}">T10 ${Number(t.top10Pct).toFixed(0)}%</span>`);
  }
  if (t.whaleDumpPct != null && t.whaleDumpPct >= 50) {
    badges.push(`<span class="badge badge-warn">Whale ${Number(t.whaleDumpPct).toFixed(0)}%</span>`);
  }
  if (t.smartWalletHits > 0) {
    badges.push(`<span class="badge badge-gold">SM ${t.smartWalletHits}</span>`);
  }
  if (t.decision) {
    const dCls = String(t.decision).includes("BUY") || String(t.decision) === "Caught" ? "badge-good" : "";
    badges.push(`<span class="badge ${dCls}">${esc(t.decision)}</span>`);
  }

  return `
    <div class="token-card ${t._flash || ""}" data-mint="${esc(t.mint)}">
      <div class="tc-top">
        <div class="tc-name-wrap">
          <span class="tc-sym">${esc(t.symbol)}</span>
          <span class="tc-name">${esc(t.name)}</span>
        </div>
        <span class="tc-age" data-created="${t.createdAt || ""}">${fmtAge(t.createdAt)}</span>
      </div>
      <div class="tc-metrics">
        <div class="tc-m"><span class="tc-ml">MCAP</span><span class="tc-mv">${fmtUsd(t.mcapUsd)}</span></div>
        <div class="tc-m"><span class="tc-ml">LIQ</span><span class="tc-mv">${fmtUsd(t.liqUsd)}</span></div>
        <div class="tc-m"><span class="tc-ml">5M VOL</span><span class="tc-mv">${fmtUsd(t.vol5mUsd)}</span></div>
      </div>
      ${phase === "graduating" ? `
        <div class="curve-wrap">
          <div class="pressure-row"><span>Bonding Curve</span><span>${bondingPct.toFixed(1)}%</span></div>
          <div class="curve-bar"><div class="curve-fill" style="width:${bondingPct}%"></div></div>
        </div>` : ""}
      <div class="pressure-wrap">
        <div class="pressure-row">
          <span class="pos">B ${buys}</span>
          <span>${buyPct}% buy</span>
          <span class="neg">S ${sells}</span>
        </div>
        <div class="pressure-bar"><div class="pressure-fill" style="width:${buyPct}%"></div></div>
      </div>
      ${badges.length ? `<div class="tc-badges">${badges.join("")}</div>` : ""}
      <div class="tc-links">
        <a class="link-btn" href="${esc(t.dexUrl)}" target="_blank" rel="noopener">Dex</a>
        <a class="link-btn" href="${esc(t.pumpUrl)}" target="_blank" rel="noopener">Pump</a>
        <a class="link-btn" href="${esc(t.solscanUrl)}" target="_blank" rel="noopener">Solscan</a>
        <button class="link-btn primary" data-chart-mint="${esc(t.mint)}">Live Chart</button>
      </div>
    </div>`;
}

function updateLiveAges() {
  if (state.activeView !== "pulse") return;
  document.querySelectorAll(".tc-age[data-created]").forEach((el) => {
    const c = Number(el.dataset.created);
    if (c > 0) el.textContent = fmtAge(c);
  });
}

// ---------- Virtualized Live Order Tape ----------
function renderVirtualizedTape() {
  const viewport = document.getElementById("tape-viewport");
  const spacer = document.getElementById("tape-spacer");
  const rowsEl = document.getElementById("tape-rows");

  const q = state.search.trim().toLowerCase();
  const items = q
    ? state.tape.filter((tr) => (tr.symbol || "").toLowerCase().includes(q) || (tr.mint || "").toLowerCase().includes(q))
    : state.tape;

  document.getElementById("count-tape").textContent = String(items.length);
  const totalHeight = items.length * ROW_HEIGHT;
  spacer.style.height = totalHeight + "px";

  const scrollTop = viewport.scrollTop;
  const viewH = viewport.clientHeight || 600;
  const start = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - 4);
  const end = Math.min(items.length, Math.ceil((scrollTop + viewH) / ROW_HEIGHT) + 6);

  rowsEl.style.transform = `translateY(${start * ROW_HEIGHT}px)`;

  if (!items.length) {
    rowsEl.innerHTML = `<div class="empty-state">Listening for live PumpPortal order flow...</div>`;
    return;
  }

  let html = "";
  for (let i = start; i < end; i++) {
    const tr = items[i];
    html += `
      <div class="tape-row" data-chart-mint="${esc(tr.mint)}">
        <span class="tape-side ${esc(tr.side)}">${esc(tr.side)}</span>
        <span class="tape-sym">${esc(tr.symbol)}</span>
        <span class="num">${Number(tr.solAmount || 0).toFixed(2)}</span>
        <span class="num">${fmtUsd(tr.usdAmount)}</span>
        <span class="tape-wallet">${esc(tr.wallet || "--")}</span>
        <span class="tape-time">${fmtTime(tr.ts)}</span>
      </div>`;
  }
  rowsEl.innerHTML = html;
}

// ---------- View 2: Live Token Chart & Order Flow ----------
async function openTokenChart(mint) {
  if (!mint) return;
  const prev = state.selectedMint;
  state.selectedMint = mint;
  switchView("chart");

  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    if (prev && prev !== mint) {
      state.ws.send(JSON.stringify({ action: "unwatch", mint: prev }));
    }
    state.ws.send(JSON.stringify({ action: "watch", mint }));
  }

  try {
    const res = await fetch(`/api/token/${encodeURIComponent(mint)}`);
    const data = await res.json();
    if (data.token) state.tokens.set(mint, data.token);
    if (Array.isArray(data.history)) state.chartHistory.set(mint, data.history);
    state.tokenTape = data.tape || [];
  } catch { /* ignore */ }

  renderChartSwitcher();
  renderChartView();
}

function renderChartSwitcher() {
  const el = document.getElementById("chart-switcher");
  const picks = [];
  const seen = new Set();
  for (const p of state.analytics?.positions || []) {
    if (p.mint && !seen.has(p.mint)) {
      seen.add(p.mint);
      picks.push({ mint: p.mint, symbol: p.symbol, tag: p.status === "OPEN" ? "OPEN" : "BOT" });
    }
  }
  for (const t of state.tokens.values()) {
    if (picks.length >= 16) break;
    if (!seen.has(t.mint)) {
      seen.add(t.mint);
      picks.push({ mint: t.mint, symbol: t.symbol, tag: "" });
    }
  }
  el.innerHTML = picks.map((p) => `
    <button class="chip ${p.mint === state.selectedMint ? "active" : ""}" data-chart-mint="${esc(p.mint)}">
      ${esc(p.symbol)}${p.tag ? ` · ${p.tag}` : ""}
    </button>`).join("");
}

function renderChartView(incremental = false) {
  const mint = state.selectedMint;
  const tok = state.tokens.get(mint);
  const pos = (state.analytics?.positions || []).find((p) => p.mint === mint);

  document.getElementById("chart-sym").textContent = tok?.symbol || pos?.symbol || "Select a token";
  const mintEl = document.getElementById("chart-mint");
  mintEl.textContent = mint ? `${mint.slice(0, 6)}...${mint.slice(-6)}` : "--";
  mintEl.dataset.fullMint = mint || "";
  document.getElementById("chart-phase").textContent = (tok?.phase || "--").toUpperCase();

  document.getElementById("chart-mcap").textContent = fmtUsd(tok?.mcapUsd ?? pos?.mcapUsd ?? 0);
  document.getElementById("chart-liq").textContent = fmtUsd(tok?.liqUsd ?? pos?.liqUsd ?? 0);
  document.getElementById("chart-vol5m").textContent = fmtUsd(tok?.vol5mUsd ?? pos?.vol5mUsd ?? 0);
  document.getElementById("chart-bs5m").textContent = `${tok?.buys5m ?? pos?.buys5m ?? 0} / ${tok?.sells5m ?? pos?.sells5m ?? 0}`;

  document.getElementById("chart-dex").href = tok?.dexUrl || pos?.dexUrl || `https://dexscreener.com/solana/${mint || ""}`;
  document.getElementById("chart-pump").href = tok?.pumpUrl || pos?.pumpUrl || `https://pump.fun/coin/${mint || ""}`;
  document.getElementById("chart-solscan").href = tok?.solscanUrl || pos?.solscanUrl || `https://solscan.io/token/${mint || ""}`;

  // Per-token tape
  document.getElementById("token-tape-count").textContent = String(state.tokenTape.length);
  const tapeEl = document.getElementById("token-tape-body");
  if (!state.tokenTape.length) {
    tapeEl.innerHTML = `<div class="empty-state">Subscribed to live trades for this mint. Waiting for next tick...</div>`;
  } else {
    tapeEl.innerHTML = state.tokenTape.slice(0, 100).map((tr) => `
      <div class="tape-row">
        <span class="tape-side ${esc(tr.side)}">${esc(tr.side)}</span>
        <span class="num">${Number(tr.solAmount || 0).toFixed(2)}</span>
        <span class="num">${fmtUsd(tr.usdAmount)}</span>
        <span class="num">${fmtUsd(tr.mcapUsd)}</span>
        <span class="tape-wallet">${esc(tr.wallet || "--")}</span>
        <span class="tape-time">${fmtTime(tr.ts)}</span>
      </div>`).join("");
  }

  // Build series data from live history OR bot position ticks fallback
  let seriesPts = (state.chartHistory.get(mint) || []).map((p) => ({
    time: p.time,
    value: state.chartMode === "price" ? p.priceUsd : p.mcapUsd,
  })).filter((p) => p.value > 0);

  if (seriesPts.length < 2 && pos?.ticks?.length) {
    const baseT = Math.floor(Date.now() / 1000) - pos.ticks.length * 30;
    seriesPts = pos.ticks.map((tk, i) => ({
      time: baseT + i * 30,
      value: state.chartMode === "price"
        ? Number(tk.price || 0)
        : Number(tk.price || 0) * 1_000_000_000,
    })).filter((p) => p.value > 0);
  }

  // Deduplicate ascending timestamps for LightweightCharts
  const dedup = [];
  for (const pt of seriesPts) {
    if (!dedup.length || pt.time > dedup[dedup.length - 1].time) {
      dedup.push(pt);
    } else if (pt.time === dedup[dedup.length - 1].time) {
      dedup[dedup.length - 1] = pt;
    }
  }

  renderPriceChart(dedup, pos, incremental);
}

function renderPriceChart(points, pos, incremental) {
  const lwContainer = document.getElementById("lw-chart");
  const fbCanvas = document.getElementById("fallback-chart");

  if (window.LightweightCharts) {
    lwContainer.hidden = false;
    fbCanvas.hidden = true;
    if (!state.lwChart) {
      state.lwChart = window.LightweightCharts.createChart(lwContainer, {
        layout: { background: { color: "#0b0e14" }, textColor: "#8b95a7" },
        grid: { vertLines: { color: "#151c29" }, horzLines: { color: "#151c29" } },
        rightPriceScale: { borderColor: "#1e2738" },
        timeScale: { borderColor: "#1e2738", timeVisible: true, secondsVisible: true },
        crosshair: { mode: 1 },
      });
      state.lwSeries = state.lwChart.addAreaSeries({
        lineColor: "#38bdf8",
        topColor: "rgba(56, 189, 248, 0.28)",
        bottomColor: "rgba(56, 189, 248, 0.02)",
        lineWidth: 2,
      });
      new ResizeObserver(() => {
        if (state.lwChart && lwContainer.clientWidth > 0) {
          state.lwChart.applyOptions({ width: lwContainer.clientWidth, height: lwContainer.clientHeight });
        }
      }).observe(lwContainer);
    }

    if (incremental && points.length > 0) {
      try {
        state.lwSeries.update(points[points.length - 1]);
      } catch {
        state.lwSeries.setData(points);
      }
    } else {
      state.lwSeries.setData(points);
      if (pos && points.length >= 2) {
        state.lwSeries.setMarkers([
          { time: points[0].time, position: "belowBar", color: "#10b981", shape: "arrowUp", text: `ENTRY ${fmtUsd(pos.costUsd)}` },
          ...(pos.status === "CLOSED" ? [{
            time: points[points.length - 1].time,
            position: "aboveBar",
            color: pos.pnlUsd >= 0 ? "#10b981" : "#ef4444",
            shape: "arrowDown",
            text: `EXIT ${pos.pnlUsd >= 0 ? "+" : ""}${fmtUsd(pos.pnlUsd)}`,
          }] : []),
        ]);
      } else {
        state.lwSeries.setMarkers([]);
      }
      state.lwChart.timeScale().fitContent();
    }
    return;
  }

  // Pure HTML5 Canvas Fallback (works 100% offline)
  lwContainer.hidden = true;
  fbCanvas.hidden = false;
  drawCanvasLineChart(fbCanvas, points);
}

function drawCanvasLineChart(canvas, points) {
  const rect = canvas.parentElement.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.max(300, rect.width) * dpr;
  canvas.height = Math.max(200, rect.height) * dpr;
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);
  const w = rect.width || 600;
  const h = rect.height || 360;

  ctx.fillStyle = "#0b0e14";
  ctx.fillRect(0, 0, w, h);

  if (points.length < 2) {
    ctx.fillStyle = "#5a657a";
    ctx.font = "13px monospace";
    ctx.fillText("Waiting for live price ticks...", 24, 40);
    return;
  }

  const vals = points.map((p) => p.value);
  const minV = Math.min(...vals);
  const maxV = Math.max(...vals);
  const span = maxV - minV || 1;
  const pad = { l: 16, r: 72, t: 20, b: 28 };
  const cw = w - pad.l - pad.r;
  const ch = h - pad.t - pad.b;

  ctx.strokeStyle = "#38bdf8";
  ctx.lineWidth = 2;
  ctx.beginPath();
  points.forEach((p, i) => {
    const x = pad.l + (i / (points.length - 1)) * cw;
    const y = pad.t + ch - ((p.value - minV) / span) * ch;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();

  ctx.fillStyle = "#8b95a7";
  ctx.font = "11px monospace";
  ctx.fillText(state.chartMode === "price" ? fmtPrice(maxV) : fmtUsd(maxV), w - pad.r + 6, pad.t + 10);
  ctx.fillText(state.chartMode === "price" ? fmtPrice(minV) : fmtUsd(minV), w - pad.r + 6, h - pad.b);
}

// ---------- View 3: Memecoin Quant Analytics ----------
function renderAnalytics() {
  const a = state.analytics;
  if (!a) return;
  const s = a.summary || {};

  // 1) Top KPI Strip
  const pfDisplay = s.profitFactor == null ? "∞" : Number(s.profitFactor).toFixed(2);
  const kpis = [
    { label: "Dollar Expectancy", val: (s.expectancyUsd >= 0 ? "+" : "") + fmtUsd(s.expectancyUsd) + "/tr", sub: `${s.closedTrades || 0} closed · ${s.openTrades || 0} open`, cls: s.expectancyUsd >= 0 ? "pos" : "neg" },
    { label: "Profit Factor", val: pfDisplay, sub: `GP ${fmtUsd(s.grossProfitUsd)} / GL ${fmtUsd(s.grossLossUsd)}`, cls: (s.profitFactor ?? 2) >= 1 ? "pos" : "neg" },
    { label: "Win Rate", val: `${Number(s.winRatePct || 0).toFixed(1)}%`, sub: `${s.wins || 0}W / ${s.losses || 0}L`, cls: "" },
    { label: "Avg Win / Avg Loss", val: `${fmtUsd(s.avgWinUsd)} / ${fmtUsd(s.avgLossUsd)}`, sub: `Net ${(s.netPnlUsd >= 0 ? "+" : "") + fmtUsd(s.netPnlUsd)}`, cls: s.netPnlUsd >= 0 ? "pos" : "neg" },
    { label: "Peak MFE (Best)", val: fmtPct(s.maxMfePct), sub: `Avg MFE ${fmtPct(s.avgMfePct)}`, cls: "pos" },
    { label: "Worst MAE (Dip)", val: fmtPct(s.worstMaePct), sub: `Avg MAE ${fmtPct(s.avgMaePct)}`, cls: "neg" },
  ];
  document.getElementById("quant-kpis").innerHTML = kpis.map((k) => `
    <div class="kpi-card">
      <span class="kpi-label">${k.label}</span>
      <span class="kpi-val ${k.cls}">${k.val}</span>
      <span class="kpi-sub">${k.sub}</span>
    </div>`).join("");

  // 2) MFE vs MAE Scatter
  drawMfeMaeScatter(a.mfeMae || []);

  // 3) Entry-Timing Leakage
  renderEntryLeakage(a.entryLeakage || []);

  // 4) Inline Trade P&L Sparkline Cards
  renderSparklineCards(a.positions || []);

  // 5) Risk-Basket Attribution & Adaptive Rules
  renderBaskets(a.baskets || []);
  renderAdaptiveRules(a.adaptiveRules || {});
}

function drawMfeMaeScatter(points) {
  const canvas = document.getElementById("mfe-mae-canvas");
  if (!canvas) return;
  const wrap = canvas.parentElement;
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(320, wrap.clientWidth || 520);
  const h = 290;
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);

  ctx.fillStyle = "#0b0e14";
  ctx.fillRect(0, 0, w, h);

  const pad = { l: 48, r: 22, t: 18, b: 34 };
  const cw = w - pad.l - pad.r;
  const ch = h - pad.t - pad.b;

  const minX = Math.min(-100, ...points.map((p) => p.maePct || 0));
  const maxX = 5;
  const minY = -5;
  const maxY = Math.max(150, ...points.map((p) => (p.mfePct || 0) * 1.15));

  const xOf = (v) => pad.l + ((v - minX) / (maxX - minX || 1)) * cw;
  const yOf = (v) => pad.t + ch - ((v - minY) / (maxY - minY || 1)) * ch;

  // Grid lines
  ctx.strokeStyle = "#182132";
  ctx.lineWidth = 1;
  for (const gx of [-100, -75, -50, -25, 0]) {
    const x = xOf(gx);
    ctx.beginPath(); ctx.moveTo(x, pad.t); ctx.lineTo(x, h - pad.b); ctx.stroke();
    ctx.fillStyle = "#5a657a"; ctx.font = "10px monospace";
    ctx.fillText(gx + "%", x - 14, h - 12);
  }
  const yStep = maxY > 250 ? 100 : 50;
  for (let gy = 0; gy <= maxY; gy += yStep) {
    const y = yOf(gy);
    ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(w - pad.r, y); ctx.stroke();
    ctx.fillStyle = "#5a657a"; ctx.font = "10px monospace";
    ctx.fillText("+" + gy + "%", 6, y + 3);
  }

  // Axis labels
  ctx.fillStyle = "#8b95a7";
  ctx.font = "10px sans-serif";
  ctx.fillText("← Worst Dip (MAE %)", pad.l + cw / 2 - 48, h - 2);

  state.scatterHitBoxes = [];
  for (const p of points) {
    const cx = xOf(p.maePct);
    const cy = yOf(p.mfePct);
    const color = p.status !== "CLOSED" ? "#38bdf8" : p.pnlUsd >= 0 ? "#10b981" : "#ef4444";

    ctx.beginPath();
    ctx.arc(cx, cy, 6.5, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.globalAlpha = 0.85;
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.strokeStyle = "#0b0e14";
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.fillStyle = "#e6edf3";
    ctx.font = "10px monospace";
    ctx.fillText(p.symbol, cx + 8, cy + 3);

    state.scatterHitBoxes.push({ cx, cy, r: 10, point: p });
  }
}

function renderEntryLeakage(rows) {
  const el = document.getElementById("leakage-list");
  if (!rows.length) {
    el.innerHTML = `<div class="empty-state">No spotted runners in snapshot yet.</div>`;
    return;
  }
  const maxMult = Math.max(5, ...rows.map((r) => r.peakMult || 1));
  el.innerHTML = rows.map((r) => {
    const isCaught = String(r.status).toLowerCase() === "caught";
    const widthPct = Math.min(100, ((r.peakMult || 0) / maxMult) * 100);
    const multTag = isCaught && r.chasedMult
      ? `Chased ${r.chasedMult}x · Peak ${r.peakMult}x`
      : `Missed ${r.peakMult}x (Now ${r.nowMult}x)`;
    return `
      <div class="leak-row">
        <div class="leak-top">
          <div>
            <span class="leak-sym">${esc(r.symbol)}</span>
            <span class="pill ${isCaught ? "pill-cyan" : "pill-gold"}">${esc(r.status)}</span>
          </div>
          <span class="num ${isCaught ? "neg" : "pos"}" style="font-weight:700">${multTag}</span>
        </div>
        <div class="leak-bar-track"><div class="leak-bar-fill ${isCaught ? "caught" : ""}" style="width:${widthPct.toFixed(1)}%"></div></div>
        <div class="leak-meta">
          <span>First: ${fmtUsd(r.firstMcap)} ${r.entryMcap ? `→ Entry: ${fmtUsd(r.entryMcap)}` : ""} → Peak: ${fmtUsd(r.peakMcap)} → Now: ${fmtUsd(r.nowMcap)}</span>
          <span>
            <a class="link-btn" href="${esc(r.dexUrl)}" target="_blank" rel="noopener">Dex</a>
            <a class="link-btn" href="${esc(r.pumpUrl)}" target="_blank" rel="noopener">Pump</a>
          </span>
        </div>
        ${r.why ? `<div class="leak-why">${esc(r.why)}</div>` : ""}
      </div>`;
  }).join("");
}

function renderSparklineCards(positions) {
  const el = document.getElementById("spark-grid");
  if (!positions.length) {
    el.innerHTML = `<div class="empty-state">No open or closed trades in snapshot yet.</div>`;
    return;
  }
  el.innerHTML = positions.map((p, idx) => {
    const win = p.pnlUsd >= 0;
    const basketCls = p.riskBasket === "gold" ? "pill-gold" : p.riskBasket === "standard" ? "pill-cyan" : p.riskBasket === "lotto" ? "pill-purple" : "pill-muted";
    return `
      <div class="spark-card">
        <div class="spark-top">
          <div>
            <strong style="font-size:13px">${esc(p.symbol)}</strong>
            <span class="pill ${basketCls}">${esc((p.riskBasket || "legacy").toUpperCase())}</span>
            <span class="pill pill-muted">${esc(p.status)}</span>
          </div>
          <span class="num ${win ? "pos" : "neg"}" style="font-weight:800">${win ? "+" : ""}${fmtUsd(p.pnlUsd)}</span>
        </div>
        <canvas class="spark-canvas" id="spark-${idx}"></canvas>
        <div class="spark-stats">
          <div><span class="acct-label">MFE</span><div class="pos">${fmtPct(p.mfePct)}</div></div>
          <div><span class="acct-label">MAE</span><div class="neg">${fmtPct(p.maePct)}</div></div>
          <div><span class="acct-label">HOLD</span><div>${Number(p.holdMinutes || 0).toFixed(1)}m</div></div>
        </div>
        <div class="tc-links">
          <a class="link-btn" href="${esc(p.dexUrl)}" target="_blank" rel="noopener">Dex</a>
          <a class="link-btn" href="${esc(p.pumpUrl)}" target="_blank" rel="noopener">Pump</a>
          <a class="link-btn" href="${esc(p.solscanUrl)}" target="_blank" rel="noopener">Solscan</a>
          <button class="link-btn primary" data-chart-mint="${esc(p.mint)}">Chart</button>
        </div>
      </div>`;
  }).join("");

  // Draw each sparkline canvas
  positions.forEach((p, idx) => {
    const canvas = document.getElementById(`spark-${idx}`);
    if (canvas) drawSparkline(canvas, p.ticks || [], p.pnlUsd >= 0);
  });
}

function drawSparkline(canvas, ticks, isWin) {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || 240;
  const h = 62;
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);

  const vals = ticks.length ? ticks.map((t) => Number(t.pctFromEntry || 0)) : [0, 0];
  const minV = Math.min(0, ...vals);
  const maxV = Math.max(5, ...vals);
  const span = maxV - minV || 1;
  const pad = 6;
  const yOf = (v) => pad + (h - pad * 2) - ((v - minV) / span) * (h - pad * 2);

  // Zero line
  const y0 = yOf(0);
  ctx.strokeStyle = "rgba(139, 149, 167, 0.25)";
  ctx.setLineDash([3, 3]);
  ctx.beginPath(); ctx.moveTo(0, y0); ctx.lineTo(w, y0); ctx.stroke();
  ctx.setLineDash([]);

  const stroke = isWin ? "#10b981" : "#ef4444";
  const fill = isWin ? "rgba(16, 185, 129, 0.16)" : "rgba(239, 68, 68, 0.16)";

  ctx.beginPath();
  vals.forEach((v, i) => {
    const x = vals.length === 1 ? w : (i / (vals.length - 1)) * w;
    const y = yOf(v);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.strokeStyle = stroke;
  ctx.lineWidth = 1.8;
  ctx.stroke();

  ctx.lineTo(w, y0);
  ctx.lineTo(0, y0);
  ctx.closePath();
  ctx.fillStyle = fill;
  ctx.fill();
}

function renderBaskets(baskets) {
  const el = document.getElementById("basket-table-wrap");
  el.innerHTML = `
    <table class="data-table">
      <thead>
        <tr>
          <th>Basket</th>
          <th class="num">Size</th>
          <th class="num">Trades</th>
          <th class="num">Win %</th>
          <th class="num">Expectancy</th>
          <th class="num">ROI</th>
          <th class="num">Net PnL</th>
        </tr>
      </thead>
      <tbody>
        ${baskets.map((b) => `
          <tr>
            <td><strong>${esc(b.basket.toUpperCase())}</strong></td>
            <td class="num">${fmtUsd(b.baseSizeUsd)} ×${Number(b.sizeMult || 1).toFixed(2)}</td>
            <td class="num">${b.trades} (${b.open} open)</td>
            <td class="num">${Number(b.winRatePct || 0).toFixed(1)}%</td>
            <td class="num ${b.expectancyUsd >= 0 ? "pos" : "neg"}">${b.expectancyUsd >= 0 ? "+" : ""}${fmtUsd(b.expectancyUsd)}</td>
            <td class="num ${b.roiPct >= 0 ? "pos" : "neg"}">${fmtPct(b.roiPct)}</td>
            <td class="num ${b.netPnlUsd >= 0 ? "pos" : "neg"}" style="font-weight:700">${b.netPnlUsd >= 0 ? "+" : ""}${fmtUsd(b.netPnlUsd)}</td>
          </tr>`).join("")}
      </tbody>
    </table>`;
}

function renderAdaptiveRules(ar) {
  const sub = document.getElementById("adaptive-sub");
  sub.textContent = ar.lastTuningAt
    ? `Last auto-tuning pass: ${ar.lastTuningAt}`
    : "Active parameter overrides and recent auto-tuning adjustments";

  const overrides = ar.activeOverrides || [];
  const wrap = document.getElementById("adaptive-wrap");
  if (!overrides.length) {
    wrap.innerHTML = `<div class="empty-state">No adaptive overrides in snapshot yet.</div>`;
    return;
  }
  wrap.innerHTML = `
    <div class="override-list">
      ${overrides.map((o) => `
        <div class="override-item">
          <div>
            <strong>${esc(o.label || o.param)}</strong>
            <div style="color:var(--text-muted);font-family:var(--mono);font-size:10px">${esc(o.param)}</div>
          </div>
          <div class="num">
            <span style="color:var(--text-muted)">${esc(o.configured)}</span>
            <span> → </span>
            <span class="${o.adapted ? "pill pill-cyan" : "pill pill-muted"}">${esc(o.active)}</span>
          </div>
        </div>`).join("")}
    </div>`;
}

// ---------- UI Bindings ----------
function switchView(viewName) {
  state.activeView = viewName;
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.view === viewName));
  document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === "view-" + viewName));
  if (viewName === "pulse") {
    renderPulse();
    renderVirtualizedTape();
  } else if (viewName === "chart") {
    renderChartSwitcher();
    renderChartView();
  } else if (viewName === "analytics") {
    renderAnalytics();
  }
}

function bindUI() {
  document.querySelectorAll(".tab").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.view));
  });

  document.getElementById("search-input").addEventListener("input", (e) => {
    state.search = e.target.value;
    renderPulse();
    renderVirtualizedTape();
  });

  document.getElementById("source-filter").addEventListener("change", (e) => {
    state.sourceFilter = e.target.value;
    renderPulse();
  });

  document.getElementById("tape-viewport").addEventListener("scroll", () => {
    renderVirtualizedTape();
  });

  // Delegated clicks for "Live Chart" buttons, tape rows, and chart switcher chips
  document.addEventListener("click", (e) => {
    const target = e.target.closest("[data-chart-mint]");
    if (target) {
      openTokenChart(target.dataset.chartMint);
    }
  });

  // Copy mint on click
  document.getElementById("chart-mint").addEventListener("click", (e) => {
    const full = e.target.dataset.fullMint;
    if (full && navigator.clipboard) {
      navigator.clipboard.writeText(full).then(() => showToast("Copied mint: " + full));
    }
  });

  // Chart mode toggle (MCap vs Price)
  document.querySelectorAll(".seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.chartMode = btn.dataset.mode;
      document.querySelectorAll(".seg-btn").forEach((b) => b.classList.toggle("active", b === btn));
      renderChartView();
    });
  });

  // Import snapshot JSON
  document.getElementById("import-file").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const fd = new FormData();
    fd.append("file", file);
    try {
      const res = await fetch("/api/import-snapshot", { method: "POST", body: fd });
      const data = await res.json();
      if (data.ok) {
        showToast(`Imported snapshot (${data.positions} positions, ${data.runners} runners)`);
        const snap = await (await fetch("/api/snapshot")).json();
        hydrateSnapshot(snap);
      } else {
        showToast("Import failed: " + (data.error || "Unknown error"));
      }
    } catch (err) {
      showToast("Import error: " + err.message);
    }
    e.target.value = "";
  });

  // Scatter plot hover tooltip
  const scatter = document.getElementById("mfe-mae-canvas");
  const tip = document.getElementById("scatter-tooltip");
  scatter.addEventListener("mousemove", (e) => {
    const rect = scatter.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    let hit = null;
    for (const box of state.scatterHitBoxes) {
      const d = Math.hypot(mx - box.cx, my - box.cy);
      if (d <= box.r) { hit = box.point; break; }
    }
    if (!hit) { tip.hidden = true; return; }
    tip.hidden = false;
    tip.style.left = Math.min(rect.width - 190, mx + 12) + "px";
    tip.style.top = Math.max(8, my - 12) + "px";
    tip.innerHTML = `
      <div><strong>${esc(hit.symbol)}</strong> (${esc(hit.riskBasket.toUpperCase())})</div>
      <div class="pos">Peak MFE: ${fmtPct(hit.mfePct)}</div>
      <div class="neg">Worst MAE: ${fmtPct(hit.maePct)}</div>
      <div class="${hit.pnlUsd >= 0 ? "pos" : "neg"}">PnL: ${hit.pnlUsd >= 0 ? "+" : ""}${fmtUsd(hit.pnlUsd)}</div>
      <div style="color:#8b95a7">Hold: ${hit.holdMinutes}m · ${esc(hit.regimeState)}</div>`;
  });
  scatter.addEventListener("mouseleave", () => { tip.hidden = true; });

  // Keyboard shortcuts
  document.addEventListener("keydown", (e) => {
    if (e.target.tagName === "INPUT" || e.target.tagName === "SELECT") return;
    if (e.key === "1") switchView("pulse");
    if (e.key === "2") switchView("chart");
    if (e.key === "3") switchView("analytics");
    if (e.key === "/") {
      e.preventDefault();
      document.getElementById("search-input").focus();
    }
  });
}

boot();
