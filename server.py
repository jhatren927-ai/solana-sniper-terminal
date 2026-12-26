"""Real-Time WebSocket Solana Memecoin Trading Terminal Backend."""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
import time
from collections import deque
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Dict, List, Optional, Set

import httpx
import uvicorn
import websockets
from fastapi import FastAPI, Request, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from analytics import (
    TokenStateStore,
    TradeTapeRingBuffer,
    compute_quant_analytics,
    load_initial_snapshot,
    safe_float,
    safe_int,
)

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
log = logging.getLogger("solana-terminal")

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
BUNDLED_SNAPSHOT = BASE_DIR / "data" / "latest_snapshot.json"
PUMPPORTAL_WS_URL = "wss://pumpportal.fun/api/data"
DEXSCREENER_TOKENS_URL = "https://api.dexscreener.com/tokens/v1/solana/"
WSOL_MINT = "So11111111111111111111111111111111111111112"


class TerminalState:
    """In-memory normalized state store, ring buffer, and WS fan-out coordinator."""

    def __init__(self) -> None:
        self.tokens = TokenStateStore(max_tokens=180)
        self.tape = TradeTapeRingBuffer(maxlen=400)
        self.clients: Set[WebSocket] = set()
        self.client_watches: Dict[WebSocket, Set[str]] = {}
        self.auto_watched: deque[str] = deque(maxlen=12)
        self._subscribed_mints: Set[str] = set()
        self._pending_events: List[Dict[str, Any]] = []
        self._tick_timestamps: deque[float] = deque(maxlen=2000)

        self.sol_usd: float = 150.0
        self.pump_connected: bool = False
        self.pump_last_msg_ts: float = 0.0
        self.dex_last_poll_ts: float = 0.0
        self.total_ticks: int = 0

        self.bot_snapshot: Dict[str, Any] = {}
        self.bot_source: str = "init"
        self.bot_analytics: Dict[str, Any] = {}
        self._snapshot_file_path: Optional[Path] = None
        self._snapshot_mtime: float = 0.0
        self._pump_ws: Any = None

    def load_bot_snapshot(
        self,
        snapshot_path: Optional[Path] = None,
        db_path: Optional[Path] = None,
    ) -> None:
        env_snap = os.environ.get("SNIPER_SNAPSHOT_PATH")
        env_db = os.environ.get("SNIPER_DB_PATH")
        s_path = snapshot_path or (Path(env_snap) if env_snap else None)
        d_path = db_path or (Path(env_db) if env_db else None)

        data, source = load_initial_snapshot(
            snapshot_path=s_path,
            db_path=d_path,
            bundled_path=BUNDLED_SNAPSHOT,
        )
        self.apply_bot_snapshot(data, source=source)

        # Track file mtime if reading from a live local snapshot
        for candidate in (s_path, Path("/workspace/solana-sniper/data/dashboard_latest.json")):
            if candidate and candidate.exists():
                self._snapshot_file_path = candidate
                self._snapshot_mtime = candidate.stat().st_mtime
                break

    def apply_bot_snapshot(self, data: Dict[str, Any], source: str = "imported") -> None:
        self.bot_snapshot = data
        self.bot_source = source
        if safe_float(data.get("solUsd"), 0.0) > 0:
            self.sol_usd = safe_float(data.get("solUsd"), self.sol_usd)
        self.bot_analytics = compute_quant_analytics(data)
        self._seed_tokens_from_snapshot(data)
        self.queue_event({
            "type": "bot.snapshot",
            "bot": self.build_bot_payload(),
            "analytics": self.bot_analytics,
        })

    def _seed_tokens_from_snapshot(self, data: Dict[str, Any]) -> None:
        protected = self.protected_mints()
        # Seed from scannedTokens
        for t in data.get("scannedTokens") or []:
            mint = t.get("mintFull") or t.get("mint") or ""
            if len(mint) < 20:
                continue
            self.tokens.upsert(
                mint,
                {
                    "symbol": t.get("symbol") or mint[:6],
                    "name": t.get("name") or t.get("symbol") or mint[:6],
                    "mcapUsd": safe_float(t.get("mcap"), 0.0),
                    "liqUsd": safe_float(t.get("liq"), 0.0),
                    "vol5mUsd": safe_float(t.get("vol5m"), 0.0),
                    "vol1hUsd": safe_float(t.get("vol1h"), 0.0),
                    "buys5m": safe_int(t.get("buys5m"), 0),
                    "sells5m": safe_int(t.get("sells5m"), 0),
                    "top10Pct": t.get("top10"),
                    "whaleDumpPct": t.get("singleWhaleDumpPct"),
                    "smartWalletHits": safe_int(t.get("smartWalletHits"), 0),
                    "decision": t.get("decision"),
                    "strategy": t.get("strategy"),
                    "dexUrl": t.get("dexUrl") or f"https://dexscreener.com/solana/{mint}",
                    "pumpUrl": t.get("pumpUrl") or f"https://pump.fun/coin/{mint}",
                    "solscanUrl": t.get("solscanUrl") or f"https://solscan.io/token/{mint}",
                    "source": "bot_scan",
                },
                protected_mints=protected,
            )

        # Seed from runners
        for r in data.get("runners") or []:
            mint = r.get("mint") or ""
            if len(mint) < 20:
                continue
            self.tokens.upsert(
                mint,
                {
                    "symbol": r.get("sym") or mint[:6],
                    "name": r.get("sym") or mint[:6],
                    "mcapUsd": safe_float(r.get("nowMcap"), safe_float(r.get("peakMcap"), 0.0)),
                    "dexUrl": r.get("dexUrl") or f"https://dexscreener.com/solana/{mint}",
                    "pumpUrl": r.get("pumpUrl") or f"https://pump.fun/coin/{mint}",
                    "solscanUrl": r.get("solscanUrl") or f"https://solscan.io/token/{mint}",
                    "decision": r.get("status"),
                    "source": "runner",
                },
                protected_mints=protected,
            )

        # Seed from positions
        for p in data.get("positions") or []:
            mint = p.get("mint") or ""
            if len(mint) < 20:
                continue
            self.tokens.upsert(
                mint,
                {
                    "symbol": p.get("symbol") or mint[:6],
                    "name": p.get("symbol") or mint[:6],
                    "mcapUsd": safe_float(p.get("mcapUsd"), 0.0),
                    "priceUsd": safe_float(p.get("markPrice"), 0.0),
                    "liqUsd": safe_float(p.get("liqUsd"), 0.0),
                    "vol5mUsd": safe_float(p.get("vol5mUsd"), 0.0),
                    "vol1hUsd": safe_float(p.get("vol1hUsd"), 0.0),
                    "buys5m": safe_int(p.get("buys5m"), 0),
                    "sells5m": safe_int(p.get("sells5m"), 0),
                    "top10Pct": p.get("top10Pct"),
                    "whaleDumpPct": p.get("whaleDumpPct"),
                    "dexUrl": p.get("dexUrl") or f"https://dexscreener.com/solana/{mint}",
                    "pumpUrl": p.get("pumpUrl") or f"https://pump.fun/coin/{mint}",
                    "solscanUrl": p.get("solscanUrl") or f"https://solscan.io/token/{mint}",
                    "decision": f"POS:{p.get('status', 'CLOSED')}",
                    "source": "position",
                },
                protected_mints=protected,
            )

    def watched_mints(self) -> Set[str]:
        mints: Set[str] = set(self.auto_watched)
        for ws_mints in self.client_watches.values():
            mints.update(ws_mints)
        return mints

    def protected_mints(self) -> Set[str]:
        mints = self.watched_mints()
        for p in self.bot_snapshot.get("positions") or []:
            if p.get("mint"):
                mints.add(p["mint"])
        return mints

    def record_tick(self) -> None:
        now = time.time()
        self.total_ticks += 1
        self._tick_timestamps.append(now)

    def ticks_per_sec(self) -> float:
        now = time.time()
        cutoff = now - 5.0
        while self._tick_timestamps and self._tick_timestamps[0] < cutoff:
            self._tick_timestamps.popleft()
        return round(len(self._tick_timestamps) / 5.0, 1)

    def queue_event(self, event: Dict[str, Any]) -> None:
        self._pending_events.append(event)
        if len(self._pending_events) > 500:
            self._pending_events = self._pending_events[-500:]

    def drain_events(self) -> List[Dict[str, Any]]:
        if not self._pending_events:
            return []
        events = self._pending_events
        self._pending_events = []
        return events

    def build_meta(self) -> Dict[str, Any]:
        return {
            "solUsd": round(self.sol_usd, 2),
            "pumpConnected": self.pump_connected,
            "ticksPerSec": self.ticks_per_sec(),
            "totalTicks": self.total_ticks,
            "tokensTracked": len(self.tokens),
            "tapeCount": len(self.tape),
            "botSource": self.bot_source,
            "serverTime": int(time.time() * 1000),
        }

    def build_bot_payload(self) -> Dict[str, Any]:
        s = self.bot_snapshot
        return {
            "generatedAt": s.get("generatedAt", ""),
            "startingBankroll": safe_float(s.get("startingBankroll"), 200.0),
            "cashUsd": safe_float(s.get("cashUsd"), 200.0),
            "openLiqValueUsd": safe_float(s.get("openLiqValueUsd"), 0.0),
            "equityUsd": safe_float(s.get("equityUsd"), 200.0),
            "realizedTodayUsd": safe_float(s.get("realizedTodayUsd"), 0.0),
            "dailyCapUsd": safe_float(s.get("dailyCapUsd"), 40.0),
            "counts": s.get("counts") or {},
            "tape": s.get("tape") or [],
        }

    def build_full_snapshot(self) -> Dict[str, Any]:
        return {
            "meta": self.build_meta(),
            "pulse": self.tokens.pulse_columns(limit_per_col=45),
            "tape": self.tape.recent(limit=400),
            "bot": self.build_bot_payload(),
            "analytics": self.bot_analytics,
        }

    def handle_pumpportal_message(self, msg: Dict[str, Any]) -> None:
        """Process one decoded JSON message from PumpPortal WebSocket."""
        mint = msg.get("mint")
        if not mint or not isinstance(mint, str):
            return

        now = time.time()
        self.pump_last_msg_ts = now
        self.record_tick()

        tx_type = str(msg.get("txType") or "").lower()
        mcap_sol = safe_float(msg.get("marketCapSol"), 0.0)
        mcap_usd = round(mcap_sol * self.sol_usd, 2) if mcap_sol > 0 else None
        sol_amt = safe_float(msg.get("solAmount"), 0.0)
        usd_amt = round(sol_amt * self.sol_usd, 2) if sol_amt > 0 else 0.0
        v_sol = safe_float(msg.get("vSolInBondingCurve"), 0.0)
        liq_usd = round(v_sol * self.sol_usd * 2.0, 2) if v_sol > 0 else None
        # Estimate price from mcap / 1B pump.fun supply
        price_usd = (mcap_usd / 1_000_000_000.0) if (mcap_usd and mcap_usd > 0) else None

        existing = self.tokens.get(mint)
        symbol = (msg.get("symbol") or (existing["symbol"] if existing else mint[:6])).strip()
        name = (msg.get("name") or (existing["name"] if existing else symbol)).strip()

        patch: Dict[str, Any] = {
            "symbol": symbol,
            "name": name,
            "source": "pumpportal",
        }
        if mcap_usd is not None and mcap_usd > 0:
            patch["mcapUsd"] = mcap_usd
        if price_usd is not None and price_usd > 0:
            patch["priceUsd"] = price_usd
        if liq_usd is not None and liq_usd > 0:
            patch["liqUsd"] = liq_usd
        if usd_amt > 0:
            patch["lastTradeUsd"] = usd_amt

        if tx_type == "create":
            patch["createdAt"] = now
            patch["buys5m"] = 1
            patch["vol5mUsd"] = usd_amt
            tok = self.tokens.upsert(mint, patch, protected_mints=self.protected_mints())
            if mint not in self.auto_watched:
                self.auto_watched.append(mint)
            self.queue_event({"type": "token.new", "token": tok})
        elif tx_type == "migrate" or msg.get("pool") == "raydium":
            patch["migrated"] = True
            tok = self.tokens.upsert(mint, patch, protected_mints=self.protected_mints())
            self.queue_event({"type": "migration", "token": tok})
        else:
            # buy or sell trade tick
            if existing:
                if tx_type == "buy":
                    patch["buys5m"] = safe_int(existing.get("buys5m"), 0) + 1
                elif tx_type == "sell":
                    patch["sells5m"] = safe_int(existing.get("sells5m"), 0) + 1
                patch["vol5mUsd"] = round(safe_float(existing.get("vol5mUsd"), 0.0) + usd_amt, 2)
            tok = self.tokens.upsert(mint, patch, protected_mints=self.protected_mints())
            self.queue_event({"type": "token.update", "token": tok})

        # Append to bounded ring buffer for Virtualized Order Tape
        side = tx_type.upper() if tx_type in ("buy", "sell", "create", "migrate") else "TRADE"
        trader = str(msg.get("traderPublicKey") or "")
        trade_event = {
            "id": f"{int(now * 1000)}-{self.total_ticks}",
            "ts": int(now * 1000),
            "mint": mint,
            "symbol": symbol,
            "side": side,
            "solAmount": round(sol_amt, 4),
            "usdAmount": round(usd_amt, 2),
            "mcapUsd": round(mcap_usd or safe_float(tok.get("mcapUsd"), 0.0), 2),
            "priceUsd": price_usd or safe_float(tok.get("priceUsd"), 0.0),
            "wallet": f"{trader[:4]}..{trader[-4:]}" if len(trader) >= 8 else trader,
            "signature": msg.get("signature") or "",
        }
        self.tape.append(trade_event)
        self.queue_event({"type": "trade.tick", "trade": trade_event})

    async def sync_pump_subscriptions(self) -> None:
        """Ensure PumpPortal WS is subscribed to all currently watched mints."""
        ws = self._pump_ws
        if ws is None or not self.pump_connected:
            return
        desired = self.watched_mints()
        to_add = list(desired - self._subscribed_mints)
        to_remove = list(self._subscribed_mints - desired)
        try:
            if to_add:
                await ws.send(json.dumps({"method": "subscribeTokenTrade", "keys": to_add}))
                self._subscribed_mints.update(to_add)
            if to_remove:
                await ws.send(json.dumps({"method": "unsubscribeTokenTrade", "keys": to_remove}))
                self._subscribed_mints.difference_update(to_remove)
        except Exception as exc:
            log.debug("Failed syncing PumpPortal subscriptions: %s", exc)


