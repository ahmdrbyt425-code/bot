import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const server = fs.readFileSync(new URL("../server.js", import.meta.url), "utf8");
const scanner = fs.readFileSync(new URL("../multi-token-market.js", import.meta.url), "utf8");
const app = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");

test("live execution is build-locked and legacy synthetic endpoints are retired", () => {
  assert.match(server, /const liveGateOpen = \(\) => false/);
  assert.match(server, /Live swaps are disabled in this build/);
  assert.match(server, /Legacy synthetic paper trading retired/);
});

test("the scanner excludes Raydium venues and does not configure RAY as an asset", () => {
  assert.match(scanner, /excludeDexes: "Raydium,Raydium CLMM,Raydium CPMM"/);
  assert.doesNotMatch(scanner, /RAY_MINT/);
});

test("the dashboard does not call an undefined market-rendering function", () => {
  assert.doesNotMatch(app, /renderNoxGlobalBubbles/);
  assert.match(app, /refreshMarketChart/);
});

test("the production server has no private-key loader or transaction broadcaster", () => {
  assert.doesNotMatch(server, /loadKeypair|sendRawTransaction|SOLANA_PRIVATE_KEY|Keypair/);
});

test("dashboard contains a real-history chart and no retired RAY asset card", () => {
  const html = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  assert.match(html, /solPriceChart/);
  assert.doesNotMatch(html, />RAY</);
});
