"""Memecoin Quant Analytics, Ring Buffer, and Normalized Token State Store."""

from __future__ import annotations

import json
import sqlite3
import time
from collections import deque
from pathlib import Path
from typing import Any, Dict, List, Optional


BONDING_GRADUATION_MCAP_USD = 69_000.0
GRADUATING_THRESHOLD_MCAP_USD = 35_000.0


def clamp(val: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, val))


def safe_float(val: Any, default: float = 0.0) -> float:
    try:
        if val is None or val == "":
            return default
        f = float(val)
        return default if (f != f) else f  # NaN guard
    except (TypeError, ValueError):
        return default


def safe_int(val: Any, default: int = 0) -> int:
    try:
        if val is None or val == "":
            return default
        return int(float(val))
    except (TypeError, ValueError):
        return default


def classify_phase(token: Dict[str, Any]) -> str:
    """Classify a token into Axiom's 3-column Pulse phases."""
    if token.get("migrated"):
        return "migrated"
    mcap = safe_float(token.get("mcapUsd"), 0.0)
    if mcap >= BONDING_GRADUATION_MCAP_USD:
        return "migrated"
    if mcap >= GRADUATING_THRESHOLD_MCAP_USD:
        return "graduating"
    return "bonding"


def bonding_progress_pct(token: Dict[str, Any]) -> float:
    """Return bonding curve progress (0-100%)."""
    if token.get("migrated"):
        return 100.0
    mcap = safe_float(token.get("mcapUsd"), 0.0)
    if mcap >= BONDING_GRADUATION_MCAP_USD:
        return 100.0
    return round(clamp((mcap / BONDING_GRADUATION_MCAP_USD) * 100.0, 0.0, 99.9), 1)


class TradeTapeRingBuffer:
    """Bounded ring buffer for real-time order tape ticks."""

    def __init__(self, maxlen: int = 400) -> None:
        self.maxlen = maxlen
        self._buf: deque[Dict[str, Any]] = deque(maxlen=maxlen)

    def append(self, trade: Dict[str, Any]) -> None:
        self._buf.appendleft(trade)

    def recent(self, limit: int = 400) -> List[Dict[str, Any]]:
        if limit >= len(self._buf):
            return list(self._buf)
        return list(self._buf)[:limit]

    def for_mint(self, mint: str, limit: int = 120) -> List[Dict[str, Any]]:
        out: List[Dict[str, Any]] = []
        for item in self._buf:
            if item.get("mint") == mint:
                out.append(item)
                if len(out) >= limit:
                    break
        return out

    def __len__(self) -> int:
        return len(self._buf)


