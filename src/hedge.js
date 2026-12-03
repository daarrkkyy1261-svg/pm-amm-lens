// Floor: replicate a put option with a strip of prediction-market digitals.
// A NO token on "S > K" pays 1 if S <= K. A put with floor F pays N*max(F-S,0).
// Buy NO at the strikes at or below F. Quantities come from matching the put on each interval between strikes.

/** strikes: ascending numbers. Returns [{strike, weight}] for strikes <= F, weight = NO tokens per N units (before multiplying by N). */
export function putWeights(strikes, F) {
  const k = strikes.filter((s) => s <= F + 1e-9).sort((a, b) => b - a); // descending: k[0] is nearest F
  const m = k.length;
  if (m < 2) return [];
  const ext = k.concat([2 * k[m - 1] - k[m - 2]]); // one more step below the lowest strike
  // payoff when S sits in [k_{j+1}, k_j) is matched to the put at the interval midpoint
  const target = (j) => (j < 0 ? 0 : F - (ext[j] + ext[j + 1]) / 2);
  return k.map((s, j) => ({ strike: s, weight: target(j) - target(j - 1) }));
}

/** Call floor (cap on a short): YES tokens at strikes at or above C. Mirror of putWeights. */
export function callWeights(strikes, C) {
  const k = strikes.filter((s) => s >= C - 1e-9).sort((a, b) => a - b);
  const m = k.length;
  if (m < 2) return [];
  const ext = k.concat([2 * k[m - 1] - k[m - 2]]);
  const target = (j) => (j < 0 ? 0 : (ext[j] + ext[j + 1]) / 2 - C);
  return k.map((s, j) => ({ strike: s, weight: target(j) - target(j - 1) }));
}

export const idealPut = (S, F, N) => N * Math.max(F - S, 0);
export const idealCall = (S, C, N) => N * Math.max(S - C, 0);

/** Payoff of the strip at settlement price S. legs: [{strike, tokens}] NO side (put). */
export function stripPayoff(legs, S, side = "no") {
  return legs.reduce((a, l) => a + (side === "no" ? (S <= l.strike ? l.tokens : 0) : S > l.strike ? l.tokens : 0), 0);
}

/** Market-implied density of the settlement price from YES prices at ascending strikes. */
export function impliedDensity(strikes, yesPrices) {
  const out = [];
  for (let i = 0; i < strikes.length - 1; i++) {
    out.push({ lo: strikes[i], hi: strikes[i + 1], mass: Math.max(yesPrices[i] - yesPrices[i + 1], 0) });
  }
  return out;
}
