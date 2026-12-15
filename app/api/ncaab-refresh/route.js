import { NextResponse } from "next/server";
import { buildCBBPredictionV2 } from "../../../lib/cbbModel.js";
export const maxDuration = 60;

// CBB: 350+ teams, no fixed abbreviation map — ESPN abbreviations are
// used as-is. Odds matching uses teamNameMatches (exact / nickname),
// not the abbreviation map, so shared-city collisions are avoided.
function norm(a) { return a ? a.toUpperCase() : ""; }
function mlToProb(ml) { if (!ml) return 0.5; return ml < 0 ? Math.abs(ml)/(Math.abs(ml)+100) : 100/(ml+100); }

// CBB league averages (starting point, NOT fitted: college scoring is
// lower and slower than the NBA — ~73 PPG on ~70 possessions).
const NBA_AVG_PPG = 73;
const NBA_AVG_PACE = 70;

// No hardcoded season fallbacks in v2. If ESPN standings fail for a
// team, that team is flagged as stats-unavailable and no pick is locked
// for its game (see findTeam / hasTeamData below).

// Playoffs are detected ONLY from ESPN's real season signal, never from
// the calendar. The old date check (month >= April, day >= 15) fired for
// every game from mid-April through December, so regular-season games in
// October were wrongly flagged as playoffs. ESPN scoreboard season:
// type 2 = regular season, type 3 = postseason (slug "post-season").
// On any fetch failure, default to false — never default to playoffs.
async function fetchIsPlayoffs() {
  try {
    const resp = await fetch("https://site.api.espn.com/apis/site/v2/sports/basketball/mens-college-basketball/scoreboard?limit=50", { cache: "no-store" });
    if (!resp.ok) return false;
    const data = await resp.json();
    const season = data?.season || {};
    if (season.type === 3) return true;
    for (const ev of (data?.events || [])) {
      const s = ev?.season || {};
      const slug = (s.slug || "").toLowerCase();
      if (s.type === 3 || slug.includes("post") || slug.includes("playoff")) return true;
    }
    return false;
  } catch { return false; }
}

// --- DATA FETCHING ---

async function fetchCBBTeamStats() {
  try {
    // Same endpoint bug as NFL: standings live at apis/v2, NOT
    // apis/site/v2 (which 404s). The old code silently fell back to the
    // 114-point league average for every team, masking the failure.
    // The apis/v2 shape is conferences directly under children, each
    // with standings.entries — walk recursively to cover both shapes.
    const resp = await fetch("https://site.api.espn.com/apis/v2/sports/basketball/mens-college-basketball/standings", { cache: "no-store" });
    if (!resp.ok) return { error: `${resp.status}`, teams: {} };
    const data = await resp.json();
    const teams = {};
    const walk = (node) => {
      for (const entry of (node?.standings?.entries || [])) {
        const abbr = norm(entry.team?.abbreviation || "");
        const name = (entry.team?.displayName || "").toLowerCase();
        const short = (entry.team?.shortDisplayName || "").toLowerCase();
        const stats = {};
        // CBB standings trap (Nov 1, 2026): each entry's stats array
        // repeats the same names for every split — overall first, then
        // home_, road_, vsaprankedteams_, vsconf_, etc., each with a
        // different type. A plain overwrite loop ends on the LAST split
        // (conference, 0-0 in early November for almost everyone),
        // zeroing real overall stats and yielding 0 entries. First
        // occurrence wins: the overall block is first, so it is kept.
        for (const s of (entry.stats || [])) { if (stats[s.name] === undefined) stats[s.name] = parseFloat(s.value) || 0; }
        const w = stats.wins || 0, l = stats.losses || 0, gp = w + l || 1;
        // Totals take priority; per-game averages are the fallback.
        // No league-average fallback here: a team with neither is
        // stats-unavailable (findTeam returns null, no pick is locked).
        const ppg = stats.pointsFor ? stats.pointsFor / gp : (stats.avgPointsFor || 0);
        const oppg = stats.pointsAgainst ? stats.pointsAgainst / gp : (stats.avgPointsAgainst || 0);
        if (!ppg && !oppg) continue;
        const info = { w, l, gp, ppg: +ppg.toFixed(1), oppg: +oppg.toFixed(1), diff: +(ppg - oppg).toFixed(1) };
        if (abbr) teams[abbr] = info;
        if (name) teams[name] = info;
        if (short) teams[short] = info;
      }
      for (const c of (node?.children || [])) walk(c);
    };
    walk(data);
    return { teams };
  } catch (e) { return { error: e.message, teams: {} }; }
}