state = TerminalState()


async def pumpportal_loop() -> None:
    """Connect to PumpPortal live WebSocket with exponential backoff reconnect."""
    backoff = 1.0
    while True:
        try:
            log.info("Connecting to PumpPortal WS: %s", PUMPPORTAL_WS_URL)
            async with websockets.connect(
                PUMPPORTAL_WS_URL,
                ping_interval=20,
                ping_timeout=20,
                close_timeout=5,
                max_size=2_000_000,
            ) as ws:
                state._pump_ws = ws
                state.pump_connected = True
                state._subscribed_mints.clear()
                backoff = 1.0
                await ws.send(json.dumps({"method": "subscribeNewToken"}))
                await ws.send(json.dumps({"method": "subscribeMigration"}))
                await state.sync_pump_subscriptions()
                log.info("PumpPortal WS connected and subscribed.")

                last_sync = time.time()
                async for raw in ws:
                    try:
                        msg = json.loads(raw)
                        if isinstance(msg, dict):
                            state.handle_pumpportal_message(msg)
                    except json.JSONDecodeError:
                        continue
                    if time.time() - last_sync >= 2.0:
                        await state.sync_pump_subscriptions()
                        last_sync = time.time()
        except asyncio.CancelledError:
            state.pump_connected = False
            state._pump_ws = None
            raise
        except Exception as exc:
            state.pump_connected = False
            state._pump_ws = None
            log.warning("PumpPortal WS disconnected (%s). Reconnecting in %.1fs...", exc, backoff)
            await asyncio.sleep(backoff)
            backoff = min(backoff * 2.0, 30.0)


