// Alert logic for the FPL Draft notifier: a port of notify.py. No Deno or Supabase code here, so it runs under Node for tests.
// All times are Unix seconds. State is a plain JSON object that the caller persists between runs.

export const LEAGUE_ID = 49974;
export const MY_ENTRY_ID = 278651; // entry id: picks, ownership, transactions
export const MY_LEAGUE_ENTRY = 281264; // league-entry id: head-to-head matches
const TZ = "America/Los_Angeles";

const DRAFT = "https://draft.premierleague.com/api/";
const FIXTURES = "https://fantasy.premierleague.com/api/fixtures/"; // full season; same team ids

const KICKOFF_LEAD = 5 * 60;
const LINEUP_CHECK_LEAD = 3600;
const REMIND_BEFORE: Record<string, [number, string]> = { waivers_time: [6 * 3600, "6h"], deadline_time: [3 * 3600, "3h"] };
const LIVE_AFTER = 3 * 3600;
const SETTLE_POLL = 600;
const SETTLE_MAX = 12 * 3600;
const WAIVER_POLL = 300;
const WAIVER_MAX = 3 * 3600;
const IDLE_RECHECK = 30 * 60; // cheap to run here, so injury news is checked every 30 min while idle
const LIVE_INTERVAL = 60;

const POS: Record<number, string> = { 1: "GK", 2: "DEF", 3: "MID", 4: "FWD" };
const LABEL: Record<string, string> = {
  minutes: "minutes played", goals_scored: "GOAL", assists: "ASSIST", clean_sheets: "CLEAN SHEET",
  goals_conceded: "goals conceded", own_goals: "OWN GOAL", penalties_saved: "PENALTY SAVE",
  penalties_missed: "PENALTY MISS", yellow_cards: "YELLOW CARD", red_cards: "RED CARD",
  saves: "saves", bonus: "BONUS", defensive_contribution: "DEFENSIVE CONTRIBUTION",
};

export type State = Record<string, any>;
export type Alert = [string, string];
export type Fetcher = (url: string) => Promise<any>;

interface Player { id: number; name: string; pos: string; teamId: number; team: string; status: string; news: string; chance: number | null }