async function fetchRecentSchedule() {
  const schedule = {};
  const dates = [];
  for (let i = 1; i <= 3; i++) {
    const d = new Date(); d.setDate(d.getDate() - i);
    dates.push(d);
  }
  // Parallel (same reason as NFL: sequential day-by-day fetches add up).
  const results = await Promise.all(dates.map(async (d) => {
    const ds = d.toISOString().split("T")[0].replace(/-/g, "");
    try {
      const resp = await fetch(`https://site.api.espn.com/apis/site/v2/sports/basketball/mens-college-basketball/scoreboard?dates=${ds}&limit=50`, { cache: "no-store" });
      if (!resp.ok) return null;
      return await resp.json();
    } catch { return null; }
  }));
  for (let idx = 0; idx < results.length; idx++) {
    const data = results[idx];
    if (!data) continue;
    const d = dates[idx];
    for (const ev of (data.events || [])) {
      const comp = ev.competitions?.[0];
      if (!comp) continue;
      for (const t of (comp.competitors || [])) {
        const abbr = norm(t.team?.abbreviation || "");
        if (abbr) {
          if (!schedule[abbr]) schedule[abbr] = [];
          schedule[abbr].push(d.toISOString().split("T")[0]);
        }
      }
    }
  }
  return schedule;
}


async function fetchRecentForm() {
  // Last 7 days of final NBA games -> per-team recent PPG/OPPG.
  // Returns {} on any failure; callers blend only when >=3 games exist.
  const form = {};
  try {
    const dates = [];
    for (let i = 1; i <= 7; i++) {
      const d = new Date(); d.setDate(d.getDate() - i);
      dates.push(d);
    }
    // Parallel (sums are order-independent, so fetching days together
    // does not change the result, only the speed).
    const results = await Promise.all(dates.map(async (d) => {
      const ds = d.toISOString().split("T")[0].replace(/-/g, "");
      const resp = await fetch(`https://site.api.espn.com/apis/site/v2/sports/basketball/mens-college-basketball/scoreboard?dates=${ds}&limit=50`, { cache: "no-store" });
      if (!resp.ok) return null;
      return await resp.json();
    }));
    for (const data of results) {
      if (!data) continue;
      for (const ev of (data.events || [])) {
        if (ev.status?.type?.name !== "STATUS_FINAL") continue;
        const comp = ev.competitions?.[0];
        if (!comp) continue;
        for (const t of (comp.competitors || [])) {
          const abbr = norm(t.team?.abbreviation || "");
          const opp = comp.competitors.find((x) => x !== t);
          if (!abbr || !opp) continue;
          if (!form[abbr]) form[abbr] = { pf: 0, pa: 0, n: 0 };
          form[abbr].pf += parseInt(t.score) || 0;
          form[abbr].pa += parseInt(opp.score) || 0;
          form[abbr].n++;
        }
      }
    }
  } catch {}
  const out = {};
  for (const [k, v] of Object.entries(form)) {
    if (v.n >= 3) out[k] = { ppg: +(v.pf / v.n).toFixed(1), oppg: +(v.pa / v.n).toFixed(1), n: v.n };
  }
  return out;
}

async function fetchCBBOdds() {
  const key = process.env.ODDS_API_KEY;
  if (!key) return { error: "No key", games: [] };
  try {
    // Try playoffs endpoint first, then fall back to regular season
    const endpoints = ["basketball_ncaab"];
    for (const sport of endpoints) {
      const r = await fetch(`https://api.the-odds-api.com/v4/sports/${sport}/odds/?apiKey=${key}&regions=us&markets=totals,spreads,h2h&oddsFormat=american`);
      if (r.ok) {
        const games = await r.json() || [];
        if (games.length > 0) return { games, remaining: r.headers.get("x-requests-remaining"), sport };
      }
    }
    return { games: [], remaining: null };
  } catch (e) { return { error: e.message, games: [] }; }
}