async def dexscreener_loop() -> None:
    """Enrich watched/active tokens + SOL/USD price from DexScreener every 4.5s."""
    async with httpx.AsyncClient(timeout=8.0) as client:
        while True:
            try:
                # 1) Refresh SOL/USD price periodically
                mints_to_fetch: List[str] = []
                watched = list(state.watched_mints())
                mints_to_fetch.extend(watched[:15])
                for tok in state.tokens.all_tokens():
                    m = tok["mint"]
                    if m not in mints_to_fetch and len(m) >= 30:
                        mints_to_fetch.append(m)
                    if len(mints_to_fetch) >= 28:
                        break
                if WSOL_MINT not in mints_to_fetch:
                    mints_to_fetch.append(WSOL_MINT)

                if mints_to_fetch:
                    url = DEXSCREENER_TOKENS_URL + ",".join(mints_to_fetch[:30])
                    resp = await client.get(url)
                    if resp.status_code == 200:
                        pairs = resp.json()
                        if isinstance(pairs, list):
                            best_by_mint: Dict[str, Dict[str, Any]] = {}
                            for pair in pairs:
                                base = pair.get("baseToken") or {}
                                m = base.get("address")
                                if not m:
                                    continue
                                if m == WSOL_MINT:
                                    px = safe_float(pair.get("priceUsd"), 0.0)
                                    if 10.0 <= px <= 2000.0:
                                        state.sol_usd = px
                                    continue
                                liq = safe_float((pair.get("liquidity") or {}).get("usd"), 0.0)
                                prev = best_by_mint.get(m)
                                if prev is None or liq > safe_float((prev.get("liquidity") or {}).get("usd"), 0.0):
                                    best_by_mint[m] = pair

                            protected = state.protected_mints()
                            for m, pair in best_by_mint.items():
                                base = pair.get("baseToken") or {}
                                txns5m = (pair.get("txns") or {}).get("m5") or {}
                                vol = pair.get("volume") or {}
                                mcap = safe_float(pair.get("marketCap"), safe_float(pair.get("fdv"), 0.0))
                                liq = safe_float((pair.get("liquidity") or {}).get("usd"), 0.0)
                                price = safe_float(pair.get("priceUsd"), 0.0)
                                dex_id = str(pair.get("dexId") or "").lower()
                                migrated = dex_id in ("raydium", "pumpswap", "meteora", "orca")
                                patch = {
                                    "symbol": base.get("symbol") or None,
                                    "name": base.get("name") or None,
                                    "mcapUsd": round(mcap, 2) if mcap > 0 else None,
                                    "priceUsd": price if price > 0 else None,
                                    "liqUsd": round(liq, 2) if liq > 0 else None,
                                    "vol5mUsd": round(safe_float(vol.get("m5"), 0.0), 2),
                                    "vol1hUsd": round(safe_float(vol.get("h1"), 0.0), 2),
                                    "buys5m": safe_int(txns5m.get("buys"), 0),
                                    "sells5m": safe_int(txns5m.get("sells"), 0),
                                    "dexUrl": pair.get("url") or f"https://dexscreener.com/solana/{m}",
                                    "migrated": migrated or None,
                                }
                                tok = state.tokens.upsert(m, patch, protected_mints=protected)
                                state.queue_event({"type": "token.update", "token": tok})
                            state.dex_last_poll_ts = time.time()
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                log.debug("DexScreener poll error: %s", exc)

            await asyncio.sleep(4.5)


