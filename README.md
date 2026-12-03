# pm-AMM Lens

Solana Perps and Prediction Markets hackathon entry.

Prediction markets mostly run on order books because generic AMMs fit outcome tokens badly. **pm-AMM Lens** puts numbers on that: for the same capital at risk, what does a trader pay, and what does an LP keep, under

- the **pm-AMM** (Paradigm, Moallemi and Robinson 2024; the design behind PREDICT's open-source pm-AMM on Solana),
- a **constant-product** pool,
- **LMSR**.

## Results (default settings, no fees)

- $500 YES buy at 50% on a $10k pool: pm-AMM **1.57%** slippage, LMSR 1.70%, constant product 2.44%. pm-AMM saves about 36% vs constant product at every size tested.
- LP wealth at expiry (Monte Carlo, 1,500 markets, Gaussian score dynamics, arbitrageurs at fair price): **dynamic pm-AMM about 48%** of capital in expectation (the paper's value is 50%), static pm-AMM and constant product about 0%.

## Run it

Open `index.html` in a browser, or the live demo on GitHub Pages. No build step, no dependencies, no wallet, no transactions.

```
node test.js   # checks the invariant, pricing, value formula and the 50% LP result
```

## Model

Invariant: `(y - x) * Phi((y - x) / L) + L * phi((y - x) / L) - y = 0`. Price `P = Phi((y - x) / L)`. Pool value `V = L * phi(Phi^-1(P))`. A YES buy mints a YES+NO pair per USDC, sells the NO into the pool and returns YES, the same flow as the on-chain program. The dynamic version scales liquidity by `sqrt(T - t)`.

All math is in `lib.js` (about 150 lines, plain JavaScript). Everything here was built during the hackathon.

## What is next

Read live PREDICT pm-AMM markets through `@pm-amm/sdk` and show real pool depth next to the model, plus fee-aware LP break-even.