function fuzzy(a, b) {
  if (!a || !b) return false;
  const x = a.toLowerCase().replace(/[^a-z0-9]/g, " ").trim();
  const y = b.toLowerCase().replace(/[^a-z0-9]/g, " ").trim();
  if (x === y || x.includes(y) || y.includes(x)) return true;
  return x.split(/\s+/).filter(w => w.length > 3).some(w => y.split(/\s+/).filter(v => v.length > 3).includes(w));
}

// teamNameMatches: strict team-name match for odds outcomes.
// fuzzy() matches ANY shared word longer than 3 letters, so two teams
// sharing a city ("Los Angeles Chargers" vs "Los Angeles Rams") match
// BOTH sides, and the last outcome overwrites both ML prices (both -310).
// This matcher requires an exact full name, an abbreviation, or the
// distinctive last word (the nickname: Chargers vs Rams, Jets vs Giants).
function teamNameMatches(oName, fullName, abbr) {
  if (!oName || !fullName) return false;
  const n = oName.toLowerCase().replace(/[^a-z0-9]/g, " ").trim();
  const f = fullName.toLowerCase().replace(/[^a-z0-9]/g, " ").trim();
  if (n === f) return true;
  if (abbr && n === abbr.toLowerCase()) return true;
  const nLast = n.split(/\s+/).pop();
  const fLast = f.split(/\s+/).pop();
  return !!(nLast && fLast && nLast === fLast);
}

function modeVal(arr) {
  if (!arr.length) return null;
  const counts = new Map();
  for (const v of arr) counts.set(v, (counts.get(v) || 0) + 1);
  let best = null, bestCount = -1;
  for (const [v, c] of counts) if (c > bestCount) { best = v; bestCount = c; }
  return { value: best, count: bestCount };
}
function medianVal(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
}
function roundHalf(x) { return Math.round(x * 2) / 2; }
function consensusVal(arr) {
  // Most common book line; tie -> median rounded to nearest half-point.
  // Never an average: the line shown must be a real book line format,
  // never a phantom like -12.2 or 222.2 that no book offers.
  if (!arr.length) return { value: 0, count: 0 };
  const counts = new Map();
  for (const v of arr) counts.set(v, (counts.get(v) || 0) + 1);
  const maxC = Math.max(...counts.values());
  const tied = [...counts.entries()].filter(([, c]) => c === maxC).map(([v]) => v);
  if (tied.length === 1) return { value: tied[0], count: maxC };
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  const rawMedian = s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  return { value: roundHalf(rawMedian), count: maxC };
}
function parseOdds(og, aN, hN, aA, hA) {
  if (!og?.length) return null;
  let m = og.find(o => teamNameMatches(o.away_team, aN, aA) && teamNameMatches(o.home_team, hN, hA));
  if (!m) m = og.find(o => (fuzzy(o.away_team, aN) || fuzzy(o.away_team, aA)) && (fuzzy(o.home_team, hN) || fuzzy(o.home_team, hA)));
  if (!m) return null;
  const totals = [], spreads = [], favNames = [], awayMLs = [], homeMLs = [];
  for (const b of (m.bookmakers || [])) for (const k of (b.markets || [])) {
    if (k.key === "totals") for (const o of (k.outcomes || [])) if (o.name === "Over" && o.point) totals.push(o.point);
    if (k.key === "spreads") for (const o of (k.outcomes || [])) if (o.point && o.point < 0) { spreads.push(Math.abs(o.point)); favNames.push(o.name); }
    if (k.key === "h2h") for (const o of (k.outcomes || [])) { if (teamNameMatches(o.name, aN, aA)) awayMLs.push(o.price); else if (teamNameMatches(o.name, hN, hA)) homeMLs.push(o.price); }
  }
  const totalC = consensusVal(totals);
  const spreadC = consensusVal(spreads);
  const favMode = modeVal(favNames);
  let fav = "";
  if (favMode) {
    const fn = favMode.value;
    if (teamNameMatches(fn, hN, hA) && !teamNameMatches(fn, aN, aA)) fav = hA;
    else if (teamNameMatches(fn, aN, aA) && !teamNameMatches(fn, hN, hA)) fav = aA;
    else if (fuzzy(fn, hN) || fuzzy(fn, hA)) fav = hA;
    else fav = aA;
  }
  const totalRange = totals.length ? { min: Math.min(...totals), max: Math.max(...totals) } : { min: 0, max: 0 };
  const spreadRange = spreads.length ? { min: Math.min(...spreads), max: Math.max(...spreads) } : { min: 0, max: 0 };
  return {
    total: totalC.value, books: totals.length, range: totalRange,
    spread: spreadC.value, fav,
    awayML: medianVal(awayMLs), homeML: medianVal(homeMLs),
    spreadBooks: spreads.length, spreadRange,
    spreadConsensusBooks: spreadC.count, totalConsensusBooks: totalC.count, totalRange,
    mlBooks: Math.max(awayMLs.length, homeMLs.length),
    mlRange: { awayMin: awayMLs.length ? Math.min(...awayMLs) : 0, awayMax: awayMLs.length ? Math.max(...awayMLs) : 0, homeMin: homeMLs.length ? Math.min(...homeMLs) : 0, homeMax: homeMLs.length ? Math.max(...homeMLs) : 0 },
  };
}