async def broadcast_batch_loop() -> None:
    """Batch delta events every 300ms and broadcast to all connected WS clients."""
    last_stats = 0.0
    while True:
        try:
            await asyncio.sleep(0.30)
            events = state.drain_events()
            now = time.time()
            if not events and (now - last_stats) < 2.0:
                continue
            if not state.clients:
                continue

            payload = json.dumps({
                "type": "batch",
                "events": events,
                "meta": state.build_meta(),
            })
            last_stats = now

            dead: List[WebSocket] = []
            for ws in list(state.clients):
                try:
                    await ws.send_text(payload)
                except Exception:
                    dead.append(ws)
            for ws in dead:
                state.clients.discard(ws)
                state.client_watches.pop(ws, None)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            log.debug("Broadcast batch error: %s", exc)


async def bot_snapshot_watcher_loop() -> None:
    """Watch local dashboard_latest.json for mtime changes and push updates live."""
    while True:
        try:
            await asyncio.sleep(5.0)
            path = state._snapshot_file_path
            if path and path.exists():
                mtime = path.stat().st_mtime
                if mtime > state._snapshot_mtime:
                    data = json.loads(path.read_text(encoding="utf-8"))
                    if isinstance(data, dict):
                        state._snapshot_mtime = mtime
                        state.apply_bot_snapshot(data, source="local_bot_snapshot")
                        log.info("Reloaded updated bot snapshot from %s", path)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            log.debug("Snapshot watcher error: %s", exc)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    state.load_bot_snapshot()
    tasks: List[asyncio.Task[Any]] = [
        asyncio.create_task(broadcast_batch_loop(), name="broadcast_batch"),
        asyncio.create_task(bot_snapshot_watcher_loop(), name="snapshot_watcher"),
    ]
    if os.environ.get("TERMINAL_DISABLE_EXTERNAL") != "1":
        tasks.append(asyncio.create_task(pumpportal_loop(), name="pumpportal_ws"))
        tasks.append(asyncio.create_task(dexscreener_loop(), name="dexscreener_poll"))
    try:
        yield
    finally:
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