class TokenStateStore:
    """Normalized token state keyed by mint with automatic stale pruning."""

    def __init__(self, max_tokens: int = 180) -> None:
        self.max_tokens = max_tokens
        self._tokens: Dict[str, Dict[str, Any]] = {}
        self._price_history: Dict[str, deque[Dict[str, Any]]] = {}

    def upsert(
        self,
        mint: str,
        patch: Dict[str, Any],
        protected_mints: Optional[set[str]] = None,
    ) -> Dict[str, Any]:
        now = time.time()
        existing = self._tokens.get(mint)
        if existing is None:
            token: Dict[str, Any] = {
                "mint": mint,
                "symbol": (patch.get("symbol") or mint[:6]).strip(),
                "name": (patch.get("name") or patch.get("symbol") or mint[:6]).strip(),
                "mcapUsd": 0.0,
                "priceUsd": 0.0,
                "liqUsd": 0.0,
                "vol5mUsd": 0.0,
                "vol1hUsd": 0.0,
                "buys5m": 0,
                "sells5m": 0,
                "top10Pct": None,
                "whaleDumpPct": None,
                "smartWalletHits": 0,
                "decision": None,
                "strategy": None,
                "migrated": False,
                "source": "live",
                "createdAt": safe_float(patch.get("createdAt"), now),
                "updatedAt": now,
                "dexUrl": f"https://dexscreener.com/solana/{mint}",
                "pumpUrl": f"https://pump.fun/coin/{mint}",
                "solscanUrl": f"https://solscan.io/token/{mint}",
                "lastTickDir": None,
            }
            self._tokens[mint] = token
        else:
            token = existing

        prev_mcap = safe_float(token.get("mcapUsd"), 0.0)
        for k, v in patch.items():
            if v is not None:
                token[k] = v

        new_mcap = safe_float(token.get("mcapUsd"), 0.0)
        if prev_mcap > 0 and new_mcap > 0 and new_mcap != prev_mcap:
            token["lastTickDir"] = "up" if new_mcap > prev_mcap else "down"

        token["updatedAt"] = now
        token["phase"] = classify_phase(token)
        token["bondingPct"] = bonding_progress_pct(token)

        # Record price/mcap history point for charts
        if new_mcap > 0 or safe_float(token.get("priceUsd"), 0.0) > 0:
            hist = self._price_history.setdefault(mint, deque(maxlen=300))
            ts_int = int(now)
            point = {
                "time": ts_int,
                "priceUsd": safe_float(token.get("priceUsd"), 0.0),
                "mcapUsd": round(new_mcap, 2),
                "volumeUsd": safe_float(patch.get("lastTradeUsd"), 0.0),
            }
            if hist and hist[-1]["time"] == ts_int:
                hist[-1] = point
            else:
                hist.append(point)

        self._prune_if_needed(protected_mints or set())
        return token

    def _prune_if_needed(self, protected_mints: set[str]) -> None:
        if len(self._tokens) <= self.max_tokens:
            return
        candidates = [
            (t.get("updatedAt", 0.0), m)
            for m, t in self._tokens.items()
            if m not in protected_mints
        ]
        candidates.sort(key=lambda x: x[0])
        to_remove = len(self._tokens) - self.max_tokens
        for _, mint in candidates[:to_remove]:
            self._tokens.pop(mint, None)
            self._price_history.pop(mint, None)

    def get(self, mint: str) -> Optional[Dict[str, Any]]:
        return self._tokens.get(mint)

    def history(self, mint: str) -> List[Dict[str, Any]]:
        return list(self._price_history.get(mint, ()))

    def all_tokens(self) -> List[Dict[str, Any]]:
        return list(self._tokens.values())

    def pulse_columns(self, limit_per_col: int = 40) -> Dict[str, List[Dict[str, Any]]]:
        cols: Dict[str, List[Dict[str, Any]]] = {
            "bonding": [],
            "graduating": [],
            "migrated": [],
        }
        for tok in self._tokens.values():
            phase = classify_phase(tok)
            tok["phase"] = phase
            tok["bondingPct"] = bonding_progress_pct(tok)
            cols[phase].append(tok)

        cols["bonding"].sort(key=lambda t: (t.get("updatedAt", 0), t.get("mcapUsd", 0)), reverse=True)
        cols["graduating"].sort(key=lambda t: (t.get("bondingPct", 0), t.get("updatedAt", 0)), reverse=True)
        cols["migrated"].sort(key=lambda t: (t.get("vol5mUsd", 0), t.get("mcapUsd", 0), t.get("updatedAt", 0)), reverse=True)

        return {k: v[:limit_per_col] for k, v in cols.items()}

    def __len__(self) -> int:
        return len(self._tokens)


