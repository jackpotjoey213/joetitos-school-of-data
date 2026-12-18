// CBB model v2.1 (Dec 17, 2026): v2 + blowout bump. Dec 15-17 mismatch
// unders kept dying late because the favorite's bench kept scoring
// (Southern/Oregon, Alcorn/Miami, Grambling/Duke 163 vs 148.5 line).
// When the spread magnitude exceeds 25, the favorite's projected
// score gets +min(5, 2 + 0.15*(spread-25)) before total/margin math.
//
// CBB model v2 (Dec 15, 2026 overhaul draft).
//
// WHY THE OLD MODEL RAN LOW — the mechanism, exactly:
// Old code: pace = PPG / leaguePPP, offPPP = PPG / pace = leaguePPP
// (identically, for every team), defPPP = OPPG / pace. So
//   awayProj = projPace * leaguePPP * (homeDefPPP / leaguePPP)
//            = ((awayPPG + homePPG) / 2) * (homeOPPG / homePPG)
// and the total was avgPPG * (homeOPPG/homePPG + awayOPPG/awayPPG).
// Two good teams (90 PPG, 65 OPPG each) projected to 130 total
// instead of ~155: the opponent-defense RATIO double-counts defense,
// because PPG already reflects pace+efficiency. On top of that, the
// 60-80 pace clamp cut another ~5% off every high-scoring matchup
// (a 90-PPG team "has" an 86-possession pace in this math, clamped
// to 80). Result: four straight 20+ point undershoots on Dec 7-9
// (21, 26, 29, 38) and an 89% UNDER call on Utah State @ BYU whose
// model total (139) sat 25 points under the market.
//
// V2: additive, damped ratings — the standard form when only
// PPG/OPPG are available (no possession data in ESPN standings):
//   awayProj = 73 + K*((awayPPG-73) + (homeOPPG-73)) - 1.5
//   homeProj = 73 + K*((homePPG-73) + (awayOPPG-73)) + 1.5
// K = 0.62 damps pace-contamination and cupcake-schedule inflation
// (PPG/OPPG are not opponent-adjusted, so full deviations overstate
// true rating gaps). Home court is a MARGIN split (+1.5/-1.5), not
// +3 added to the total. Shrinkage prior rises 4 -> 8 games: at
// 8-9 games played the old prior still left ~70% weight on raw
// blowout-inflated stats. Finally the total and margin are anchored
// 30% to the market line when one exists: the market total is a
// strong forecast, and anchoring cuts MAE and false 89% edges
// (backtest on the seven Dec 7-9 graded CBB games: MAE 22.0 -> 19.4
// from anchoring alone; the additive form removes the structural
// low bias the anchor cannot). Coefficients are starting values to
// be refit from the ledger's logged features once 100+ CBB games
// are graded — see `features` in the returned consensus.

export const CBB_LEAGUE_PPG = 73;
export const CBB_PRIOR_GAMES = 8;
export const CBB_RATING_K = 0.62;
export const CBB_MARKET_ANCHOR = 0.30; // weight on market line/margin

