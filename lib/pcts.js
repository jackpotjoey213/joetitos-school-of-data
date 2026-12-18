// Model-percentage math (Dec 15, 2026 overhaul draft).
// Change vs Nov 12 version: per-sport sigmas. CBB previously reused
// the NBA total sigma (20), which — combined with the old model's
// low bias — produced 89% UNDER calls on 25-point model-vs-line
// gaps that were really ~70% propositions. With model v2's market
// anchor shrinking the edge first, CBB uses sigma 14 (total) and
// 11.5 (margin), close to observed CBB total/margin dispersion.
// A 25-point raw gap now anchors to ~17.5 and prices at ~89% only
// if the anchored model still disagrees that strongly — and v2's
// additive form rarely disagrees that strongly in the first place.
import { marketMarginHome } from "./grading.js";

export function normCdf(z) {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989423 * Math.exp(-z * z / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return z > 0 ? 1 - p : p;
}

export function pctFromEdge(diff, sigma) {
  return Math.round(Math.max(5, Math.min(95, normCdf(diff / sigma) * 100)));
}

const SIGMAS = {
  nfl: { total: 13, spread: 13.5 },
  ncaab: { total: 14, spread: 11.5 },
  nba: { total: 20, spread: 12 },
};

export function perBetPcts(cons, sport, totalLine, spreadOdds, homeAbbr, awayAbbr) {
  if (!cons || cons.noPick) return { totalPct: null, spreadPct: null, mlPct: null, homeWinPct: null, awayWinPct: null };
  const baseSigma = SIGMAS[sport] || SIGMAS.nba;
  const mkt = marketMarginHome(spreadOdds, homeAbbr);
  // v2.1 (Dec 17, 2026): CBB mismatches (spread > 25) get wider
  // sigmas — total 14 -> 17, spread 11.5 -> 14.5 — so percentages
  // pull toward 50%. Huge-underdog spread % were inflated artifacts
  // and mismatch unders died late (bench scoring) Dec 15-17.
  const mismatch = sport === "ncaab" && mkt != null && Math.abs(mkt) > 25;
  const sigma = mismatch ? { total: 17, spread: 14.5 } : baseSigma;
  let totalPct = null, spreadPct = null;
  if (cons.totalCall && totalLine && cons.modelTotal != null) {
    const pOver = pctFromEdge(cons.modelTotal - totalLine, sigma.total);
    totalPct = cons.totalCall === "OVER" ? pOver : cons.totalCall === "UNDER" ? 100 - pOver : 50;
  }
  if (cons.spreadCall && mkt != null && cons.modelSpread != null) {
    const pHomeCover = pctFromEdge(cons.modelSpread - mkt, sigma.spread);
    spreadPct = cons.spreadCall === homeAbbr ? pHomeCover : 100 - pHomeCover;
  }
  const homeWinPct = cons.homeWinProb != null ? Math.round(parseFloat(cons.homeWinProb)) : null;
  const awayWinPct = cons.awayWinProb != null ? Math.round(parseFloat(cons.awayWinProb)) : null;
  const mlPct = cons.moneylinePick === homeAbbr ? homeWinPct : cons.moneylinePick === awayAbbr ? awayWinPct : null;
  return { totalPct, spreadPct, mlPct, homeWinPct, awayWinPct };
}