const ts = (s: string) => Date.parse(s) / 1000;
const part = (t: number, o: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat("en-US", { timeZone: TZ, ...o }).format(new Date(t * 1000));
const clock = (t: number) => part(t, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const dayClock = (t: number) => `${part(t, { weekday: "short" })} ${clock(t)}`;

/** Every URL is fetched at most once per run. */
function source(fetcher: Fetcher) {
  const memo = new Map<string, Promise<any>>();
  const get = (url: string) => {
    if (!memo.has(url)) memo.set(url, fetcher(url));
    return memo.get(url)!;
  };
  return {
    draft: (path: string) => get(DRAFT + path),
    bootstrap: () => get(DRAFT + "bootstrap-static"),
    league: () => get(DRAFT + `league/${LEAGUE_ID}/details`),
    elementStatus: () => get(DRAFT + `league/${LEAGUE_ID}/element-status`),
    transactions: () => get(DRAFT + `draft/league/${LEAGUE_ID}/transactions`),
    fixtures: () => get(FIXTURES),
  };
}
type Source = ReturnType<typeof source>;

async function players(src: Source): Promise<Map<number, Player>> {
  const bs = await src.bootstrap();
  const teams = new Map<number, string>(bs.teams.map((t: any) => [t.id, t.short_name]));
  return new Map(bs.elements.map((e: any) => [e.id, {
    id: e.id, name: e.web_name, pos: POS[e.element_type], teamId: e.team, team: teams.get(e.team)!,
    status: e.status, news: e.news, chance: e.chance_of_playing_next_round,
  }]));
}

async function mySquad(src: Source): Promise<number[]> {
  return (await src.elementStatus()).element_status.filter((x: any) => x.owner === MY_ENTRY_ID).map((x: any) => x.element);
}

async function picks(src: Source, entry: number, gw: number): Promise<any[] | null> {
  try {
    return (await src.draft(`entry/${entry}/event/${gw}`)).picks;
  } catch {
    return null; // 404 before that gameweek's deadline
  }
}

const startingXi = async (src: Source, entry: number, gw: number): Promise<number[]> =>
  ((await picks(src, entry, gw)) ?? []).filter((p) => p.position <= 11).map((p) => p.element);

async function myMatch(src: Source, gw: number) {
  const d = await src.league();
  const entries = new Map<number, any>(d.league_entries.map((e: any) => [e.id, e]));
  for (const m of d.matches) {
    if (m.event !== gw) continue;
    const a = m.league_entry_1, b = m.league_entry_2;
    if (a === MY_LEAGUE_ENTRY || b === MY_LEAGUE_ENTRY) {
      const o = entries.get(a === MY_LEAGUE_ENTRY ? b : a);
      if (o.entry_id) return { name: o.entry_name as string, entry: o.entry_id as number, match: m };
    }
  }
  return null;
}

/** These swing during a match, so they are only counted (and alerted) once that match is over. */
const AT_FULL_TIME = ["clean_sheets", "bonus"];

/** {stat: [points, value]} summed over this gameweek's fixtures. `over` holds the ids of finished fixtures. */
function ptsByStat(e: any, over: Set<number>): Record<string, [number, number]> {
  const out: Record<string, [number, number]> = {};
  for (const fx of e.explain ?? []) {
    for (const row of fx[0]) {
      if (AT_FULL_TIME.includes(row.stat) && !over.has(fx[1])) continue;
      const [p, v] = out[row.stat] ?? [0, 0];
      out[row.stat] = [p + row.points, v + row.value];
    }
  }
  return out;
}

const signed = (n: number) => (n > 0 ? `+${n}` : `${n}`);

export async function check(gw: number, state: State, pl: Map<number, Player>, src: Source): Promise<Alert[]> {
  const feed = await src.draft(`event/${gw}/live`);
  const live = feed.elements;
  const over = new Set<number>((feed.fixtures ?? []).filter((f: any) => f.finished || f.finished_provisional).map((f: any) => f.id));
  let alerts: Alert[] = [];
  const catchUp: string[] = [];
  const gwPicks = await picks(src, MY_ENTRY_ID, gw);
  const squad = gwPicks && new Set<number>(gwPicks.map((p) => p.element));
  const watch = await mySquad(src);
  for (const pid of watch) {
    const e = live[String(pid)], p = pl.get(pid);
    if (!e || !p) continue;
    const cur = ptsByStat(e, over);
    const total = e.stats.total_points;
    if (!(String(pid) in state)) { // first time we see this player this gameweek
      if (!squad) continue; // can't tell yet whether they were in this gameweek's squad: try again next time
      state[String(pid)] = cur;
      if (squad.has(pid)) { // these points were never reported: summarise once
        const scored = Object.entries(cur).filter(([, [pt]]) => pt).map(([k, [pt]]) => `${LABEL[k] ?? k} ${signed(pt)}`);
        if (scored.length) catchUp.push(`${p.name} ${total} pts (${scored.join(", ")})`);
      }
      continue; // signed after the deadline: record silently
    }
    const old = state[String(pid)];
    for (const [k, [pt, val]] of Object.entries(cur)) {
      const opt = old[k]?.[0] ?? 0;
      const d = pt - opt;
      if (d === 0) continue;
      let what = LABEL[k] ?? k;
      if (k === "minutes") {
        what = pt >= 2 ? "60+ minutes" : "playing";
        if (opt === 0 && d > 0 && (e.stats.starts ?? 0) === 0) what = "came off the bench";
      }
      if (k === "defensive_contribution") what = `defensive contribution reached (${val})`;
      if (k === "goals_conceded") what = `conceded (${val} so far)`;
      if (k === "bonus") what = `bonus (${val})`;
      alerts.push([`${d > 0 ? "🟢" : "🔴"} ${signed(d)}  ${p.name}`, `${what}. ${p.team} ${p.pos}, now ${total} pts`]);
    }
    // points that vanished entirely (e.g. clean sheet lost): stat present before, gone now
    for (const [k, [opt]] of Object.entries(old) as [string, [number, number]][]) {
      if (!(k in cur) && opt) alerts.push([`🔴 ${-opt}  ${p.name}`, `${LABEL[k] ?? k} lost, now ${total} pts`]);
    }
    state[String(pid)] = cur;
  }
  if (catchUp.length) alerts.unshift(["⏪ Catch-up: points since the last check", catchUp.join("\n")]);
  const seenNews = (state._news ??= {});
  for (const pid of watch) {
    const p = pl.get(pid);
    if (!p) continue;
    const before = seenNews[String(pid)];
    if (before && (before[0] !== p.status || before[1] !== p.news)) alerts.push([`🏥 NEWS: ${p.name}`, p.news || `status ${p.status}`]);
    seenNews[String(pid)] = [p.status, p.news];
  }
  const mm = await myMatch(src, gw);
  if (mm) {
    const total = (ids: number[]) => ids.reduce((s, i) => s + (live[String(i)]?.stats.total_points ?? 0), 0);
    const me = total(await startingXi(src, MY_ENTRY_ID, gw)), opp = total(await startingXi(src, mm.entry, gw));
    const line = (me > opp ? `You're winning ${me}-${opp}` : me < opp ? `You're losing ${me}-${opp}` : `Tied ${me}-${opp}`) + ` vs ${mm.name}`;
    alerts = alerts.map(([t, m]) => (t.startsWith("🏥") ? [t, m] : [t, `${m}\n🆚 ${line}`]));
    const fkey = `_final${gw}`;
    if (mm.match.finished && !(fkey in state)) {
      const res = me > opp ? "WIN 🏆" : me < opp ? "LOSS" : "DRAW";
      alerts.push([`🏁 Full time: ${res}`, `You ${me} - ${opp} ${mm.name}`]);
      state[fkey] = true;
    }
  }
  return alerts;
}

/** Squad players who are injured/doubtful or have no match in this gameweek. */
async function injuryFlags(src: Source, pl: Map<number, Player>, eventId: number): Promise<string[]> {
  const playing = new Set<number>();
  for (const f of await src.fixtures()) {
    if (f.event === eventId) {
      playing.add(f.team_h);
      playing.add(f.team_a);
    }
  }
  const flags: string[] = [];
  for (const pid of await mySquad(src)) {
    const p = pl.get(pid);
    if (!p) continue;
    if (!playing.has(p.teamId)) flags.push(`🚫 ${p.name} (${p.team}): NO MATCH this gameweek`);
    else if (p.status !== "a" || (p.chance !== null && p.chance < 100)) {
      const chance = p.chance !== null && !(p.news || "").includes("%") ? `, ${p.chance}% chance` : "";
      flags.push(`⚠️ ${p.name} (${p.team}): ${p.news || "status " + p.status}${chance}`);
    }
  }
  return flags;
}

export async function reminders(state: State, pl: Map<number, Player>, src: Source, now: number): Promise<Alert[]> {
  const sent: string[] = (state._rem ??= []);
  const out: Alert[] = [];
  for (const ev of (await src.bootstrap()).events.data) {
    if (ev.finished) continue;
    let upcoming = false;
    for (const [key, what] of [["waivers_time", "WAIVERS"], ["deadline_time", "SET YOUR LINEUP"]]) {
      if (!ev[key]) continue;
      const t = ts(ev[key]), left = t - now;
      if (left <= 0) continue;
      upcoming = true;
      const [secs, lab] = REMIND_BEFORE[key];
      const rid = `${ev.id}-${key}-${lab}`;
      if (left <= secs && !sent.includes(rid)) {
        sent.push(rid);
        const msg = key === "waivers_time" ? "Submit your waiver claims (priority order matters)" : "Set your starting XI/formation, check injuries first";
        const flags = await injuryFlags(src, pl, ev.id);
        const report = flags.length ? flags.join("\n") : "✅ Whole squad available, no blank games";
        out.push([`⏰ ${what} in ${lab}: GW${ev.id}`, `${msg}. Deadline ${dayClock(t)} your time\n${report}`]);
      }
    }
    if (upcoming) break; // only the next gameweek that still has a deadline ahead of us
  }
  return out;
}

export async function kickoffs(state: State, pl: Map<number, Player>, src: Source, now: number): Promise<Alert[]> {
  const sent: string[] = (state._ko ??= []);
  const mineAll = (await mySquad(src)).map((i) => pl.get(i)).filter(Boolean) as Player[];
  const short = new Map<number, string>([...pl.values()].map((p) => [p.teamId, p.team]));
  const out: Alert[] = [];
  for (const fx of await src.fixtures()) {
    if (fx.finished || !fx.kickoff_time || fx.started) continue;
    const t = ts(fx.kickoff_time), left = t - now, key = String(fx.id);
    if (!(left > 0 && left <= KICKOFF_LEAD) || sent.includes(key)) continue;
    sent.push(key);
    const mine = [...mineAll.filter((p) => p.teamId === fx.team_h), ...mineAll.filter((p) => p.teamId === fx.team_a)];
    if (!mine.length) continue;
    const xi = new Set(await startingXi(src, MY_ENTRY_ID, fx.event));
    const fmt = (l: Player[]) => l.map((p) => p.name + (p.status !== "a" ? " ⚠️" : "")).join(", ");
    let msg: string;
    if (xi.size) {
      const start = mine.filter((p) => xi.has(p.id)), bench = mine.filter((p) => !xi.has(p.id));
      msg = (start.length ? `In your 11: ${fmt(start)}` : "None of your 11") + (bench.length ? `\nBench: ${fmt(bench)}` : "");
    } else {
      msg = `You have: ${fmt(mine)} (XI not visible until the deadline)`;
    }
    out.push([`⚽ ${short.get(fx.team_h) ?? "?"} v ${short.get(fx.team_a) ?? "?"} starts ${clock(t)}`, msg]);
  }
  return out;
}

const HYPE = [
  "Fuck it, {sub} you're up. Go cook 🍳",
  "Manager's a clown 🤡 but we've got {sub} waiting. Let's go 😤",
  "No stress bro, {sub} off the bench is coming to save the day 🦸",
  "Bench him all you want, {sub} is about to drop a masterclass 🔥",
  "Their loss. {sub} gets the call, time to fucking eat 🍽️",
];
const MIN_FORMATION: Record<string, number> = { GK: 1, DEF: 3, MID: 2, FWD: 1 };

/** Who an auto-sub would bring on for `out`: bench order, same keeper rule and minimum formation as FPL. */
function autoSub(out: number, xi: Set<number>, bench: number[], skip: Set<number>, pl: Map<number, Player>): number | null {
  const pos = (i: number) => pl.get(i)?.pos ?? "";
  for (const b of bench) {
    if (skip.has(b)) continue;
    if ((pos(out) === "GK") !== (pos(b) === "GK")) continue;
    const after = [...xi].filter((i) => i !== out).concat(b);
    if (Object.entries(MIN_FORMATION).every(([k, n]) => after.filter((i) => pos(i) === k).length >= n)) return b;
  }
  return null;
}

/** After kickoff, once the live feed shows who is on the pitch: one alert per XI player who didn't start. */
export async function benched(gw: number, state: State, pl: Map<number, Player>, src: Source): Promise<Alert[]> {
  const gwPicks = await picks(src, MY_ENTRY_ID, gw);
  if (!gwPicks) return [];
  const feed = await src.draft(`event/${gw}/live`);
  const live = feed.elements;
  const done: number[] = (state._st ??= []);
  const sorted = [...gwPicks].sort((a, b) => a.position - b.position);
  const xi = new Set<number>(sorted.filter((p) => p.position <= 11).map((p) => p.element));
  const bench = sorted.filter((p) => p.position > 11).map((p) => p.element);
  const skip = new Set<number>([...(state._subs ?? []), ...(state._nostart ?? [])]); // already promised, or didn't start themselves
  const cur = new Set<number>(state._xi ?? xi); // the XI after the auto-subs already promised
  const playedNow = (i: number) => (live[String(i)]?.stats.starts ?? 0) > 0 || (live[String(i)]?.stats.minutes ?? 0) > 0;
  const out: Alert[] = [];
  for (const fx of feed.fixtures ?? []) {
    if (!fx.started || done.includes(fx.id)) continue;
    const teams = [fx.team_h, fx.team_a];
    const inFx = (i: number) => teams.includes(pl.get(i)?.teamId ?? -1);
    // wait until the feed has caught up: someone from each side is on the pitch
    const fresh = teams.every((t) => [...pl.values()].some((p) => p.teamId === t && playedNow(p.id)));
    if (!fresh && !(fx.finished || fx.finished_provisional)) continue;
    done.push(fx.id);
    for (const b of bench.filter(inFx)) if (!playedNow(b)) { (state._nostart ??= []).push(b); skip.add(b); }
    for (const pid of sorted.map((p) => p.element).filter((i) => xi.has(i) && inFx(i))) {
      if (playedNow(pid)) continue;
      const p = pl.get(pid)!;
      (state._nostart ??= []).push(pid);
      const sub = autoSub(pid, cur, bench, skip, pl);
      let msg: string;
      if (sub !== null) {
        skip.add(sub);
        (state._subs ??= []).push(sub);
        cur.delete(pid);
        cur.add(sub);
        state._xi = [...cur];
        const s = pl.get(sub)!;
        msg = HYPE[(state._hype = ((state._hype ?? gw) + 1) % HYPE.length)].replace("{sub}", s.name) + `\nAuto-sub in line: ${s.name} (${s.team} ${s.pos}), if ${p.name} doesn't come on and ${s.name} plays.`;
      } else {
        msg = `No valid auto-sub on the bench for him. Rest of the lads, pick up the slack 💪`;
      }
      out.push([`🪑 ${p.name} isn't starting (${p.team} ${p.pos})`, msg]);
    }
  }
  return out;
}

/** Id of the most recent unfinished gameweek whose waiver deadline has passed. */
async function lastWaiverEvent(src: Source, now: number): Promise<number | null> {
  let best: [number, number] | null = null;
  for (const ev of (await src.bootstrap()).events.data) {
    if (ev.finished || !ev.waivers_time) continue;
    const t = ts(ev.waivers_time);
    if (t <= now && (!best || t > best[1])) best = [ev.id, t];
  }
  return best && best[0];
}

export async function waiverResults(state: State, pl: Map<number, Player>, src: Source, now: number): Promise<Alert[]> {
  const rows: any[] = (await src.transactions()).transactions;
  const seen: number[] | undefined | null = state._tx;
  if (!seen) { // first run ever: remember history silently
    state._tx = rows.map((r) => r.id);
    return [];
  }
  const game = await src.draft("game");
  if (game.processing_status !== "n") return []; // still processing; wait so claims arrive as one batch
  const fresh = rows.filter((r) => !seen.includes(r.id));
  state._tx = [...seen, ...fresh.map((r) => r.id)];
  if (game.waivers_processed) {
    const ev = await lastWaiverEvent(src, now);
    const done: number[] = (state._wr ??= []);
    if (ev && !done.includes(ev)) done.push(ev);
  }
  const mine = fresh.filter((r) => r.kind === "w" && r.entry === MY_ENTRY_ID).sort((a, b) => (a.index || 0) - (b.index || 0));
  if (!mine.length) return [];
  const names = new Map<number, string>((await src.league()).league_entries.filter((e: any) => e.entry_id)
    .map((e: any) => [e.entry_id, `${e.entry_name} (${e.player_first_name})`]));
  const nm = (pid: number) => pl.get(pid)?.name ?? `#${pid}`;
  const lines = mine.map((r) => {
    if (r.result === "a") return `✅ Got ${nm(r.element_in)} (dropped ${nm(r.element_out)})`;
    const winner = rows.find((x) => x.element_in === r.element_in && x.result === "a" && x.kind === "w");
    const why = r.result === "di"
      ? (winner ? `taken by ${names.get(winner.entry) ?? "someone"}` : "player taken")
      : `${nm(r.element_out)} was already used in an earlier claim`;
    return `❌ Lost ${nm(r.element_in)}: ${why}`;
  });
  const won = mine.filter((r) => r.result === "a").length;
  return [[`📋 Waivers done: ${won}/${mine.length} claims won`, lines.join("\n")]];
}

export async function lineupCheck(state: State, pl: Map<number, Player>, src: Source, now: number): Promise<Alert[]> {
  const sent: number[] = (state._lc ??= []);
  for (const ev of (await src.bootstrap()).events.data) {
    if (ev.finished) continue;
    const left = ts(ev.deadline_time) - now;
    if (left <= 0) continue; // passed, but the gameweek isn't marked finished yet: look at the next one
    if (left > LINEUP_CHECK_LEAD || sent.includes(ev.id)) return [];
    sent.push(ev.id);
    const flags = await injuryFlags(src, pl, ev.id);
    const mins = Math.round(left / 60);
    if (flags.length) return [[`📋 Lineup check: ${flags.length} issue(s), deadline in ${mins} min`, flags.join("\n")]];
    return [[`✅ Lineup check: no injury flags or blank games, deadline in ${mins} min`, "Your whole squad is available. Just set your XI."]];
  }
  return [];
}

/** When anything next needs to happen: every minute inside a live window, otherwise the next scheduled moment. */
export async function nextWake(gw: number, state: State, src: Source, now: number): Promise<{ at: number; why: string }> {
  const events: [number, string][] = [];
  let poll: [number, string] | null = null;
  let lastEnd = 0;
  for (const f of await src.fixtures()) {
    if (!f.kickoff_time) continue;
    const ko = ts(f.kickoff_time), start = ko - KICKOFF_LEAD - 60, end = ko + LIVE_AFTER;
    if (f.event === gw) lastEnd = Math.max(lastEnd, end);
    if (f.finished) continue;
    if (start <= now && now <= end) poll = [LIVE_INTERVAL, "match in progress"];
    else if (start > now) events.push([start, "next kickoff alert"]);
  }
  if (!poll && lastEnd && lastEnd <= now && now < lastEnd + SETTLE_MAX && !(`_final${gw}` in state)) poll = [SETTLE_POLL, "waiting for full-time result"];
  for (const ev of (await src.bootstrap()).events.data) {
    if (ev.finished) continue;
    for (const [key, leads] of [["waivers_time", [6 * 3600]], ["deadline_time", [3 * 3600, LINEUP_CHECK_LEAD]]] as [string, number[]][]) {
      if (!ev[key]) continue;
      for (const lead of leads) {
        if (ts(ev[key]) - lead > now) events.push([ts(ev[key]) - lead, `GW${ev.id} ${key.split("_")[0]} reminder`]);
      }
    }
    if (ev.waivers_time) {
      const w = ts(ev.waivers_time);
      if (!(state._wr ?? []).includes(ev.id)) {
        if (w + WAIVER_POLL > now) events.push([w + WAIVER_POLL, `GW${ev.id} waiver results`]);
        else if (now <= w + WAIVER_MAX && !poll) poll = [WAIVER_POLL, "waiting for waivers to process"];
      }
    }
  }
  if (poll) return { at: now + poll[0], why: poll[1] };
  events.push([now + IDLE_RECHECK, "news check"]);
  events.sort((a, b) => a[0] - b[0]);
  return { at: events[0][0], why: events[0][1] };
}

export function newGwState(gw: number, old: State): State {
  return { _gw: gw, _rem: old._rem ?? [], _tx: old._tx ?? null, _lc: old._lc ?? [], _wr: old._wr ?? [], _news: old._news ?? {}, outbox: old.outbox ?? [] };
}

/** One full check. Returns the new state and the alerts to send. Throws if the FPL API fails (state is then untouched). */
export async function runOnce(previous: State, now: number, fetcher: Fetcher) {
  const src = source(fetcher);
  const gw: number = (await src.bootstrap()).events.current;
  let state: State = structuredClone(previous);
  if (state._gw !== gw) state = newGwState(gw, state);
  const pl = await players(src);
  const alerts = [
    ...await reminders(state, pl, src, now),
    ...await kickoffs(state, pl, src, now),
    ...await benched(gw, state, pl, src),
    ...await waiverResults(state, pl, src, now),
    ...await lineupCheck(state, pl, src, now),
    ...await check(gw, state, pl, src),
  ];
  const next = await nextWake(gw, state, src, now);
  state._next = next.at;
  return { state, alerts, gw, next };
}

export const internals = { source, players };
