# Solana Sniper Terminal

A real-time WebSocket Solana memecoin trading terminal inspired by **Axiom Pulse**, **GMGN**, and **TradesViz** memecoin quant analytics — built with **zero Node.js build friction** (Python FastAPI + WebSockets + vanilla ES-module frontend).

## Features

- **Live Pulse (3-Column Axiom Board):** Real-time PumpPortal WebSocket (`wss://pumpportal.fun/api/data`) + 4.5s DexScreener delta enrichment split into **Early Bonding Curve (<$35k)**, **Graduating / Final Stretch ($35k–$69k with curve progress bar)**, and **Migrated / Post-Grad ($69k+)**.
- **Virtualized Live Order Tape:** Bounded 400-tick ring buffer with viewport virtualization (renders only visible rows, zero DOM bloat at high tick rates).
- **Live Token Chart & Order Flow:** Click any coin to subscribe to its live PumpPortal trade stream on **TradingView Lightweight Charts** (with an automatic offline HTML5 Canvas fallback), MCap/Price toggle, per-token buy/sell tape, and bot entry/exit markers.
- **Memecoin Quant Analytics (5 High-Signal Views):**
  - Inline Trade P&L Sparkline Cards
  - Interactive MFE vs. MAE Excursion Scatter Plot
  - Entry-Timing Leakage (`First-Seen → Entry / Peak / Now`)
  - Risk-Basket Attribution (`Gold` / `Standard` / `Lotto` / `Legacy`) + Dollar Expectancy & Profit Factor
  - Adaptive Rule Engine overrides & tuning log
- **One-Click Snapshot Sync:** Comes preloaded with `data/latest_snapshot.json` and supports live `Import JSON` (`POST /api/import-snapshot`) or local `sniper.db` / `dashboard_latest.json` auto-watching.

## Quick Start (Windows PC)

1. Clone the repo:
   ```bat
   git clone https://github.com/jhatren927-ai/solana-sniper-terminal.git
   cd solana-sniper-terminal
   ```
2. Double-click **`start.bat`** (auto-creates `.venv`, installs Python deps, starts the server on `http://localhost:8765`, and opens your browser).

## Quick Start (Linux / macOS)

```bash
git clone https://github.com/jhatren927-ai/solana-sniper-terminal.git
cd solana-sniper-terminal
chmod +x start.sh && ./start.sh
```

## Running Tests

```bash
.venv/bin/pytest -v
```


## Live URL (Chrome OS, iPhone, any browser, no install)

Open https://jhatren927-ai.github.io/solana-sniper-terminal/

This is the same terminal running in Direct Browser Live Mode: the browser opens its own WebSocket to PumpPortal (live launches and migrations) and polls DexScreener every 5 seconds (live mcap, liquidity, volume, buy/sell flow, SOL price). Nothing is installed and no server runs. On iPhone, use Share, then Add to Home Screen, to launch it like an app.

Bot paper-trading analytics load from the bundled docs/latest_snapshot.json. Use Import JSON to load a newer dashboard_latest.json; it is read locally in the browser and remembered on that device.

Note: PumpPortal currently requires a paid API key for per-token trade streams (subscribeTokenTrade). The browser still requests them, and when PumpPortal declines, the order tape shows live CREATE/MIGRATE events plus DexScreener 5-second buy/sell flow rows (labeled +NB / +NS, wallet column "5s flow"). The local FastAPI server (start.bat / start.sh) is unchanged.
