import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { marketMarginHome, gradeTotal, gradeSpread, gradeML } from "../../../lib/grading.js";
import { perBetPcts } from "../../../lib/pcts.js";

// Server-side auto-locking + grading (Dec 15, 2026 overhaul draft).
// Changes vs Nov 12 version:
//  1. GET handler added. Vercel Cron invokes with GET (and sends
//     Authorization: Bearer <CRON_SECRET> automatically when the
//     CRON_SECRET env var exists) — the old POST-only route would
//     have answered a Vercel cron run with 405. NOTE: Vercel crons
//     run on the PRODUCTION deployment only, never on preview
//     branches; while testing on revamp-nba-nfl-v2, an external
//     scheduler must call the preview URL (see README draft).
//  2. Grading reads 7 days of scores, not 1: a missed day (or a
//     weekend with no run) no longer orphans finals forever. The
//     refresh/lock half still only considers yesterday..tomorrow.
//  3. All writes are upserts on (user_id, game_id, sport): no
//     select-then-insert race, no duplicate graded rows.
//  4. Refresh-route failures are surfaced in the summary. The old
//     code parsed a failed/HTML response as {} and silently locked
//     nothing — indistinguishable from "no games today".
//  5. Every run appends its summary to ledger_runs (if the table
//     exists), so scheduler health is a table query, not a guess.
//  6. Graded rows carry the full record (spread line, percentages,
//     features) matching the settings-route shape.
export const maxDuration = 60;

function getClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || "";
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "";
  if (!url || !key) return null;
  try { return createClient(url, key); } catch { return null; }
}
function ptDateStr(offsetDays = 0) {
  const d = new Date(); d.setDate(d.getDate() + offsetDays);
  return d.toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
}
function ptDateFromIso(iso) {
  try { return new Date(iso).toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" }); } catch { return ptDateStr(0); }
}

async function run(req) {
  const secret = process.env.CRON_SECRET || "";
  const auth = req.headers.get("authorization") || "";
  if (!secret || auth !== `Bearer ${secret}`) {
    return NextResponse.json({ ok: false, error: secret ? "unauthorized" : "CRON_SECRET env var is not set" }, { status: 401 });
  }
  const supabase = getClient();
  if (!supabase) return NextResponse.json({ ok: false, error: "Supabase env vars missing (NEXT_PUBLIC_SUPABASE_URL and a key are required)" }, { status: 500 });

  const url = new URL(req.url);
  const onlySport = url.searchParams.get("sport");
  const sports = onlySport ? [onlySport] : ["nba", "nfl", "ncaab"];
  const proto = req.headers.get("x-forwarded-proto") || "https";
  const base = `${proto}://${req.headers.get("host")}`;
  const summary = { ok: true, ranAt: new Date().toISOString(), locked: 0, updated: 0, graded: 0, skippedNoPick: 0, skippedQuota: 0, errors: [], quotaLeft: null };
  let quotaLow = false;

  for (const sport of sports) {
    try {
      const scoresResp = await fetch(`${base}/api/${sport}-scores?days=7`, { cache: "no-store" });
      if (!scoresResp.ok) { summary.errors.push(`${sport} scores: HTTP ${scoresResp.status}`); continue; }
      const scores = await scoresResp.json().catch(() => null);
      if (!scores?.games) { summary.errors.push(`${sport} scores: unreadable response`); continue; }
      const games = scores.games;
      const byId = new Map(games.map((g) => [String(g.espnId || g.id), g]));

      const { data: lockRows, error: lockErr } = await supabase.from("locks").select("*").eq("user_id", "default").eq("sport", sport);
      if (lockErr) { summary.errors.push(`${sport} locks read: ${lockErr.message} (run supabase-overhaul.sql if the table is missing)`); continue; }
      const serverLocks = {};
      for (const r of lockRows || []) serverLocks[String(r.game_id)] = r;

      // Grade every final in the 7-day window that has a server lock.
      for (const g of games) {
        if (g.status !== "final" || g.liveScore == null) continue;
        const key = String(g.espnId || g.id);
        const lock = serverLocks[key]?.lock || null;
        if (!lock || !(lock.line > 0)) continue;
        const at = g.liveScore.away + g.liveScore.home;
        const actualMarginHome = g.liveScore.home - g.liveScore.away;
        const predTotal = lock.modelTotal || ((lock.predAway || 0) + (lock.predHome || 0));
        const actualWinner = g.liveScore.away > g.liveScore.home ? g.awayAbbr : g.liveScore.home > g.liveScore.away ? g.homeAbbr : "draw";
        const tGrade = gradeTotal(at, lock.line, lock.totalCall);
        const sGrade = gradeSpread(actualMarginHome, lock.spreadOdds || null, lock.spreadCall, g.homeAbbr, g.awayAbbr);
        const mlGrade = gradeML(actualWinner === "draw" ? null : actualWinner, lock.moneylinePick);
        const row = {
          user_id: "default", game_id: key, sport, away_team: g.awayAbbr, home_team: g.homeAbbr,
          predicted_total: predTotal || 0, actual_total: at, total_call: lock.totalCall,
          line: lock.line,
          total_correct: tGrade === true ? true : tGrade === false ? false : null,
          spread_correct: sGrade === true ? true : sGrade === false ? false : null,
          moneyline_correct: mlGrade === true ? true : mlGrade === false ? false : null,
          moneyline_pick: lock.moneylinePick || null, spread_call: lock.spreadCall || null,
          spread_fav: lock.spreadOdds?.fav || null, spread_line: lock.spreadOdds?.line ?? null,
          model_spread: lock.modelSpread ?? null,
          total_pct: lock.totalPct ?? null, spread_pct: lock.spreadPct ?? null, ml_pct: lock.mlPct ?? null,
          locked_at: lock.lockedAt || null,
          features: lock.consensus?.features || null,
          total_error: at - (predTotal || at),
          game_date: g.startTime ? ptDateFromIso(g.startTime) : ptDateStr(0),
        };
        let { error: upErr } = await supabase.from("predictions").upsert(row, { onConflict: "user_id,game_id,sport" });
        if (upErr && /column|schema cache/i.test(upErr.message || "")) {
          // Pre-overhaul schema (e.g. moneyline_correct missing on a
          // predictions table that predates the SQL): retry without
          // the newer columns so the grade still lands, matching the
          // settings-route fallback.
          const legacy = { ...row };
          for (const k of ["spread_fav", "spread_line", "model_spread", "total_pct", "spread_pct", "ml_pct", "locked_at", "features", "moneyline_correct"]) delete legacy[k];
          const retry = await supabase.from("predictions").upsert(legacy, { onConflict: "user_id,game_id,sport" });
          upErr = retry.error;
        }
        if (upErr) summary.errors.push(`${sport} ${key} grade: ${upErr.message}`);
        else summary.graded++;
      }

      // Lock scheduled games (yesterday..tomorrow window only).
      if (quotaLow) { summary.skippedQuota++; continue; }
      const lockWindow = games.filter((g) => {
        const d = g.startTime ? ptDateFromIso(g.startTime) : null;
        return d && d >= ptDateStr(-1) && d <= ptDateStr(1);
      });
      const refreshResp = await fetch(`${base}/api/${sport}-refresh`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ games: lockWindow, lockedPredictions: {} }),
      });
      if (!refreshResp.ok) { summary.errors.push(`${sport} refresh: HTTP ${refreshResp.status}`); continue; }
      const refresh = await refreshResp.json().catch(() => null);
      if (!refresh?.updates) { summary.errors.push(`${sport} refresh: unreadable response (deployment protection or a crashed route?)`); continue; }
      const m = /\((\d+) left\)/.exec(refresh.sources?.oddsAPI || "");
      if (m) {
        summary.quotaLeft = parseInt(m[1], 10);
        if (summary.quotaLeft < 20) quotaLow = true;
      }
      for (const u of refresh.updates) {
        const g = byId.get(String(u.espnId || u.id));
        if (!g || u.status !== "scheduled") continue;
        if (!u.consensus || u.consensus.noPick || !((u.currentTotal || g.total) > 0)) { summary.skippedNoPick++; continue; }
        const lockTotalLine = u.currentTotal || g.total;
        const lockMkt = u.oddsSpread ? marketMarginHome(u.oddsSpread, g.homeAbbr) : null;
        const lockSpreadCall = (u.consensus.modelSpread != null && lockMkt != null && Math.abs(u.consensus.modelSpread - lockMkt) < 2) ? null : u.consensus.spreadCall;
        const lockCons = lockSpreadCall === u.consensus.spreadCall ? u.consensus : { ...u.consensus, spreadCall: lockSpreadCall };
        const lockPcts = perBetPcts(lockCons, sport, lockTotalLine, u.oddsSpread || null, g.homeAbbr, g.awayAbbr);
        const lock = {
          totalCall: u.consensus.totalCall, strength: u.consensus.strength,
          spreadCall: lockSpreadCall, moneylinePick: u.consensus.moneylinePick || null,
          predAway: u.consensus.awayPts || 0, predHome: u.consensus.homePts || 0,
          line: lockTotalLine, modelTotal: u.consensus.modelTotal || 0, modelSpread: u.consensus.modelSpread ?? null,
          consensus: lockCons, spreadOdds: u.oddsSpread || null, mlOdds: u.oddsML || null,
          totalPct: lockPcts.totalPct, spreadPct: lockPcts.spreadPct, mlPct: lockPcts.mlPct,
          gameInfo: { away: g.awayAbbr, home: g.homeAbbr }, gameStartTime: g.startTime || null,
          lockedAt: new Date().toISOString(), sport,
        };
        const key = String(g.espnId || g.id);
        const prev = serverLocks[key];
        const moved = !prev || prev.lock?.line !== lock.line
          || JSON.stringify(prev.lock?.spreadOdds || null) !== JSON.stringify(lock.spreadOdds || null)
          || JSON.stringify(prev.lock?.mlOdds || null) !== JSON.stringify(lock.mlOdds || null);
        if (prev && !moved) continue;
        const gameDate = g.startTime ? ptDateFromIso(g.startTime) : ptDateStr(0);
        const { error } = await supabase.from("locks").upsert({
          user_id: "default", game_id: key, sport, game_date: gameDate, start_time: g.startTime || null,
          away_abbr: g.awayAbbr, home_abbr: g.homeAbbr, line: lock.line,
          spread_call: lock.spreadCall, total_call: lock.totalCall,
          moneyline_pick: lock.moneylinePick, lock,
          locked_at: prev?.locked_at || lock.lockedAt, updated_at: lock.lockedAt,
        }, { onConflict: "user_id,game_id,sport" });
        if (error) summary.errors.push(`${sport} ${key} lock: ${error.message}`);
        else if (prev) summary.updated++;
        else summary.locked++;
      }
    } catch (e) {
      summary.errors.push(`${sport}: ${e.message}`);
    }
  }

  summary.ok = summary.errors.length === 0;
  // Best-effort run log; a missing ledger_runs table must not fail the run.
  try { await supabase.from("ledger_runs").insert({ summary }); } catch { /* ignore */ }
  return NextResponse.json(summary);
}

export async function GET(req) { return run(req); }
export async function POST(req) { return run(req); }