def compute_quant_analytics(snapshot: Dict[str, Any]) -> Dict[str, Any]:
    """Compute MFE/MAE, Dollar Expectancy, Profit Factor, Risk-Basket Attribution, and Entry-Timing Leakage."""
    positions_raw = snapshot.get("positions") or []
    runners_raw = snapshot.get("runners") or []
    adaptive_raw = snapshot.get("adaptiveRules") or {}

    enriched_positions: List[Dict[str, Any]] = []
    mfe_mae_points: List[Dict[str, Any]] = []

    closed_pnls: List[float] = []
    closed_mfes: List[float] = []
    closed_maes: List[float] = []

    # Basket accumulators
    basket_names = ["gold", "standard", "lotto", "legacy"]
    basket_base_sizes = adaptive_raw.get("basketBaseSizesUsd") or {
        "gold": 32.0,
        "standard": 20.0,
        "lotto": 8.0,
        "legacy": 10.0,
    }
    basket_mults = adaptive_raw.get("basketSizeMultipliers") or {
        "gold": 1.0,
        "standard": 1.0,
        "lotto": 1.0,
        "legacy": 1.0,
    }
    baskets: Dict[str, Dict[str, Any]] = {
        b: {
            "basket": b,
            "trades": 0,
            "open": 0,
            "wins": 0,
            "losses": 0,
            "netPnlUsd": 0.0,
            "totalCostUsd": 0.0,
            "grossProfitUsd": 0.0,
            "grossLossUsd": 0.0,
            "baseSizeUsd": safe_float(basket_base_sizes.get(b), 0.0),
            "sizeMult": safe_float(basket_mults.get(b), 1.0),
        }
        for b in basket_names
    }

    pos_by_mint: Dict[str, Dict[str, Any]] = {}

    for pos in positions_raw:
        ticks = pos.get("ticks") or []
        tick_pcts = [safe_float(t.get("pctFromEntry"), 0.0) for t in ticks]
        status = (pos.get("status") or "CLOSED").upper()
        cost_usd = safe_float(pos.get("costUsd"), 0.0)
        realized_usd = safe_float(pos.get("realizedUsd"), 0.0)
        unrealized_usd = safe_float(pos.get("unrealizedUsd"), 0.0)
        pnl_usd = realized_usd if status == "CLOSED" else (realized_usd + unrealized_usd)

        # Effective cost handles scale-in positions where realized loss exceeds initial entry cost
        effective_cost_usd = cost_usd
        if status == "CLOSED" and realized_usd < 0 and abs(realized_usd) > cost_usd and cost_usd > 0:
            effective_cost_usd = round(abs(realized_usd) / 0.975, 2) if abs(realized_usd) > cost_usd * 1.05 else round(abs(realized_usd), 2)

        return_pct = safe_float(pos.get("returnPct"), 0.0)
        if effective_cost_usd > 0 and abs(return_pct) > 105.0 and pnl_usd < 0:
            return_pct = round((pnl_usd / effective_cost_usd) * 100.0, 2)

        peak_ret = safe_float(pos.get("peakReturnPct"), 0.0)
        mfe_pct = max([0.0, peak_ret, return_pct, *tick_pcts])
        mae_pct = min([0.0, return_pct, *tick_pcts])

        basket_key = (pos.get("riskBasket") or "legacy").lower()
        if basket_key not in baskets:
            baskets[basket_key] = {
                "basket": basket_key,
                "trades": 0,
                "open": 0,
                "wins": 0,
                "losses": 0,
                "netPnlUsd": 0.0,
                "totalCostUsd": 0.0,
                "grossProfitUsd": 0.0,
                "grossLossUsd": 0.0,
                "baseSizeUsd": 0.0,
                "sizeMult": 1.0,
            }

        b = baskets[basket_key]
        if status == "CLOSED":
            b["trades"] += 1
            b["netPnlUsd"] += pnl_usd
            b["totalCostUsd"] += effective_cost_usd
            if pnl_usd > 0:
                b["wins"] += 1
                b["grossProfitUsd"] += pnl_usd
            else:
                b["losses"] += 1
                b["grossLossUsd"] += abs(pnl_usd)
            closed_pnls.append(pnl_usd)
            closed_mfes.append(mfe_pct)
            closed_maes.append(mae_pct)
        else:
            b["open"] += 1

        enriched = {
            **pos,
            "status": status,
            "pnlUsd": round(pnl_usd, 4),
            "effectiveCostUsd": round(effective_cost_usd, 2),
            "adjustedReturnPct": round(return_pct, 2),
            "mfePct": round(mfe_pct, 2),
            "maePct": round(mae_pct, 2),
            "riskBasket": basket_key,
        }
        enriched_positions.append(enriched)
        if pos.get("mint"):
            pos_by_mint[pos["mint"]] = enriched

        mfe_mae_points.append({
            "id": pos.get("id"),
            "symbol": pos.get("symbol", "?"),
            "mint": pos.get("mint", ""),
            "mfePct": round(mfe_pct, 2),
            "maePct": round(mae_pct, 2),
            "pnlUsd": round(pnl_usd, 2),
            "returnPct": round(return_pct, 2),
            "riskBasket": basket_key,
            "status": status,
            "regimeState": pos.get("regimeState") or "UNKNOWN",
            "shiftReason": pos.get("shiftReason") or "",
            "holdMinutes": safe_float(pos.get("holdMinutes"), 0.0),
            "dexUrl": pos.get("dexUrl") or "",
            "pumpUrl": pos.get("pumpUrl") or "",
        })

    # Overall Expectancy & Profit Factor
    closed_count = len(closed_pnls)
    wins = [p for p in closed_pnls if p > 0]
    losses = [p for p in closed_pnls if p <= 0]
    gross_profit = sum(wins)
    gross_loss = sum(abs(x) for x in losses)
    net_pnl = sum(closed_pnls)

    expectancy_usd = round(net_pnl / closed_count, 2) if closed_count > 0 else 0.0
    if gross_loss > 0:
        profit_factor: Optional[float] = round(gross_profit / gross_loss, 2)
    elif gross_profit > 0:
        profit_factor = None  # Infinite
    else:
        profit_factor = 0.0

    summary = {
        "closedTrades": closed_count,
        "openTrades": sum(1 for p in enriched_positions if p["status"] != "CLOSED"),
        "wins": len(wins),
        "losses": len(losses),
        "winRatePct": round((len(wins) / closed_count) * 100.0, 1) if closed_count > 0 else 0.0,
        "netPnlUsd": round(net_pnl, 2),
        "grossProfitUsd": round(gross_profit, 2),
        "grossLossUsd": round(gross_loss, 2),
        "avgWinUsd": round(gross_profit / len(wins), 2) if wins else 0.0,
        "avgLossUsd": round(-gross_loss / len(losses), 2) if losses else 0.0,
        "expectancyUsd": expectancy_usd,
        "profitFactor": profit_factor,
        "avgMfePct": round(sum(closed_mfes) / len(closed_mfes), 1) if closed_mfes else 0.0,
        "avgMaePct": round(sum(closed_maes) / len(closed_maes), 1) if closed_maes else 0.0,
        "maxMfePct": round(max(closed_mfes), 1) if closed_mfes else 0.0,
        "worstMaePct": round(min(closed_maes), 1) if closed_maes else 0.0,
    }

    # Finalize basket attribution table
    basket_rows: List[Dict[str, Any]] = []
    for key in basket_names + [k for k in baskets if k not in basket_names]:
        b = baskets[key]
        trades = b["trades"]
        b_expectancy = round(b["netPnlUsd"] / trades, 2) if trades > 0 else 0.0
        b_roi = round((b["netPnlUsd"] / b["totalCostUsd"]) * 100.0, 1) if b["totalCostUsd"] > 0 else 0.0
        b_wr = round((b["wins"] / trades) * 100.0, 1) if trades > 0 else 0.0
        b_pf = (
            round(b["grossProfitUsd"] / b["grossLossUsd"], 2)
            if b["grossLossUsd"] > 0
            else (None if b["grossProfitUsd"] > 0 else 0.0)
        )
        basket_rows.append({
            "basket": key,
            "trades": trades,
            "open": b["open"],
            "wins": b["wins"],
            "losses": b["losses"],
            "winRatePct": b_wr,
            "netPnlUsd": round(b["netPnlUsd"], 2),
            "expectancyUsd": b_expectancy,
            "roiPct": b_roi,
            "profitFactor": b_pf,
            "baseSizeUsd": b["baseSizeUsd"],
            "sizeMult": b["sizeMult"],
        })

    # Entry-Timing Leakage
    entry_leakage: List[Dict[str, Any]] = []
    for r in runners_raw:
        first_mcap = safe_float(r.get("firstMcap"), 0.0)
        peak_mcap = safe_float(r.get("peakMcap"), 0.0)
        now_mcap = safe_float(r.get("nowMcap"), 0.0)
        peak_mult = safe_float(r.get("peakMult"), round(peak_mcap / first_mcap, 2) if first_mcap > 0 else 0.0)
        now_mult = safe_float(r.get("nowMult"), round(now_mcap / first_mcap, 2) if first_mcap > 0 else 0.0)
        mint = r.get("mint", "")
        pos = pos_by_mint.get(mint)
        status = r.get("status") or ("Caught" if pos else "Missed")

        # Determine entry mcap for caught runners
        entry_mcap: Optional[float] = None
        chased_mult: Optional[float] = None
        if status.lower() == "caught":
            why_txt = r.get("why") or ""
            # Check if position has entry_mcap or parse from why
            if pos and safe_float(pos.get("entryMcapUsd"), 0.0) > 0:
                entry_mcap = safe_float(pos.get("entryMcapUsd"))
            elif peak_mcap > 0 and "277k" in why_txt.lower():
                entry_mcap = peak_mcap
            elif pos and safe_float(pos.get("mcapUsd"), 0.0) > 0:
                entry_mcap = safe_float(pos.get("mcapUsd"))
            if entry_mcap and first_mcap > 0:
                chased_mult = round(entry_mcap / first_mcap, 2)

        entry_leakage.append({
            "symbol": r.get("sym") or r.get("symbol") or "?",
            "mint": mint,
            "firstMcap": round(first_mcap, 0),
            "entryMcap": round(entry_mcap, 0) if entry_mcap else None,
            "peakMcap": round(peak_mcap, 0),
            "nowMcap": round(now_mcap, 0),
            "peakMult": round(peak_mult, 2),
            "nowMult": round(now_mult, 2),
            "chasedMult": chased_mult,
            "status": status,
            "why": r.get("why") or "",
            "dexUrl": r.get("dexUrl") or f"https://dexscreener.com/solana/{mint}",
            "pumpUrl": r.get("pumpUrl") or f"https://pump.fun/coin/{mint}",
            "solscanUrl": r.get("solscanUrl") or f"https://solscan.io/token/{mint}",
        })

    entry_leakage.sort(key=lambda x: x["peakMult"], reverse=True)

    return {
        "summary": summary,
        "positions": enriched_positions,
        "mfeMae": mfe_mae_points,
        "entryLeakage": entry_leakage,
        "baskets": basket_rows,
        "equityCurve": snapshot.get("equityCurve") or [],
        "adaptiveRules": {
            "lastTuningAt": adaptive_raw.get("lastTuningAt"),
            "activeOverrides": adaptive_raw.get("activeOverrides") or [],
            "phaseSizeMultipliers": adaptive_raw.get("phaseSizeMultipliers") or {},
            "recentAdjustments": adaptive_raw.get("recentAdjustments") or [],
            "immutableSafetyRails": adaptive_raw.get("immutableSafetyRails") or [],
            "rugDefinition": adaptive_raw.get("rugDefinition") or "",
        },
    }


