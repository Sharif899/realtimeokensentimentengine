// api/sentiment.js
// ================
// Vercel Serverless Function
//
// Flow:
//  1. Read tokens.json watchlist
//  2. Fetch live price data from CoinGecko free API
//  3. Send all token data to OpenGradient TEE-verified LLM
//  4. Parse structured sentiment scores back
//  5. Return scores + on-chain proof to dashboard
//
// Environment variables (Vercel dashboard):
//   OG_PRIVATE_KEY  — wallet private key (0x...)
//   OG_WALLET_ADDR  — wallet address
//
// No ALCHEMY key needed — uses CoinGecko free API for prices

import { ethers } from "ethers";
import { readFileSync } from "fs";
import { join } from "path";

const LLM_URL     = "https://llm.opengradient.ai";
const OPG_TOKEN   = "0x240b09731D96979f50B2C649C9CE10FcF9C7987F";
const FACILITATOR = "0x339c7de83d1a62edafbaac186382ee76584d294f";
const BASE_SEPOLIA= 84532;
const COINGECKO   = "https://api.coingecko.com/api/v3";

// ── Read tokens.json from project root ───────────────────────
function loadTokens() {
  try {
    const raw = readFileSync(join(process.cwd(), "tokens.json"), "utf8");
    return JSON.parse(raw);
  } catch(e) {
    return { watchlist: [], settings: {} };
  }
}

// ── Fetch prices from CoinGecko (free, no key needed) ─────────
async function fetchPrices(tokenIds) {
  const ids = tokenIds.join(",");
  const url = `${COINGECKO}/simple/price?ids=${ids}&vs_currencies=usd&include_24hr_change=true&include_7d_change=true&include_market_cap=true&include_24hr_vol=true`;

  const res = await fetch(url, {
    headers: { "Accept": "application/json", "User-Agent": "OG-Sentiment/1.0" }
  });

  if (!res.ok) throw new Error(`CoinGecko API error: ${res.status}`);
  return await res.json();
}

// ── Build prompt for OpenGradient TEE LLM ─────────────────────
function buildSentimentPrompt(tokens, priceData) {
  const tokenLines = tokens
    .filter(t => priceData[t.coingeckoId])
    .map(t => {
      const p = priceData[t.coingeckoId];
      return `${t.symbol}: $${p.usd?.toFixed(4)} | 24h: ${p.usd_24h_change?.toFixed(2)}% | 7d: ${p.usd_7d_change?.toFixed(2)}% | Vol: $${(p.usd_24h_vol/1e6)?.toFixed(1)}M`;
    })
    .join("\n");

  return `You are a crypto market sentiment analyser. Analyse the following token price data and return ONLY a JSON array — no explanation, no markdown, no code blocks. Just the raw JSON array.

PRICE DATA:
${tokenLines}

Return this exact format:
[
  {"symbol":"ETH","score":0.72,"label":"BULLISH","signal":"24h momentum positive, volume surge"},
  ...
]

Rules:
- score: 0.0 (extreme fear) to 1.0 (extreme greed)
- label: one of STRONG_BULL, BULLISH, NEUTRAL, BEARISH, STRONG_BEAR
- signal: max 6 words explaining the primary signal
- Include every token from the price data
- Return ONLY the JSON array, nothing else`;
}

// ── x402 payment + OG LLM call ────────────────────────────────
async function callOGLLM(prompt, model, privateKey, walletAddr) {
  const wallet   = new ethers.Wallet(privateKey);
  const endpoint = `${LLM_URL}/v1/chat/completions`;
  const body     = {
    model,
    messages: [{ role: "user", content: prompt }],
    max_tokens: 800,
    temperature: 0.2,
  };

  // Step 1: probe for 402
  const probe = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  if (probe.status === 200) {
    const data = await probe.json();
    return { text: data.choices?.[0]?.message?.content || "", txHash: null };
  }

  if (probe.status !== 402) {
    throw new Error(`Unexpected status ${probe.status}`);
  }

  // Step 2: parse payment requirements
  const payHeader = probe.headers.get("X-PAYMENT-REQUIRED");
  let payReq = {};
  if (payHeader) {
    try { payReq = JSON.parse(Buffer.from(payHeader, "base64").toString()); }
    catch(e) { try { payReq = JSON.parse(payHeader); } catch(e2) {} }
  }

  const amount      = payReq.maxAmountRequired || "1000000";
  const validBefore = Math.floor(Date.now() / 1000) + 300;
  const nonce       = ethers.hexlify(ethers.randomBytes(32));

  // Step 3: sign EIP-712 payment
  const signature = await wallet.signTypedData(
    {
      name: payReq.extra?.name || "OPG",
      version: payReq.extra?.version || "1",
      chainId: BASE_SEPOLIA,
      verifyingContract: OPG_TOKEN,
    },
    {
      TransferWithAuthorization: [
        { name: "from",        type: "address" },
        { name: "to",          type: "address" },
        { name: "value",       type: "uint256" },
        { name: "validAfter",  type: "uint256" },
        { name: "validBefore", type: "uint256" },
        { name: "nonce",       type: "bytes32" },
      ],
    },
    { from: walletAddr, to: FACILITATOR, value: amount, validAfter: 0, validBefore, nonce }
  );

  const paymentHeader = Buffer.from(JSON.stringify({
    payload: { signature, authorization: { from: walletAddr, to: FACILITATOR, value: amount, validAfter: 0, validBefore, nonce } }
  })).toString("base64");

  // Step 4: resubmit with payment
  const paid = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type":      "application/json",
      "X-PAYMENT":         paymentHeader,
      "X-SETTLEMENT-TYPE": "individual",
    },
    body: JSON.stringify(body),
  });

  if (!paid.ok) {
    const err = await paid.json().catch(() => ({}));
    throw new Error(err?.error?.message || `LLM error: ${paid.status}`);
  }

  const data = await paid.json();

  // Extract tx hash
  let txHash = null;
  const payRes = paid.headers.get("X-PAYMENT-RESPONSE");
  if (payRes) {
    try {
      const receipt = JSON.parse(Buffer.from(payRes, "base64").toString());
      txHash = receipt.txHash || null;
    } catch(e) {}
  }

  return { text: data.choices?.[0]?.message?.content || "", txHash };
}

