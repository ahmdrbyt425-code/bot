import test from "node:test";
import assert from "node:assert/strict";
import { paperExitDecision } from "../multi-token-paper.js";

test("paper exit decision rejects invalid valuation", () => {
  assert.equal(paperExitDecision({ investedUsdc: 0, exitUsdc: 20 }).reason, "invalid-valuation");
  assert.equal(paperExitDecision({ investedUsdc: 20, exitUsdc: -1 }).close, false);
});

test("paper exit decision takes profit only above the configured threshold", () => {
  const result = paperExitDecision({ investedUsdc: 100, exitUsdc: 101, minProfitPct: 0.5 });
  assert.equal(result.close, true);
  assert.equal(result.reason, "net-profit");
  assert.equal(result.pnlUsdc, 1);
});

test("paper exit decision stops loss at the configured threshold", () => {
  const result = paperExitDecision({ investedUsdc: 100, exitUsdc: 97, stopLossPct: 2 });
  assert.equal(result.close, true);
  assert.equal(result.reason, "stop-loss");
  assert.equal(result.pnlUsdc, -3);
});

test("paper exit decision holds inside the profit and loss band", () => {
  const result = paperExitDecision({ investedUsdc: 100, exitUsdc: 100.2, minProfitPct: 0.5, stopLossPct: 2 });
  assert.equal(result.close, false);
  assert.equal(result.reason, "hold");
});