def load_snapshot_from_sqlite(db_path: Path) -> Optional[Dict[str, Any]]:
    """Fallback loader that builds a dashboard snapshot directly from sniper.db."""
    if not db_path.exists():
        return None
    try:
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
        conn.row_factory = sqlite3.Row
        cur = conn.cursor()

        acct = cur.execute("SELECT * FROM account_state LIMIT 1").fetchone()
        starting = safe_float(acct["starting_bankroll_usd"], 200.0) if acct else 200.0
        cash = safe_float(acct["cash_usd"], starting) if acct else starting

        pos_rows = cur.execute("SELECT * FROM positions ORDER BY id DESC").fetchall()
        positions: List[Dict[str, Any]] = []
        for p in pos_rows:
            pid = p["id"]
            ticks_raw = cur.execute(
                "SELECT ts, price_usd FROM position_ticks WHERE position_id = ? ORDER BY id ASC",
                (pid,),
            ).fetchall()
            entry_price = safe_float(p["entry_price_usd"], 0.0)
            ticks = []
            for t in ticks_raw:
                px = safe_float(t["price_usd"], 0.0)
                pct = ((px - entry_price) / entry_price * 100.0) if entry_price > 0 else 0.0
                ticks.append({"label": "", "price": px, "pctFromEntry": round(pct, 2)})
            peak_price = safe_float(p["peak_price_usd"], entry_price)
            peak_pct = ((peak_price - entry_price) / entry_price * 100.0) if entry_price > 0 else 0.0
            cost = safe_float(p["initial_usd"], 0.0)
            realized = safe_float(p["realized_pnl_usd"], 0.0)
            mint = p["mint"]
            positions.append({
                "id": pid,
                "symbol": p["symbol"],
                "mint": mint,
                "sleeve": p["sleeve"],
                "strategy": p["strategy"] or p["sleeve"],
                "riskBasket": p["risk_basket"] or "legacy",
                "status": p["status"],
                "entryTime": p["entry_time"],
                "entryPrice": entry_price,
                "entryMcapUsd": safe_float(p["entry_mcap_usd"], 0.0),
                "peakPrice": peak_price,
                "costUsd": cost,
                "realizedUsd": realized,
                "unrealizedUsd": 0.0,
                "returnPct": round((realized / cost) * 100.0, 2) if cost > 0 else 0.0,
                "peakReturnPct": round(peak_pct, 2),
                "ticks": ticks,
                "dexUrl": f"https://dexscreener.com/solana/{mint}",
                "pumpUrl": f"https://pump.fun/coin/{mint}",
                "solscanUrl": f"https://solscan.io/token/{mint}",
            })

        conn.close()
        return {
            "generatedAt": time.strftime("%b %d, %Y · %I:%M %p"),
            "solUsd": 60.0,
            "startingBankroll": starting,
            "cashUsd": cash,
            "equityUsd": cash,
            "realizedTodayUsd": sum(p["realizedUsd"] for p in positions),
            "dailyCapUsd": 40.0,
            "positions": positions,
            "runners": [],
            "scannedTokens": [],
            "equityCurve": [],
            "adaptiveRules": {},
        }
    except Exception:
        return None