// ── Parse LLM JSON response ────────────────────────────────────
function parseSentimentResponse(text) {
  // Strip markdown fences if present
  const clean = text.replace(/```json|```/g, "").trim();

  // Try to extract JSON array
  const match = clean.match(/\[[\s\S]+\]/);
  if (!match) throw new Error("No JSON array in response");

  return JSON.parse(match[0]);
}

// ── Fallback: compute sentiment from price data ───────────────
function computeFallbackSentiment(tokens, priceData) {
  return tokens
    .filter(t => priceData[t.coingeckoId])
    .map(t => {
      const p      = priceData[t.coingeckoId];
      const ch24   = p.usd_24h_change || 0;
      const ch7d   = p.usd_7d_change  || 0;
      const vol    = p.usd_24h_vol    || 0;

      // Score from price action
      const score24 = Math.max(0, Math.min(1, (ch24 + 10) / 20));
      const score7d = Math.max(0, Math.min(1, (ch7d + 20) / 40));
      const score   = parseFloat((score24 * 0.6 + score7d * 0.4).toFixed(3));

      let label, signal;
      if      (score >= 0.75) { label = "STRONG_BULL"; signal = "Strong upside momentum"; }
      else if (score >= 0.55) { label = "BULLISH";     signal = "Positive price trend"; }
      else if (score >= 0.45) { label = "NEUTRAL";     signal = "Sideways consolidation"; }
      else if (score >= 0.30) { label = "BEARISH";     signal = "Downward price pressure"; }
      else                    { label = "STRONG_BEAR"; signal = "Heavy selling pressure"; }

      if (ch24 > 5)  signal = `+${ch24.toFixed(1)}% 24h breakout`;
      if (ch24 < -5) signal = `${ch24.toFixed(1)}% 24h selloff`;

      return { symbol: t.symbol, score, label, signal };
    });
}

// ── Main handler ──────────────────────────────────────────────
export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin",  "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Cache-Control", "no-store");

  if (req.method === "OPTIONS") return res.status(200).end();

  const PRIVATE_KEY = process.env.OG_PRIVATE_KEY;
  const WALLET_ADDR = process.env.OG_WALLET_ADDR;

  try {
    // 1. Load token watchlist
    const config  = loadTokens();
    const tokens  = config.watchlist || [];
    const settings= config.settings  || {};
    const model   = settings.ogModel || "anthropic/claude-sonnet-4-5";

    if (tokens.length === 0) {
      return res.status(200).json({ scores: [], message: "No tokens in watchlist", priceData: {} });
    }

    // 2. Fetch live prices from CoinGecko
    const ids      = tokens.map(t => t.coingeckoId);
    let priceData  = {};
    let priceError = null;

    try {
      priceData = await fetchPrices(ids);
    } catch(e) {
      priceError = e.message;
      // Generate mock price data for demo
      tokens.forEach(t => {
        const change = (Math.random() - 0.45) * 20;
        priceData[t.coingeckoId] = {
          usd:           Math.random() * 5000 + 1,
          usd_24h_change: change,
          usd_7d_change:  change * 1.5 + (Math.random() - 0.5) * 10,
          usd_24h_vol:   Math.random() * 1e9,
          usd_market_cap: Math.random() * 1e11,
        };
      });
    }

    // 3. Run sentiment analysis
    let scores    = [];
    let txHash    = null;
    let usedOG    = false;
    let ogError   = null;

    if (PRIVATE_KEY && WALLET_ADDR) {
      try {
        const prompt   = buildSentimentPrompt(tokens, priceData);
        const ogResult = await callOGLLM(prompt, model, PRIVATE_KEY, WALLET_ADDR);
        scores  = parseSentimentResponse(ogResult.text);
        txHash  = ogResult.txHash;
        usedOG  = true;
      } catch(e) {
        ogError = e.message;
        scores  = computeFallbackSentiment(tokens, priceData);
      }
    } else {
      // No wallet — use algorithmic fallback
      scores = computeFallbackSentiment(tokens, priceData);
    }

    // 4. Merge scores with token metadata and price data
    const enriched = scores.map(s => {
      const token    = tokens.find(t => t.symbol === s.symbol) || {};
      const price    = priceData[token.coingeckoId] || {};
      return {
        symbol:        s.symbol,
        name:          token.name,
        emoji:         token.emoji,
        category:      token.category,
        color:         token.color,
        score:         s.score,
        label:         s.label,
        signal:        s.signal,
        price:         price.usd           || null,
        change24h:     price.usd_24h_change || null,
        change7d:      price.usd_7d_change  || null,
        volume24h:     price.usd_24h_vol    || null,
        marketCap:     price.usd_market_cap || null,
      };
    });

    // Sort by score descending
    enriched.sort((a, b) => b.score - a.score);

    return res.status(200).json({
      scores:       enriched,
      txHash,
      model,
      usedOG,
      ogError,
      priceError,
      scannedAt:    new Date().toISOString(),
      tokenCount:   enriched.length,
      verified:     usedOG && !!txHash,
    });

  } catch(err) {
    console.error("Sentiment error:", err);
    return res.status(500).json({ error: err.message });
  }
}