app = FastAPI(title="Solana Memecoin Trading Terminal", lifespan=lifespan)
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


@app.get("/")
async def index() -> FileResponse:
    return FileResponse(str(STATIC_DIR / "index.html"))


@app.get("/api/health")
async def health() -> Dict[str, Any]:
    return {"ok": True, "meta": state.build_meta()}


@app.get("/api/snapshot")
async def get_snapshot() -> JSONResponse:
    return JSONResponse(state.build_full_snapshot())


@app.get("/api/token/{mint}")
async def get_token_detail(mint: str) -> JSONResponse:
    tok = state.tokens.get(mint)
    pos = next((p for p in (state.bot_analytics.get("positions") or []) if p.get("mint") == mint), None)
    return JSONResponse({
        "token": tok,
        "history": state.tokens.history(mint),
        "tape": state.tape.for_mint(mint, limit=120),
        "position": pos,
    })


@app.post("/api/import-snapshot")
async def import_snapshot(request: Request, file: Optional[UploadFile] = None) -> JSONResponse:
    """Import a fresh dashboard_latest.json via JSON body or multipart file upload."""
    try:
        if file is not None:
            raw = await file.read()
            data = json.loads(raw.decode("utf-8"))
        else:
            ctype = request.headers.get("content-type", "")
            if "multipart/form-data" in ctype:
                form = await request.form()
                upload = form.get("file")
                if upload is None:
                    return JSONResponse({"ok": False, "error": "Missing file field"}, status_code=400)
                raw = await upload.read()  # type: ignore[union-attr]
                data = json.loads(raw.decode("utf-8"))
            else:
                data = await request.json()

        if not isinstance(data, dict):
            return JSONResponse({"ok": False, "error": "Snapshot must be a JSON object"}, status_code=400)

        state.apply_bot_snapshot(data, source="uploaded_snapshot")
        return JSONResponse({
            "ok": True,
            "generatedAt": data.get("generatedAt", ""),
            "positions": len(data.get("positions") or []),
            "runners": len(data.get("runners") or []),
        })
    except Exception as exc:
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)