function findTeam(teams, abbr, name) {
  const n = norm(abbr);
  const found = teams[n] || teams[abbr] || teams[name?.toLowerCase()];
  if (found && found.ppg) return found;
  // Fallback to hardcoded 2025-26 season stats
  // v2: no stale fallback. Missing team = no pick (flagged in UI).
  return null;
}

// ==========================================
// CBB PREDICTION ENGINE — v2 (Dec 15, 2026 overhaul)
// The v1 pace-ratio model ran systematically low (four straight
// 20+ point undershoots, Dec 7-9). It is replaced by the additive
// damped-ratings model in lib/cbbModel.js; see that file for the
// mechanism and the backtest. Same return shape, so the handler
// below is unchanged.
// ==========================================
function buildCBBPrediction(g, odds, awayTeam, homeTeam, b2bInfo, playoffs = false) {
  return buildCBBPredictionV2(g, odds, awayTeam, homeTeam, b2bInfo, playoffs);
}

// ==========================================
// MAIN HANDLER
// ==========================================
export async function POST(req) {
  const { games, lockedPredictions } = await req.json();
  const locked = lockedPredictions || {};

  const [oddsData, teamData, recentGames, recentForm, playoffs] = await Promise.all([
    fetchCBBOdds(), fetchCBBTeamStats(), fetchRecentSchedule(), fetchRecentForm(), fetchIsPlayoffs()
  ]);
  const teamStats = teamData.teams || {};
  // Recency blend (v2): 70% season / 30% last-7-days, only when a team
  // has >=3 recent finals. Otherwise season stats are used as-is and
  // the blend is flagged as unavailable in the model output.
  for (const [abbr, rf] of Object.entries(recentForm || {})) {
    const base = teamStats[abbr];
    if (base?.ppg) {
      teamStats[abbr] = { ...base, ppg: +(base.ppg * 0.7 + rf.ppg * 0.3).toFixed(1), oppg: +(base.oppg * 0.7 + rf.oppg * 0.3).toFixed(1), recentForm: rf };
    }
  }

  // B2B detection
  const yesterday = new Date(Date.now() - 86400000).toISOString().split("T")[0];
  const twoDaysAgo = new Date(Date.now() - 2*86400000).toISOString().split("T")[0];
  const threeDaysAgo = new Date(Date.now() - 3*86400000).toISOString().split("T")[0];
  const b2bInfo = {};
  for (const [team, dates] of Object.entries(recentGames)) {
    const playedYesterday = dates.includes(yesterday);
    const gamesIn3Days = [yesterday, twoDaysAgo, threeDaysAgo].filter(d => dates.includes(d)).length;
    b2bInfo[team] = { isB2B: playedYesterday, is3in4: gamesIn3Days >= 2, recentGames: gamesIn3Days };
  }

  const gameSummaries = games.map(g => ({
    ...g, sport: "ncaab",
    odds: parseOdds(oddsData.games, g.away, g.home, g.awayAbbr, g.homeAbbr),
    awayTeam: findTeam(teamStats, g.awayAbbr, g.away),
    homeTeam: findTeam(teamStats, g.homeAbbr, g.home)
  }));

  const toAnalyze = gameSummaries.filter(g => !locked[g.espnId || g.id] && g.status !== "final");

  const results = gameSummaries.map(g => {
    const odds = g.odds, status = g.status;
    const lockKey = g.espnId || g.id;

    if (locked[lockKey]) return { id: g.id, espnId: g.espnId, status, sport: "ncaab", awayScore: g.liveScore?.away??null, homeScore: g.liveScore?.home??null, clock: g.liveScore?.clock||"", period: g.liveScore?.period ?? null, currentTotal: locked[lockKey].line||g.total, consensus: locked[lockKey].consensus||null, lockedPrediction: locked[lockKey], isNewPrediction: false, currentSpread: odds?.fav?`${odds.fav} -${odds.spread}`:null, oddsRange: odds?.range||null, numBooks: odds?.books||0, oddsAudit: odds ? { spreadBooks: odds.spreadBooks||0, spreadRange: odds.spreadRange||null, spreadConsensusBooks: odds.spreadConsensusBooks||0, totalConsensusBooks: odds.totalConsensusBooks||0, totalRange: odds.totalRange||null, mlBooks: odds.mlBooks||0, mlRange: odds.mlRange||null } : null, oddsSpread: odds?.fav?{fav:odds.fav,line:-odds.spread}:null, oddsTotal: odds?.total||null, oddsML: (odds?.awayML||odds?.homeML)?{away:odds.awayML,home:odds.homeML}:null, injuries: null };
    if (status === "final") return { id: g.id, espnId: g.espnId, status, sport: "ncaab", awayScore: g.liveScore?.away??null, homeScore: g.liveScore?.home??null, clock: g.liveScore?.clock||"", period: g.liveScore?.period ?? null, currentTotal: odds?.total||g.total, currentSpread: odds?.fav?`${odds.fav} -${odds.spread}`:null, oddsRange: odds?.range||null, numBooks: odds?.books||0, oddsAudit: odds ? { spreadBooks: odds.spreadBooks||0, spreadRange: odds.spreadRange||null, spreadConsensusBooks: odds.spreadConsensusBooks||0, totalConsensusBooks: odds.totalConsensusBooks||0, totalRange: odds.totalRange||null, mlBooks: odds.mlBooks||0, mlRange: odds.mlRange||null } : null, oddsSpread: odds?.fav?{fav:odds.fav,line:-odds.spread}:null, oddsTotal: odds?.total||null, oddsML: (odds?.awayML||odds?.homeML)?{away:odds.awayML,home:odds.homeML}:null, consensus: null, lockedPrediction: null, noPregamePrediction: true, isNewPrediction: false, injuries: null };

    const pred = buildCBBPrediction(g, odds, g.awayTeam, g.homeTeam, b2bInfo, playoffs);
    return {
      id: g.id, espnId: g.espnId, status, sport: "ncaab",
      awayScore: g.liveScore?.away??null, homeScore: g.liveScore?.home??null,
      clock: g.liveScore?.clock||null, period: g.liveScore?.period ?? null, currentTotal: pred.currentTotal,
      currentSpread: odds?.fav?`${odds.fav} -${odds.spread}`:null,
      oddsRange: odds?.range||null, numBooks: odds?.books||0, oddsAudit: odds ? { spreadBooks: odds.spreadBooks||0, spreadRange: odds.spreadRange||null, spreadConsensusBooks: odds.spreadConsensusBooks||0, totalConsensusBooks: odds.totalConsensusBooks||0, totalRange: odds.totalRange||null, mlBooks: odds.mlBooks||0, mlRange: odds.mlRange||null } : null,
      oddsSpread: odds?.fav?{fav:odds.fav,line:-odds.spread}:null,
      oddsTotal: odds?.total||null,
      oddsML: (odds?.awayML||odds?.homeML)?{away:odds.awayML||0,home:odds.homeML||0}:null,
      consensus: (!odds?.total ? { ...pred.consensus, noPick: true, noPickReason: 'No Odds line', totalCall: null } : pred.consensus),
      isNewPrediction: (status === "scheduled" || status === undefined) && pred.consensus && !pred.consensus.noPick,
      injuries: null
    };
  });

  return NextResponse.json({
    updates: results, analyzedCount: toAnalyze.length, sport: "ncaab",
    sources: {
      oddsAPI: oddsData.error ? `x ${oddsData.error}` : `OK ${oddsData.games?.length} (${oddsData.remaining} left)`,
      espnStats: teamData.error ? `x ${teamData.error}` : `OK ${Object.keys(teamStats).length} entries`,
      b2b: `${Object.values(b2bInfo).filter(b => b.isB2B).length} teams on B2B`,
      playoffs: playoffs ? "ACTIVE (-4 pts, -3 pace)" : "Regular season"
    }
  });
}
