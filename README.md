# Halflife: a market-maker lab for pm-AMM on Solana

Does Paradigm's pm-AMM really cost liquidity providers a uniform half of their deposit? Halflife tests that on real prices, runs live markets on the deployed pm-AMM program (Solana devnet), and settles them from three independent exchanges with receipts anyone can re-check.

Live site: https://daarrkkyy1261-svg.github.io/pm-amm-lens/

## Who it is for
- **LPs and market creators** on pm-AMM: what do I lose, at what market length, and what should the opening price be?
- **Anyone who has been burned by manual settlement**: 658 of the 4,202 finished markets on the deployed program (16%) expired and were never resolved, because only the creator can resolve.

## What it does
1. **Backtest (`lab/`)**: 35,442 market windows on 75 days of real 5-minute Coinbase candles (BTC, ETH, SOL; 1h, 6h, 24h; 3 strikes). An informed arbitrageur moves four pools to the fair probability every 5 minutes: dynamic pm-AMM, static pm-AMM, constant product, LMSR. Fees off.

   | market length | dynamic pm-AMM | static pm-AMM | constant product | LMSR |
   |---|---|---|---|---|
   | 1 hour | -46% | -73% | -62% | -44% |
   | 6 hours | -49% | -88% | -80% | -56% |
   | 24 hours | -49% | -95% | -87% | -62% |

   The dynamic pm-AMM loses about half at every horizon, matching the paper's 50% (SDK `expectedTerminalWealth`). Everything else gets worse the longer the market runs.
2. **Fees (`lab/fees.cjs`)**: with the program's 2% fee and an arbitrageur who only trades outside the fee band, the dynamic pm-AMM LP still loses 34% (1h), 29% (6h), 18% (24h) from adversarial flow alone, after earning 8%, 16%, 27% in arbitrage fees. Break-even needs non-informed volume of about 17x, 14x, 9x the LP capital. First and second half of the data agree within a few points.
3. **Opening price calibration**: opening each market at P = Φ((ln(S/K) − σ²T/2)/(σ√T)) beats a flat 50% (Brier 0.2026 vs 0.25). The usual standard-deviation volatility is inflated by fat tails; the robust estimator 1.4826·MAD is better calibrated (0.2026 vs 0.2063). The keeper and calculator use MAD.
4. **Live keeper (`keeper/`, GitHub Actions every 30 min)**: creates markets through `@pm-amm/sdk` at that fair price and resolves them after expiry. Rule: median of the closing price of the minute ending at expiry from Coinbase, Kraken and Bitstamp; at least 2 venues, spread at most 0.5%; 5-minute dispute window; a GitHub issue labelled `dispute` pauses resolution; prices within 0.05% of the strike are left unresolved.
5. **Receipts**: every resolution stores the venue prices, candle times, rule and transaction signature in `data/markets.json`. The site's *Re-verify* button re-fetches the candles in your browser and recomputes the outcome.
6. **On-chain census (`lab/onchain.cjs`)**: reads every market account of the program from devnet.

## Honest limits
- Devnet only. The pm-AMM program's resolution key is the creator's, so settlement is verifiable evidence, not trustless on-chain. A mainnet version needs an oracle program and a bond.
- The backtest arbitrageur is idealised and fees are off, so LP losses are an upper bound. 75 days is one volatility regime. The MAD result was found on the same data.
- The keeper wallet is a throwaway devnet key. Pyth endpoints were unavailable, hence the three exchanges.

## Built during the hackathon
Everything here. The earlier version of this repository (a browser calculator with sliders, `lib.js`, `test.js`) is kept in the history; Halflife replaces it.

## Run it
```
npm install
npm run lab:fetch && npm run lab:backtest && npm run lab:onchain
KEEPER_SECRET='[...64 bytes...]' npm run keeper
```
