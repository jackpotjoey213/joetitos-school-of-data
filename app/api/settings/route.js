import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

// Supabase ledger (Dec 15, 2026 overhaul draft).
// Changes vs Nov 12 version:
//  1. GET never claims trackerAvailable:true when the predictions or
//     locks read actually failed. Each read's error is returned under
//     its own key (predictionsError / locksError) and the frontend
//     banner shows it. The old route swallowed the locks error into
//     locks:[] and ignored its own `error` field in the UI, so a
//     broken ledger looked exactly like an empty-but-healthy one.
//  2. POST type "lock": any browser that creates/updates a pregame
//     lock also upserts it to the server, so the pick exists server-
//     side even before the cron is scheduled. One open browser before
//     tipoff now seeds the record for every browser.
//  3. POST type "prediction": single upsert on
//     (user_id, game_id, sport) instead of select-then-insert/update
//     (which raced and could duplicate), and it writes the full
//     record — spread line, percentages, model spread, features —
//     so the server copy can rebuild the tracker log exactly.
//     If the extra columns don't exist yet (SQL not run), it retries
//     with the legacy column set and returns a warning instead of
//     failing the write outright.
//  4. GET ?health=1: booleans + row counts + last lock/grade times,
//     no secret values. This is the "is it working or not" answer in
//     one URL, checkable without opening the site or pressing Refresh.
function getClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || "";
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "";
  if (!url || !key) return null;
  try { return createClient(url, key); } catch { return null; }
}

export async function GET(req) {
  const url = new URL(req.url);
  const supabase = getClient();
  const env = {
    supabaseUrl: !!process.env.NEXT_PUBLIC_SUPABASE_URL,
    serviceRoleKey: !!process.env.SUPABASE_SERVICE_ROLE_KEY,
    anonKey: !!process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    cronSecret: !!process.env.CRON_SECRET,
    oddsApiKey: !!process.env.ODDS_API_KEY,
  };
  if (!supabase) {
    return NextResponse.json({ trackerAvailable: false, settings: { model_weights: {}, team_calibrations: {} }, predictions: [], locks: [], env, error: "Supabase env vars missing (NEXT_PUBLIC_SUPABASE_URL and a key are required)" });
  }
  try {
    const userId = req.headers.get("x-user-id") || "default";
    const [settingsRes, predRes, lockRes] = await Promise.all([
      supabase.from("user_settings").select("*").eq("user_id", userId).maybeSingle(),
      supabase.from("predictions").select("*").eq("user_id", userId).order("game_date", { ascending: false }).limit(1000),
      supabase.from("locks").select("*").eq("user_id", userId).order("game_date", { ascending: false }).limit(1000),
    ]);
    const predictionsError = predRes.error?.message || null;
    const locksError = lockRes.error?.message || null;
    const body = {
      trackerAvailable: !predictionsError,
      settings: settingsRes.data || { model_weights: {}, team_calibrations: {} },
      predictions: predRes.data || [],
      locks: lockRes.data || [],
      ...(predictionsError ? { predictionsError } : {}),
      ...(locksError ? { locksError } : {}),
    };
    if (url.searchParams.get("health") === "1") {
      body.health = {
        env,
        predictions: body.predictions.length,
        locks: body.locks.length,
        lastPredictionDate: body.predictions[0]?.game_date || null,
        lastLockDate: body.locks[0]?.game_date || null,
        predictionsError, locksError,
      };
    }
    return NextResponse.json(body);
  } catch (e) {
    return NextResponse.json({ trackerAvailable: false, settings: { model_weights: {}, team_calibrations: {} }, predictions: [], locks: [], env, error: e.message });
  }
}

export async function POST(req) {
  const supabase = getClient();
  const body = await req.json().catch(() => ({}));
  if (!supabase) return NextResponse.json({ ok: false, trackerAvailable: false, error: "Supabase env vars missing" });
  const userId = body.userId || "default";
  try {
    if (body.type === "settings") {
      const { error } = await supabase.from("user_settings").upsert(
        { user_id: userId, model_weights: body.weights || {}, team_calibrations: body.teamCal || {}, updated_at: new Date().toISOString() },
        { onConflict: "user_id" }
      );
      if (error) return NextResponse.json({ ok: false, trackerAvailable: true, error: error.message });
      return NextResponse.json({ ok: true, trackerAvailable: true });
    }

    if (body.type === "lock") {
      const lock = body.lock || {};
      const row = {
        user_id: userId, game_id: String(body.gameId), sport: body.sport || lock.sport || "nba",
        game_date: body.gameDate || null, start_time: lock.gameStartTime || null,
        away_abbr: lock.gameInfo?.away || null, home_abbr: lock.gameInfo?.home || null,
        line: lock.line ?? null, spread_call: lock.spreadCall || null,
        total_call: lock.totalCall || null, moneyline_pick: lock.moneylinePick || null,
        lock, locked_at: lock.lockedAt || new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      const { error } = await supabase.from("locks").upsert(row, { onConflict: "user_id,game_id,sport" });
      if (error) return NextResponse.json({ ok: false, trackerAvailable: true, error: error.message });
      return NextResponse.json({ ok: true, trackerAvailable: true });
    }

    if (body.type === "prediction") {
      const full = {
        user_id: userId, game_id: String(body.gameId), sport: body.sport || "nba",
        away_team: body.away, home_team: body.home,
        predicted_total: body.predictedTotal, actual_total: body.actualTotal,
        total_call: body.totalCall, line: body.line,
        total_correct: body.totalCorrect, spread_correct: body.spreadCorrect,
        moneyline_correct: body.moneylineCorrect ?? null,
        moneyline_pick: body.moneylinePick || null, spread_call: body.spreadCall || null,
        spread_fav: body.spreadOdds?.fav || null,
        spread_line: body.spreadOdds?.line ?? null,
        model_spread: body.modelSpread ?? null,
        total_pct: body.totalPct ?? null, spread_pct: body.spreadPct ?? null, ml_pct: body.mlPct ?? null,
        locked_at: body.lockedAt || null,
        features: body.features || null,
        total_error: body.totalError, game_date: body.date,
      };
      let { error } = await supabase.from("predictions").upsert(full, { onConflict: "user_id,game_id,sport" });
      if (error && /column|schema cache|unique|constraint/i.test(error.message || "")) {
        // Pre-overhaul schema: retry with only the columns the Nov 12
        // code wrote, and say so. The grade still lands; the SQL
        // upgrade is what unlocks the full record.
        const legacy = { ...full };
        for (const k of ["spread_fav", "spread_line", "model_spread", "total_pct", "spread_pct", "ml_pct", "locked_at", "features", "moneyline_correct"]) delete legacy[k];
        const retry = await supabase.from("predictions").upsert(legacy, { onConflict: "user_id,game_id,sport" });
        if (!retry.error) return NextResponse.json({ ok: true, trackerAvailable: true, warning: "Legacy schema — run supabase-overhaul.sql for the full record" });
        error = retry.error;
      }
      if (error) return NextResponse.json({ ok: false, trackerAvailable: true, error: error.message });
      return NextResponse.json({ ok: true, trackerAvailable: true });
    }

    return NextResponse.json({ error: "Unknown type" }, { status: 400 });
  } catch (e) {
    return NextResponse.json({ ok: false, trackerAvailable: false, error: e.message });
  }
}