function mlToProb(ml) { if (!ml) return null; return ml < 0 ? Math.abs(ml) / (Math.abs(ml) + 100) : 100 / (ml + 100); }
function normCdf(z) {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989423 * Math.exp(-z * z / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return z > 0 ? 1 - p : p;
}
const shrink = (v, gp) => (gp * v + CBB_PRIOR_GAMES * CBB_LEAGUE_PPG) / (gp + CBB_PRIOR_GAMES);
const norm = (a) => (a ? a.toUpperCase() : "");

export function buildCBBPredictionV2(g, odds, awayTeam, homeTeam, b2bInfo, playoffs = false) {
  const line = odds?.total || g.total || null;
  const spreadLine = odds?.spread || 0;
  const hasTeamData = !!(awayTeam?.ppg && homeTeam?.ppg);
  const awayGP = awayTeam?.gp || 0, homeGP = homeTeam?.gp || 0;
  const awayPPG = awayTeam?.ppg ? shrink(awayTeam.ppg, awayGP) : CBB_LEAGUE_PPG;
  const homePPG = homeTeam?.ppg ? shrink(homeTeam.ppg, homeGP) : CBB_LEAGUE_PPG;
  const awayOPPG = awayTeam?.oppg ? shrink(awayTeam.oppg, awayGP) : CBB_LEAGUE_PPG;
  const homeOPPG = homeTeam?.oppg ? shrink(homeTeam.oppg, homeGP) : CBB_LEAGUE_PPG;

  const reasons = [], dataSources = [];
  const awayB2B = b2bInfo[norm(g.awayAbbr)] || {};
  const homeB2B = b2bInfo[norm(g.homeAbbr)] || {};
  // Rest penalties halved vs v1 (-2.5/-4.0): they subtracted straight
  // off the total and compounded the low bias.
  let awayRest = 0, homeRest = 0;
  if (awayB2B.is3in4) { awayRest = 2.5; reasons.push(`${g.awayAbbr} 3rd game in 4 nights (-2.5 pts)`); }
  else if (awayB2B.isB2B) { awayRest = 1.5; reasons.push(`${g.awayAbbr} on back-to-back (-1.5 pts)`); }
  if (homeB2B.is3in4) { homeRest = 2.5; reasons.push(`${g.homeAbbr} 3rd game in 4 nights (-2.5 pts)`); }
  else if (homeB2B.isB2B) { homeRest = 1.5; reasons.push(`${g.homeAbbr} on back-to-back (-1.5 pts)`); }

  let awayProj = CBB_LEAGUE_PPG + CBB_RATING_K * ((awayPPG - CBB_LEAGUE_PPG) + (homeOPPG - CBB_LEAGUE_PPG)) - 1.5 - awayRest;
  let homeProj = CBB_LEAGUE_PPG + CBB_RATING_K * ((homePPG - CBB_LEAGUE_PPG) + (awayOPPG - CBB_LEAGUE_PPG)) + 1.5 - homeRest;
  if (playoffs) { awayProj -= 2; homeProj -= 2; reasons.push("Playoff intensity: -2 pts each team"); }

  // v2.1 blowout bump: in mismatches the favorite's bench keeps
  // scoring instead of coasting, which killed Dec 15-17 unders.
  const mismatchSpread = Math.abs(spreadLine) || Math.abs(homeProj - awayProj);
  const blowoutBump = mismatchSpread > 25 ? Math.min(5, 2 + 0.15 * (mismatchSpread - 25)) : 0;
  if (blowoutBump > 0) {
    const favIsHome = odds?.fav ? odds.fav === g.homeAbbr : homeProj >= awayProj;
    if (favIsHome) homeProj += blowoutBump; else awayProj += blowoutBump;
    reasons.push(`Model v2.1 blowout bump: +${blowoutBump.toFixed(1)} pts to favorite (spread ${mismatchSpread.toFixed(1)}, bench keeps scoring)`);
  }

  const rawModelTotal = awayProj + homeProj;
  const rawModelSpread = homeProj - awayProj;
  const marketMarginHome = odds?.fav ? (odds.fav === g.homeAbbr ? spreadLine : -spreadLine) : null;

  // Market anchor: final total/margin = 70% model + 30% market.
  // The pre-anchor values are kept in `features` so the ledger can
  // refit K and the anchor weight against graded outcomes.
  const modelTotalRaw = line != null
    ? (1 - CBB_MARKET_ANCHOR) * rawModelTotal + CBB_MARKET_ANCHOR * line
    : rawModelTotal;
  const modelSpreadRaw = marketMarginHome != null
    ? (1 - CBB_MARKET_ANCHOR) * rawModelSpread + CBB_MARKET_ANCHOR * marketMarginHome
    : rawModelSpread;

  const modelTotal = Math.round(modelTotalRaw);
  const modelSpread = Math.round(modelSpreadRaw) + 0;
  // Split the anchored total by the anchored margin so the displayed
  // scores, total, and spread always agree with each other.
  const projHome = Math.round((modelTotal + modelSpread) / 2);
  const projAway = modelTotal - projHome;

  // Win probability: market ML (60%) blended with model margin (40%)
  // when ML odds exist; model-only otherwise (v1 silently used 50%
  // for a missing ML, dragging every no-ML game toward a coin flip).
  const spreadWP = normCdf(modelSpreadRaw / 11.5);
  const mlHomeWP = mlToProb(odds?.homeML);
  const homeWP = hasTeamData
    ? (mlHomeWP != null ? mlHomeWP * 0.6 + spreadWP * 0.4 : spreadWP)
    : (mlHomeWP ?? spreadWP);
  const awayWP = 1 - homeWP;

  if (odds?.total && odds.books >= 2) dataSources.push(`Odds API: ${odds.books} books, line ${odds.total} (${odds.range.min}-${odds.range.max})`);
  const edge = line != null ? modelTotal - line : null;
  let overW = 0, underW = 0;
  if (line != null && edge != null && Math.abs(edge) >= 2) {
    if (edge > 0) { overW += 3.0; reasons.push(`Model v2.1: ${modelTotal} > line ${line} (+${edge.toFixed(1)} pts)`); }
    else { underW += 3.0; reasons.push(`Model v2.1: ${modelTotal} < line ${line} (${edge.toFixed(1)} pts)`); }
    dataSources.push(`Additive ratings (K=${CBB_RATING_K}, prior=${CBB_PRIOR_GAMES}g, market anchor ${CBB_MARKET_ANCHOR}): raw ${rawModelTotal.toFixed(1)} -> ${modelTotal}`);
  } else if (line == null) {
    reasons.push(`Model v2.1: ${modelTotal} total — no line yet, no total pick`);
  }
  if (awayTeam) reasons.push(`${g.awayAbbr}: ${awayTeam.ppg} PPG, ${awayTeam.oppg} OPPG (${awayTeam.w}-${awayTeam.l})`);
  if (homeTeam) reasons.push(`${g.homeAbbr}: ${homeTeam.ppg} PPG, ${homeTeam.oppg} OPPG (${homeTeam.w}-${homeTeam.l})`);
  reasons.push(`Win prob: ${g.awayAbbr} ${(awayWP * 100).toFixed(0)}% / ${g.homeAbbr} ${(homeWP * 100).toFixed(0)}%`);

  const call = line == null ? null : (modelTotal > line ? "OVER" : modelTotal < line ? "UNDER" : "TOSS-UP");
  const absEdge = edge != null ? Math.abs(edge) : 0;
  let conf = 30;
  if (hasTeamData) conf += 15;
  if (absEdge >= 2 && absEdge <= 6) conf += 14;
  else if (absEdge > 6 && absEdge <= 12) conf += 18;
  else if (absEdge > 12) conf += 5;
  if (awayRest > 0 || homeRest > 0) conf += 5;
  const strength = Math.min(88, Math.max(25, conf));

  let spreadCall = null, spreadReason = "";
  const modelVsSpread = marketMarginHome == null ? 0 : modelSpread - marketMarginHome;
  if (marketMarginHome != null && Math.abs(modelVsSpread) >= 2) {
    spreadCall = modelSpread > marketMarginHome ? g.homeAbbr : g.awayAbbr;
    spreadReason = `Model margin ${modelSpread > 0 ? "+" : ""}${modelSpread} vs market home margin ${marketMarginHome > 0 ? "+" : ""}${marketMarginHome} (${odds.fav} -${spreadLine})`;
  }

  let mlPick = null, mlReason = "";
  if (homeWP > 0.58) { mlPick = g.homeAbbr; mlReason = `${g.homeAbbr} ${(homeWP * 100).toFixed(0)}% + home court`; }
  else if (awayWP > 0.55) { mlPick = g.awayAbbr; mlReason = `${g.awayAbbr} ${(awayWP * 100).toFixed(0)}% on road`; }

  return {
    consensus: {
      totalCall: call, strength, spreadCall, spreadReason,
      moneylinePick: mlPick, moneylineReason: mlReason,
      votes: { over: overW.toFixed(1), under: underW.toFixed(1) },
      reasons, dataSources, modelTotal, modelSpread,
      awayPts: projAway, homePts: projHome,
      edgeSize: absEdge.toFixed(1),
      parkFactor: null,
      awayWinProb: (awayWP * 100).toFixed(0), homeWinProb: (homeWP * 100).toFixed(0),
      awayPitcher: null, homePitcher: null, awayPyth: null, homePyth: null,
      projPace: null,
      awayB2B: awayB2B, homeB2B: homeB2B,
      noPick: !hasTeamData, noPickReason: !hasTeamData ? "Stats unavailable" : null,
      isPlayoffs: playoffs,
      tournamentRound: null, tournamentDiscount: null, liveProjectedTotal: null,
      awayKenPom: null, homeKenPom: null, recentFormTotal: 0, valueTier: null, probEdge: null,
      // Logged with the lock/grade so coefficients can be refit from
      // outcomes instead of guessed. This is the accuracy flywheel.
      features: {
        model: "cbb-v2.1", k: CBB_RATING_K, priorGames: CBB_PRIOR_GAMES, marketAnchor: CBB_MARKET_ANCHOR,
        awayGP, homeGP,
        awayPPG: +awayPPG.toFixed(2), awayOPPG: +awayOPPG.toFixed(2),
        homePPG: +homePPG.toFixed(2), homeOPPG: +homeOPPG.toFixed(2),
        rawModelTotal: +rawModelTotal.toFixed(2), rawModelSpread: +rawModelSpread.toFixed(2),
        line, marketMarginHome, blowoutBump: +blowoutBump.toFixed(2), mismatchSpread: +mismatchSpread.toFixed(2),
      },
    },
    modelTotal, currentTotal: line,
  };
}