@app.websocket("/ws/live")
async def ws_live(websocket: WebSocket) -> None:
    await websocket.accept()
    state.clients.add(websocket)
    state.client_watches[websocket] = set()
    try:
        # Send immediate hello + meta handshake
        await websocket.send_text(json.dumps({
            "type": "hello",
            "meta": state.build_meta(),
        }))
        while True:
            raw = await websocket.receive_text()
            try:
                cmd = json.loads(raw)
            except json.JSONDecodeError:
                continue
            action = cmd.get("action")
            mint = cmd.get("mint")
            if action == "watch" and isinstance(mint, str) and len(mint) >= 16:
                state.client_watches[websocket].add(mint)
                await state.sync_pump_subscriptions()
                await websocket.send_text(json.dumps({
                    "type": "watch.ack",
                    "mint": mint,
                    "token": state.tokens.get(mint),
                    "history": state.tokens.history(mint),
                    "tape": state.tape.for_mint(mint, limit=100),
                }))
            elif action == "unwatch" and isinstance(mint, str):
                state.client_watches[websocket].discard(mint)
                await state.sync_pump_subscriptions()
            elif action == "ping":
                await websocket.send_text(json.dumps({"type": "pong", "meta": state.build_meta()}))
    except WebSocketDisconnect:
        pass
    finally:
        state.clients.discard(websocket)
        state.client_watches.pop(websocket, None)
        await state.sync_pump_subscriptions()


def main() -> None:
    parser = argparse.ArgumentParser(description="Solana Memecoin Trading Terminal")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--db", default=None, help="Path to sniper.db")
    parser.add_argument("--snapshot", default=None, help="Path to dashboard_latest.json")
    args = parser.parse_args()
    if args.db:
        os.environ["SNIPER_DB_PATH"] = args.db
    if args.snapshot:
        os.environ["SNIPER_SNAPSHOT_PATH"] = args.snapshot
    uvicorn.run("server:app", host=args.host, port=args.port, reload=False, log_level="info")


if __name__ == "__main__":
    main()