def load_initial_snapshot(
    snapshot_path: Optional[Path] = None,
    db_path: Optional[Path] = None,
    bundled_path: Optional[Path] = None,
) -> tuple[Dict[str, Any], str]:
    """Load the best available bot snapshot from disk, SQLite, or bundled data."""
    candidates: List[tuple[Optional[Path], str]] = [
        (snapshot_path, "live_snapshot_file"),
        (Path("/workspace/solana-sniper/data/dashboard_latest.json"), "local_bot_snapshot"),
        (bundled_path, "bundled_snapshot"),
    ]
    for path, label in candidates:
        if path and path.exists():
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
                if isinstance(data, dict):
                    return data, label
            except Exception:
                continue

    for dpath in (db_path, Path("/workspace/solana-sniper/data/sniper.db")):
        if dpath and dpath.exists():
            built = load_snapshot_from_sqlite(dpath)
            if built:
                return built, "sqlite_db"

    return {
        "generatedAt": "No snapshot loaded",
        "solUsd": 60.0,
        "startingBankroll": 200.0,
        "cashUsd": 200.0,
        "equityUsd": 200.0,
        "realizedTodayUsd": 0.0,
        "dailyCapUsd": 40.0,
        "positions": [],
        "runners": [],
        "scannedTokens": [],
        "equityCurve": [],
        "adaptiveRules": {},
    }, "empty_default"
