"""Unit and integration tests for Solana Memecoin Trading Terminal."""

from __future__ import annotations

import os
import json
from pathlib import Path

os.environ["TERMINAL_DISABLE_EXTERNAL"] = "1"

import pytest
from fastapi.testclient import TestClient

from analytics import (
    TokenStateStore,
    TradeTapeRingBuffer,
    bonding_progress_pct,
    classify_phase,
    compute_quant_analytics,
)
import server


def test_ring_buffer_bounds_and_filtering():
    buf = TradeTapeRingBuffer(maxlen=5)
    for i in range(10):
        buf.append({"id": i, "mint": "MINT_A" if i % 2 == 0 else "MINT_B", "usdAmount": i * 10})

    assert len(buf) == 5
    recent = buf.recent()
    assert [r["id"] for r in recent] == [9, 8, 7, 6, 5]
    mint_a = buf.for_mint("MINT_A")
    assert [r["id"] for r in mint_a] == [8, 6]


def test_token_store_phase_classification_and_pruning():
    store = TokenStateStore(max_tokens=3)
    t1 = store.upsert("MINT_1" + "x" * 20, {"symbol": "EARLY", "mcapUsd": 12000})
    t2 = store.upsert("MINT_2" + "x" * 20, {"symbol": "GRAD", "mcapUsd": 51750})
    t3 = store.upsert("MINT_3" + "x" * 20, {"symbol": "MIG", "mcapUsd": 120000})

    assert classify_phase(t1) == "bonding"
    assert classify_phase(t2) == "graduating"
    assert bonding_progress_pct(t2) == pytest.approx(75.0, abs=0.2)
    assert classify_phase(t3) == "migrated"
    assert bonding_progress_pct(t3) == 100.0

    # Insert a 4th token while protecting MINT_1; oldest unprotected (MINT_2) should be pruned
    protected = {"MINT_1" + "x" * 20}
    store.upsert("MINT_4" + "x" * 20, {"symbol": "NEW", "mcapUsd": 8000}, protected_mints=protected)
    assert len(store) == 3
    assert store.get("MINT_1" + "x" * 20) is not None


def test_mfe_mae_expectancy_and_basket_math():
    sample = {
        "positions": [
            {
                "id": 1,
                "symbol": "WINR",
                "mint": "MINT_WIN",
                "status": "CLOSED",
                "riskBasket": "gold",
                "costUsd": 30.0,
                "realizedUsd": 90.0,
                "unrealizedUsd": 0.0,
                "returnPct": 300.0,
                "peakReturnPct": 350.0,
                "ticks": [
                    {"pctFromEntry": 0.0},
                    {"pctFromEntry": -25.0},
                    {"pctFromEntry": 350.0},
                    {"pctFromEntry": 300.0},
                ],
            },
            {
                "id": 2,
                "symbol": "RUGD",
                "mint": "MINT_LOSS",
                "status": "CLOSED",
                "riskBasket": "lotto",
                "costUsd": 10.0,
                "realizedUsd": -10.0,
                "unrealizedUsd": 0.0,
                "returnPct": -100.0,
                "peakReturnPct": 15.0,
                "ticks": [
                    {"pctFromEntry": 0.0},
                    {"pctFromEntry": 15.0},
                    {"pctFromEntry": -100.0},
                ],
            },
        ],
        "runners": [
            {
                "sym": "UBERDRIVER",
                "mint": "MINT_UBER",
                "firstMcap": 6000,
                "peakMcap": 120000,
                "nowMcap": 36000,
                "peakMult": 20.0,
                "nowMult": 6.0,
                "status": "Missed",
                "why": "Daily loss cap reached",
            }
        ],
        "adaptiveRules": {
            "basketBaseSizesUsd": {"gold": 32.0, "standard": 20.0, "lotto": 8.0},
            "basketSizeMultipliers": {"gold": 1.0, "standard": 1.0, "lotto": 1.0},
        },
    }

    analytics = compute_quant_analytics(sample)
    s = analytics["summary"]
    assert s["closedTrades"] == 2
    assert s["wins"] == 1
    assert s["losses"] == 1
    assert s["winRatePct"] == 50.0
    assert s["netPnlUsd"] == 80.0
    assert s["expectancyUsd"] == 40.0
    assert s["profitFactor"] == 9.0
    assert s["maxMfePct"] == 350.0
    assert s["worstMaePct"] == -100.0

    # Check MFE/MAE points
    pts = {p["symbol"]: p for p in analytics["mfeMae"]}
    assert pts["WINR"]["mfePct"] == 350.0
    assert pts["WINR"]["maePct"] == -25.0
    assert pts["RUGD"]["mfePct"] == 15.0
    assert pts["RUGD"]["maePct"] == -100.0

    # Check baskets
    baskets = {b["basket"]: b for b in analytics["baskets"]}
    assert baskets["gold"]["netPnlUsd"] == 90.0
    assert baskets["lotto"]["netPnlUsd"] == -10.0

    # Check entry leakage
    assert analytics["entryLeakage"][0]["symbol"] == "UBERDRIVER"
    assert analytics["entryLeakage"][0]["peakMult"] == 20.0


def test_http_endpoints_and_snapshot_import():
    with TestClient(server.app) as client:
        r_index = client.get("/")
        assert r_index.status_code == 200
        assert "SOLANA TERMINAL" in r_index.text

        r_snap = client.get("/api/snapshot")
        assert r_snap.status_code == 200
        body = r_snap.json()
        assert "pulse" in body and "tape" in body and "analytics" in body and "bot" in body
        assert set(body["pulse"].keys()) == {"bonding", "graduating", "migrated"}

        # Test importing a fresh snapshot via JSON POST
        custom = {
            "generatedAt": "Test Snapshot",
            "solUsd": 125.5,
            "startingBankroll": 200.0,
            "cashUsd": 215.0,
            "equityUsd": 215.0,
            "realizedTodayUsd": 15.0,
            "dailyCapUsd": 40.0,
            "positions": [],
            "runners": [],
            "scannedTokens": [],
        }
        r_imp = client.post("/api/import-snapshot", json=custom)
        assert r_imp.status_code == 200
        assert r_imp.json()["ok"] is True

        r_snap2 = client.get("/api/snapshot")
        assert r_snap2.json()["bot"]["equityUsd"] == 215.0


def test_websocket_handshake_and_watch_command():
    with TestClient(server.app) as client:
        with client.websocket_connect("/ws/live") as ws:
            hello = json.loads(ws.receive_text())
            assert hello["type"] == "hello"
            assert "meta" in hello

            # Simulate a live PumpPortal token create + buy tick
            mint = "TESTMINT12345678901234567890pump"
            server.state.handle_pumpportal_message({
                "txType": "create",
                "mint": mint,
                "symbol": "TESTC",
                "name": "Test Coin",
                "marketCapSol": 100.0,
                "solAmount": 1.5,
                "vSolInBondingCurve": 30.0,
                "traderPublicKey": "4xKpWalletAddress9aZm",
            })

            ws.send_text(json.dumps({"action": "watch", "mint": mint}))
            ack = json.loads(ws.receive_text())
            # Could receive batch before or after watch.ack; handle either order
            if ack["type"] == "batch":
                ack = json.loads(ws.receive_text())
            assert ack["type"] == "watch.ack"
            assert ack["mint"] == mint
            assert ack["token"]["symbol"] == "TESTC"
            assert len(ack["tape"]) >= 1
