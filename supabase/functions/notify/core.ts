// Alert logic for the FPL Draft notifier: a port of notify.py. No Deno or Supabase code here, so it runs under Node for tests.
// All times are Unix seconds. State is a plain JSON object that the caller persists between runs.

export const LEAGUE_ID = 49974;
export const MY_ENTRY_ID = 278651; // entry id: picks, ownership, transactions
export const MY_LEAGUE_ENTRY = 281264; // league-entry id: head-to-head matches
const TZ = "America/Los_Angeles";

const DRAFT = "https://draft.premierleague.com/api/";
const FIXTURES = "https://fantasy.premierleague.com/api/fixtures/"; // full season; same team ids

const ESPN = "https://site.api.espn.com/apis/site/v2/sports/soccer/eng.1/"; // public, no key: XIs appear about an hour before kickoff

const KICKOFF_LEAD = 5 * 60;
const LINEUP_LEAD = 75 * 60; // start looking for the official team sheets this long before kickoff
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
    mainBootstrap: () => get("https://fantasy.premierleague.com/api/bootstrap-static/"),
    espn: (path: string) => get(ESPN + path),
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

const pick = (l: string[]) => l[Math.floor(Math.random() * l.length)];

/** Something to say about our own player's points, picked at random so it isn't the same every time. */
const MINE: Record<string, string[]> = {
  goals_scored: [
    "LET'S FUCKING GOOOOO ⚽🔥", "GET IN THERE YOU BEAUTY 😤", "SIUUUUU 🙌", "HE'S DONE IT AGAIN 🐐", "Absolute fucking cinema 🎬",
    "WHAT A STRIKE, NET'S STILL SHAKING 💥", "Cold. Ice in the veins 🥶", "BALL DON'T LIE 🎯", "Scenes. Absolute scenes 🍾",
    "OH MY FUCKING DAYS 😱", "Put that shit on a t-shirt 👕", "The keeper's still looking for it 👀", "Frame it. Hang it in the Louvre 🖼️",
    "HE'S HIM. HE'S FUCKING HIM 🫵", "Somebody check on the goalkeeper's family 🚑", "Ripped the net off the fucking hinges 🥅💥",
    "That's going straight in my highlight reel 📼", "Ballon d'Or campaign starts NOW 🏆", "Finished like it owed him money 💰",
    "Get the fuck in, son 🗣️", "We're printing points baby 🖨️", "He doesn't miss. He literally doesn't miss 🎯",
    "Run it to the corner, kiss the badge, do the lot 😘", "Draft pick of the century right there 💎", "COOKED THE KEEPER, SERVED HIM ON A PLATE 🍳",
  ],
  assists: [
    "Bro's cooking 🧑‍🍳", "Served it on a silver platter 🍽️", "Playmaker shit 🪄", "Assist merchant strikes again 🅰️", "Vision of a fucking hawk 🦅",
    "Pass so good it should be illegal 🚨", "He saw that before the striker did 🔭", "Gift-wrapped. Bow on top. Merry fucking Christmas 🎁",
    "Threaded the needle through a fucking keyhole 🪡", "Tap-in delivered by Amazon Prime 📦", "Pure filth from the creator 😮‍💨",
    "Laser-guided. NASA wants his number 🛰️", "That ball had GPS on it 📍", "Absolute sauce on that delivery 🥫",
    "He's not a footballer, he's a fucking architect 📐", "Put it on a plate and cut it into small pieces for him 🍴",
    "Xavi and Iniesta are taking notes 📝", "Unselfish king, we eat 👑", "The pass was harder than the finish, let's be honest 💅",
    "Assist so clean you could eat off it ✨",
  ],
  clean_sheets: [
    "🧱 Brick wall", "Nothing getting past this lot 🚫", "Shutout, lock it in 🔒", "Defence built like a fortress 🏰", "Clean as fuck 🧼",
    "Their strikers went home with fuck all 🫥", "Absolute iron curtain 🛡️", "Not a single fucking chance 🙅", "Bus parked, handbrake on, keys thrown away 🚌",
    "Zero. Nil. Nada. Fuck all 0️⃣", "Defending like their lives depended on it ⚔️", "Locked tighter than Fort Knox 🏦",
  ],
  defensive_contribution: [
    "🦾 Doing the dirty work", "Tackles, blocks, the lot. Grafter 💪", "Unsung hero shit 🫡", "Bro's a fucking vacuum cleaner 🧹",
    "Running through brick walls for us 🧱", "Every ball's his ball 😤", "Destroyer mode activated 🤖", "Tackle, block, clear, repeat. Machine 🔁",
    "Kicking every attacker into next week 🦵", "Blue-collar points, we love to see it 👷",
  ],
  bonus: [
    "💰 Free money", "Bonus bag secured 💸", "Ref's favourite today 🤑", "BPS king 👑", "Cherry on top 🍒", "Extra points, extra smug 😏",
    "The algorithm fucking loves him 🤖", "Tip for the waiter 💵", "Bonus points straight into the bank 🏦",
  ],
  saves: ["Hands like glue 🧤", "Wall in goal 🧱", "Saving our asses 🙏", "Octopus arms 🐙", "Fingertips of a god ✋", "Bro's a fucking spider 🕷️", "Shot-stopping masterclass 🧤🔥"],
  penalties_saved: ["PEN SAVED, ABSOLUTE HERO 🦸", "Guessed right, fucking legend 🧤🔥", "READ HIM LIKE A FUCKING BOOK 📖", "NOT TODAY MOTHERFUCKER 🚫", "Penalty? More like PENALTY DENIED 🙅‍♂️"],
  yellow_cards: ["Calm down mate 🟨", "Booked, chill bro 😬", "Don't get sent off now 🙃", "Tone it down, psycho 🫠", "One more and you're fucking walking 🚶", "Worth it? Probably not 🤷"],
  red_cards: ["🟥 Absolute clown", "Sent off?? Bro what 🤡", "Early shower, you muppet 🚿", "What the fuck was that 😭", "Fined a week's wages and benched by me 🪑", "Selfish prick, we needed you 😤"],
  own_goals: ["🤡 Bro shot himself", "Wrong fucking goal mate 🥅", "Scoring for the other team now?? 💀", "Who's paying you?? 🕵️", "GPS broken, wrong net 🧭", "Absolute sabotage 🧨"],
  penalties_missed: ["💀 Missed a pen", "Skied it into orbit 🚀", "Pen missed, unforgivable 😭", "Twelve fucking yards. TWELVE 📏", "Row Z says thanks for the souvenir 🎟️", "Never taking a pen again, I'm calling it 🚫"],
  goals_conceded: ["Leaky as fuck 🚰", "Tighten up at the back 😤", "Defence on holiday 🏖️", "Sieve. Fucking sieve 🕳️", "Wake the fuck up back there ⏰", "Marking? Never heard of her 🤷"],
};
/** For the opponent: grumbling when they gain, gloating when they lose points. */
const THEIRS_UP: Record<string, string[]> = {
  goals_scored: ["Fuck. 😒", "Ugh, who asked 🙄", "Lucky bastard 😤", "Of course he did 😑", "Shut up 🙄", "Deflection, doesn't count in my heart 💔",
    "Flukiest shit I've ever seen 🍀", "Enjoy it while it lasts 😒", "Nobody cares 🥱", "VAR check that shit please 📺"],
  assists: ["Ugh, an assist. Lame 🥱", "Lucky pass 🙄", "He didn't even mean that 😑", "Whatever, it was a shit pass 🙄"],
  _: ["Annoying 🙄", "Not ideal 😬", "Ugh 😒", "Whatever 😑", "Pfft 💨", "Doesn't matter, we're still cooking 🧑‍🍳"],
};
const THEIRS_DOWN = ["HAHAHA 😂", "Karma 😌", "Get fucked 🤣", "We take those 😂", "Love to see it 😌", "Couldn't happen to a nicer guy 🥰",
  "Cry about it 😭", "Delicious 😋", "That's what you get 😈", "Absolute bottlejob 🍾"];

/** Standard normal CDF (Abramowitz-Stegun). */
function phi(x: number): number {
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x / 2);
  return x >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}

/**
 * Expected points still to come, and their variance, for one side. Per-player projections come from state._preds
 * (uploaded each gameweek from the prediction model); otherwise the mean of FPL form and points per game.
 * A starter who can't play (0% chance, or 0 minutes in a finished match) is replaced by the bench player an auto-sub would bring on.
 */
async function remaining(gwPicks: any[], gw: number, live: any, conf: (i: number) => number, pl: Map<number, Player>, src: Source, state: State): Promise<[number, number]> {
  const codes = new Map<number, number>((await src.bootstrap()).elements.map((e: any) => [e.id, e.code]));
  const main = new Map<number, any>((await src.mainBootstrap()).elements.map((e: any) => [e.code, e]));
  const fxs = (await src.fixtures()).filter((f: any) => f.event === gw);
  const preds: Record<string, number> | undefined = state._preds?.gw === gw ? state._preds.p : undefined;
  const proj = (i: number) => {
    if (preds && String(i) in preds) return preds[String(i)];
    const m = main.get(codes.get(i) ?? -1);
    return m ? (Number(m.form ?? 0) + Number(m.points_per_game ?? 0)) / 2 : 0;
  };
  const myFx = (i: number) => fxs.filter((f: any) => [f.team_h, f.team_a].includes(pl.get(i)?.teamId));
  const mins = (i: number) => live[String(i)]?.stats.minutes ?? 0;
  const out = (i: number) => {
    const fx = myFx(i);
    if (!fx.length) return true; // blank gameweek
    if (mins(i) > 0) return false;
    if (fx.every((f: any) => f.finished || f.finished_provisional)) return true;
    return main.get(codes.get(i) ?? -1)?.chance_of_playing_this_round === 0;
  };
  const sorted = [...gwPicks].sort((a, b) => a.position - b.position);
  const xi = new Set<number>(sorted.filter((p) => p.position <= 11).map((p) => p.element));
  const bench = sorted.filter((p) => p.position > 11).map((p) => p.element);
  const used = new Set<number>(bench.filter(out));
  const side = new Set<number>(xi);
  for (const i of [...xi]) {
    if (!out(i)) continue;
    const sub = autoSub(i, side, bench, used, pl);
    if (sub === null) continue;
    used.add(sub);
    side.delete(i);
    side.add(sub);
  }
  let mean = 0, varr = 0;
  for (const i of side) {
    const st = live[String(i)]?.stats ?? {};
    if (!xi.has(i)) mean += st.total_points ?? 0; // an auto-sub's points so far are not in the announced score
    else mean += (st.total_points ?? 0) - conf(i); // provisional clean sheet / bonus not yet announced
    const e = proj(i);
    for (const f of myFx(i)) {
      if (f.finished || f.finished_provisional) continue;
      let frac = f.started ? Math.max(0, 90 - (f.minutes ?? 0)) / 90 : 1;
      if (f.started && (f.minutes ?? 0) >= 5 && !(st.minutes > 0)) frac *= 0.15; // not on the pitch: only a sub appearance left
      mean += e * frac;
      varr += 3 * e * frac;
    }
  }
  return [mean, varr];
}

export async function check(gw: number, state: State, pl: Map<number, Player>, src: Source): Promise<Alert[]> {
  const feed = await src.draft(`event/${gw}/live`);
  const live = feed.elements;
  const over = new Set<number>((feed.fixtures ?? []).filter((f: any) => f.finished || f.finished_provisional).map((f: any) => f.id));
  const catchUp: string[] = [];
  const gwPicks = await picks(src, MY_ENTRY_ID, gw);
  const squad = gwPicks && new Set<number>(gwPicks.map((p) => p.element));
  const myXi = new Set<number>((gwPicks ?? []).filter((p) => p.position <= 11).map((p) => p.element));
  const mm = await myMatch(src, gw);
  const oppPicks = mm ? (await picks(src, mm.entry, gw)) ?? [] : [];
  const oppXi = oppPicks.filter((p) => p.position <= 11).map((p) => p.element);
  const conf = (i: number) => Object.values(ptsByStat(live[String(i)] ?? {}, over)).reduce((s, [pt]) => s + pt, 0);
  type Ev = { mine: boolean; pid: number; k: string; d: number; val: number; lost?: boolean };
  const evs: Ev[] = [];
  const watchMine = await mySquad(src);
  const watch: [number, boolean][] = [...watchMine.map((i): [number, boolean] => [i, true]), ...oppXi.map((i): [number, boolean] => [i, false])];
  for (const [pid, mine] of watch) {
    const e = live[String(pid)], p = pl.get(pid);
    if (!e || !p) continue;
    const cur = ptsByStat(e, over);
    if (mine && squad && !squad.has(pid)) continue; // signed after this gameweek's deadline: not part of it
    const key = mine ? String(pid) : `o${pid}`;
    if (!(key in state)) { // first time we see this player this gameweek
      if (mine && !squad) continue; // can't tell yet whether they were in this gameweek's squad: try again next time
      state[key] = cur;
      if (mine && squad!.has(pid)) { // these points were never reported: summarise once
        const scored = Object.entries(cur).filter(([, [pt]]) => pt).map(([k, [pt]]) => `${LABEL[k] ?? k} ${signed(pt)}`);
        if (scored.length) catchUp.push(`${p.name}${myXi.has(pid) ? "" : " (bench)"} ${conf(pid)} pts (${scored.join(", ")})`);
      }
      continue;
    }
    const old = state[key];
    for (const [k, [pt, val]] of Object.entries(cur)) {
      const d = pt - (old[k]?.[0] ?? 0);
      if (d === 0) continue;
      if (!mine && k === "minutes") continue; // their appearances are noise
      // the lineup alert already said who starts: skip a starter's +1 appearance point, keep 60+ minutes and sub appearances
      if (k === "minutes" && d > 0 && pt < 2 && (e.stats?.starts ?? 0) > 0) continue;
      evs.push({ mine, pid, k, d, val });
    }
    // points that vanished entirely (e.g. clean sheet lost): stat present before, gone now
    for (const [k, [opt]] of Object.entries(old) as [string, [number, number]][]) {
      if (!(k in cur) && opt) evs.push({ mine, pid, k, d: -opt, val: 0, lost: true });
    }
    state[key] = cur;
  }
  const alerts: Alert[] = [];
  if (catchUp.length) alerts.push(["⏪ Catch-up: points since the last check", catchUp.join("\n")]);
  // Scores count announced points only, and build up alert by alert from where they stood before this batch.
  const counts = (ev: Ev) => (ev.mine ? myXi.has(ev.pid) : true);
  let me = [...myXi].reduce((s, i) => s + conf(i), 0), opp = oppXi.reduce((s, i) => s + conf(i), 0);
  const playerRun = new Map<number, number>();
  for (const ev of evs) {
    if (counts(ev)) ev.mine ? (me -= ev.d) : (opp -= ev.d);
    playerRun.set(ev.pid, (playerRun.get(ev.pid) ?? conf(ev.pid)) - ev.d);
  }
  let rem: [number, number, number, number] | null = null;
  if (mm) {
    const [m1, v1] = await remaining(gwPicks ?? [], gw, live, conf, pl, src, state);
    const [m2, v2] = await remaining(oppPicks, gw, live, conf, pl, src, state);
    rem = [m1, v1, m2, v2];
  }
  const scoreLine = () => {
    if (!mm || !rem) return "";
    const mean = me - opp + rem[0] - rem[2], sd = Math.sqrt(rem[1] + rem[3]);
    const win = sd < 1e-6 ? (mean > 0 ? 100 : 0) : Math.round(100 * (1 - phi((0.5 - mean) / sd)));
    const prev: number | undefined = state._wp;
    state._wp = win;
    const arrow = prev === undefined || prev === win ? "" : ` (${win > prev ? "↑" : "↓"}${Math.abs(win - prev)})`;
    const lead = me > opp ? `Winning ${me}-${opp}` : me < opp ? `Losing ${me}-${opp}` : `Tied ${me}-${opp}`;
    return `\n🆚 ${lead} vs ${mm.name} · Win ${win}%${arrow}`;
  };
  for (const ev of evs) {
    const p = pl.get(ev.pid)!, e = live[String(ev.pid)];
    if (counts(ev)) ev.mine ? (me += ev.d) : (opp += ev.d);
    const now = (playerRun.get(ev.pid) ?? 0) + ev.d;
    playerRun.set(ev.pid, now);
    let what = LABEL[ev.k] ?? ev.k;
    if (ev.lost) what = `${what} lost`;
    else if (ev.k === "minutes") {
      what = ev.val >= 60 ? "60+ minutes" : "playing";
      if (ev.d > 0 && (e?.stats.starts ?? 0) === 0 && ev.val < 60) what = "came off the bench";
    } else if (ev.k === "defensive_contribution") what = `defensive contribution reached (${ev.val})`;
    else if (ev.k === "goals_conceded") what = `conceded (${ev.val} so far)`;
    else if (ev.k === "bonus") what = `bonus (${ev.val})`;
    else if (ev.k === "saves") what = `saves (${ev.val})`;
    let title: string, say = "";
    if (ev.mine && myXi.has(ev.pid)) {
      title = `${ev.d > 0 ? "🟢" : "🔴"} ${signed(ev.d)}  ${p.name}`;
      if (!ev.lost && MINE[ev.k]) say = pick(MINE[ev.k]);
    } else if (ev.mine) {
      title = `⚪ ${signed(ev.d)}  ${p.name} (bench)`;
      what += ", not counting";
    } else {
      title = `${ev.d > 0 ? "👿" : "😂"} ${signed(ev.d)}  ${p.name} (${mm?.name ?? "them"})`;
      say = ev.d > 0 ? pick(THEIRS_UP[ev.k] ?? THEIRS_UP._) : pick(THEIRS_DOWN);
    }
    alerts.push([title, `${what}. ${p.team} ${p.pos}, now ${now} pts${say ? "\n" + say : ""}${scoreLine()}`]);
  }
  const STATUS: Record<string, string> = { a: "available", d: "doubtful", i: "injured", s: "suspended", u: "unavailable", n: "not in squad" };
  const seenNews = (state._news ??= {});
  for (const pid of watchMine) {
    const p = pl.get(pid);
    if (!p) continue;
    const before = seenNews[String(pid)];
    if (before && (before[0] !== p.status || before[1] !== p.news)) {
      if (p.status === "a" && !p.news) alerts.push([`✅ CLEARED: ${p.name}`, `Injury/doubt flag removed, fully available again (was ${STATUS[before[0]] ?? before[0]}${before[1] ? `: ${before[1]}` : ""})`]);
      else alerts.push([`🏥 NEWS: ${p.name}`, `${STATUS[p.status] ?? p.status}${p.news ? ` · ${p.news}` : ""}`]);
    }
    seenNews[String(pid)] = [p.status, p.news];
  }
  if (mm) {
    const fkey = `_final${gw}`;
    if (mm.match.finished && !(fkey in state)) {
      const total = (ids: number[]) => ids.reduce((s, i) => s + (live[String(i)]?.stats.total_points ?? 0), 0);
      const a = total([...myXi]), b = total(oppXi);
      const res = a > b ? "WIN 🏆" : a < b ? "LOSS" : "DRAW";
      alerts.push([`🏁 Full time: ${res}`, `You ${a} - ${b} ${mm.name}`]);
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

/** Backup lineup alert, sent just after kickoff from the live feed, only for matches whose lineups() alert never went out (ESPN late or down). */
export async function kickoffs(gw: number, state: State, pl: Map<number, Player>, src: Source, now: number): Promise<Alert[]> {
  const gwPicks = await picks(src, MY_ENTRY_ID, gw);
  if (!gwPicks) return [];
  const feed = await src.draft(`event/${gw}/live`);
  const live = feed.elements;
  const done: number[] = (state._ko ??= []);
  const sorted = [...gwPicks].sort((a, b) => a.position - b.position);
  const xi = new Set<number>(sorted.filter((p) => p.position <= 11).map((p) => p.element));
  const bench = sorted.filter((p) => p.position > 11).map((p) => p.element);
  const skip = new Set<number>([...(state._subs ?? []), ...(state._nostart ?? [])]); // already promised, or didn't start themselves
  const cur = new Set<number>(state._xi ?? xi); // the XI after the auto-subs already promised
  const playedNow = (i: number) => (live[String(i)]?.stats.starts ?? 0) > 0 || (live[String(i)]?.stats.minutes ?? 0) > 0;
  const short = new Map<number, string>([...pl.values()].map((p) => [p.teamId, p.team]));
  const out: Alert[] = [];
  for (const fx of feed.fixtures ?? []) {
    if (!fx.started || done.includes(fx.id)) continue;
    if ((state._lusent ?? []).includes(fx.id)) { done.push(fx.id); continue; } // already told an hour before
    if (fx.kickoff_time && now - ts(fx.kickoff_time) > LIVE_AFTER) { done.push(fx.id); continue; } // long over: too late to be useful
    const teams = [fx.team_h, fx.team_a];
    const inFx = (i: number) => teams.includes(pl.get(i)?.teamId ?? -1);
    // wait until the feed has caught up: someone from each side is on the pitch
    const fresh = teams.every((t) => [...pl.values()].some((p) => p.teamId === t && playedNow(p.id)));
    if (!fresh && !(fx.finished || fx.finished_provisional)) continue;
    done.push(fx.id);
    const mine = sorted.map((p) => p.element).filter(inFx);
    if (!mine.length) continue;
    const nm = (i: number) => pl.get(i)?.name ?? `#${i}`;
    for (const b of bench.filter(inFx)) if (!playedNow(b)) { (state._nostart ??= []).push(b); skip.add(b); }
    const starting: string[] = [], notStarting: string[] = [];
    for (const pid of mine.filter((i) => xi.has(i))) {
      if (playedNow(pid)) { starting.push(nm(pid)); continue; }
      (state._nostart ??= []).push(pid);
      const sub = autoSub(pid, cur, bench, skip, pl);
      if (sub === null) { notStarting.push(`${nm(pid)} (no valid auto-sub)`); continue; }
      skip.add(sub);
      (state._subs ??= []).push(sub);
      cur.delete(pid);
      cur.add(sub);
      state._xi = [...cur];
      notStarting.push(`${nm(pid)} (${nm(sub)} comes in if he doesn't get on)`);
    }
    const benchHere = mine.filter((i) => !xi.has(i)).map((i) => nm(i) + (playedNow(i) ? " (starting)" : ""));
    const lines = [
      starting.length ? `Starting: ${starting.join(", ")}` : "",
      notStarting.length ? `Not starting: ${notStarting.join(", ")}` : "",
      benchHere.length ? `Bench: ${benchHere.join(", ")}` : "",
    ].filter(Boolean);
    const when = fx.kickoff_time ? ` (${clock(ts(fx.kickoff_time))})` : "";
    out.push([`⚽ ${short.get(fx.team_h) ?? "?"} v ${short.get(fx.team_a) ?? "?"} kicked off${when}`, lines.join("\n")]);
  }
  return out;
}

/** Lower-case ASCII words of a name, so "Kadıoğlu" and "Kadioglu" compare equal. */
const words = (s: string) =>
  s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/ı/g, "i").replace(/ø/g, "o").replace(/æ/g, "ae").replace(/ß/g, "ss").replace(/ł/g, "l").replace(/đ/g, "d")
    .split(/[^a-z]+/).filter(Boolean);

/** FPL team names that ESPN spells differently. Anything else is matched by its FPL name. */
const ESPN_TEAM: Record<string, string> = {
  MUN: "manchester united", MCI: "manchester city", TOT: "tottenham", NFO: "nottingham", WOL: "wolverhampton", WHU: "west ham",
};
const espnDate = (t: number) => new Date(t * 1000).toISOString().slice(0, 10).replace(/-/g, "");

/** Every word of ESPN's name is in the FPL full name (one-word names must equal the web name), or same surname and first initial. */
function strictMatch(e: any, r: any): boolean {
  const w = words(r.athlete?.displayName ?? "");
  if (!w.length) return false;
  const full = new Set(words(`${e.first_name} ${e.second_name}`));
  if (w.every((x) => full.has(x)) && (w.length > 1 || x1(w[0], e))) return true;
  return w.at(-1) === words(e.web_name.replace(/^.*\./, "")).at(-1) && w[0][0] === words(e.first_name)[0]?.[0];
}

/** ESPN's roster entry for an FPL player: every word of ESPN's name is in the FPL full name, or same surname and first initial. Only a single clear match counts. */
function findInRoster(e: any, roster: any[], teammates: any[] = []): any | undefined {
  const strict = (r: any) => strictMatch(e, r);
  const web = words(e.web_name.replace(/^.*\./, ""));
  // nicknames: FPL "Costinha" or "Fatawu" inside ESPN's name, as long as that entry isn't a teammate's (Jacob Murphy, Jordan Pickford)
  const loose = (r: any) => {
    const w = new Set(words(r.athlete?.displayName ?? ""));
    return web.length > 0 && web.every((x) => w.has(x)) && !teammates.some((t) => t.id !== e.id && strictMatch(t, r));
  };
  for (const test of [strict, loose]) {
    const hits = roster.filter(test);
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) return undefined;
  }
  return undefined;
}
const x1 = (w: string, e: any) => words(e.web_name.replace(/^.*\./, "")).join(" ") === w; // one-word names (e.g. "Rayan") must equal the FPL web name

/**
 * Lineup alert, sent as soon as ESPN shows both official XIs (about an hour before kickoff, after our deadline):
 * which of our players start, and who an auto-sub would bring on for those who don't.
 */
export async function lineups(gw: number, state: State, pl: Map<number, Player>, src: Source, now: number): Promise<Alert[]> {
  const gwPicks = await picks(src, MY_ENTRY_ID, gw);
  if (!gwPicks) return [];
  const done: number[] = (state._lu ??= []);
  const bs = await src.bootstrap();
  const el = new Map<number, any>(bs.elements.map((e: any) => [e.id, e]));
  const teams = new Map<number, any>(bs.teams.map((t: any) => [t.id, t]));
  const sorted = [...gwPicks].sort((a, b) => a.position - b.position);
  const xi = new Set<number>(sorted.filter((p) => p.position <= 11).map((p) => p.element));
  const bench = sorted.filter((p) => p.position > 11).map((p) => p.element);
  const skip = new Set<number>([...(state._subs ?? []), ...(state._nostart ?? [])]); // already promised, or not starting themselves
  const cur = new Set<number>(state._xi ?? xi); // the XI after the auto-subs already promised
  const nm = (i: number) => pl.get(i)?.name ?? `#${i}`;
  const out: Alert[] = [];
  for (const fx of await src.fixtures()) {
    if (fx.event !== gw || !fx.kickoff_time || done.includes(fx.id)) continue;
    const ko = ts(fx.kickoff_time);
    if (fx.started || now >= ko) { done.push(fx.id); continue; } // too late: the kickoff alert takes over
    if (now < ko - LINEUP_LEAD) continue;
    const inFx = (i: number) => [fx.team_h, fx.team_a].includes(pl.get(i)?.teamId ?? -1);
    const mine = sorted.map((p) => p.element).filter(inFx);
    if (!mine.length) { done.push(fx.id); continue; }

    let rosters: Record<number, any[]>;
    try {
      const board = await src.espn(`scoreboard?dates=${espnDate(ko)}`);
      const isTeam = (fplTeam: number, c: any) => {
        const t = teams.get(fplTeam);
        return words(c?.team?.displayName ?? "").join(" ").includes(ESPN_TEAM[t?.short_name] ?? words(t?.name ?? "?").join(" "));
      };
      const ev = (board.events ?? []).find((e: any) => {
        const cs = e.competitions?.[0]?.competitors ?? [];
        return Math.abs(ts(e.date) - ko) < 900 && isTeam(fx.team_h, cs.find((c: any) => c.homeAway === "home")) &&
          isTeam(fx.team_a, cs.find((c: any) => c.homeAway === "away"));
      });
      if (!ev) continue;
      const sum = await src.espn(`summary?event=${ev.id}`);
      const side = (h: string) => (sum.rosters ?? []).find((r: any) => r.homeAway === h)?.roster ?? [];
      rosters = { [fx.team_h]: side("home"), [fx.team_a]: side("away") };
    } catch (e) {
      console.error(`lineups: ${e}`);
      continue; // ESPN down: try again next minute
    }
    const starters = (t: number) => rosters[t].filter((r: any) => r.starter).length;
    if (starters(fx.team_h) < 11 || starters(fx.team_a) < 11) continue; // not announced yet
    done.push(fx.id);

    (state._lusent ??= []).push(fx.id);

    const status = (i: number): boolean => {
      const r = findInRoster(el.get(i), rosters[pl.get(i)!.teamId] ?? [], bs.elements.filter((x: any) => x.team === pl.get(i)!.teamId));
      return !!r?.starter; // not found (left out of the squad, or a name we can't match) counts as not starting
    };
    for (const b of bench.filter(inFx)) if (!status(b)) { (state._nostart ??= []).push(b); skip.add(b); }
    const starting: string[] = [], notStarting: string[] = [];
    for (const pid of mine.filter((i) => xi.has(i))) {
      if (status(pid)) { starting.push(nm(pid)); continue; }
      (state._nostart ??= []).push(pid);
      const sub = autoSub(pid, cur, bench, skip, pl);
      if (sub === null) { notStarting.push(`${nm(pid)} (no valid auto-sub)`); continue; }
      skip.add(sub);
      (state._subs ??= []).push(sub);
      cur.delete(pid);
      cur.add(sub);
      state._xi = [...cur];
      notStarting.push(`${nm(pid)} (${nm(sub)} comes in if he doesn't get on)`);
    }
    const benchHere = mine.filter((i) => !xi.has(i)).map((i) => nm(i) + (status(i) ? " (starting)" : ""));
    const lines = [
      starting.length ? `Starting: ${starting.join(", ")}` : "",
      notStarting.length ? `Not starting: ${notStarting.join(", ")}` : "",
      benchHere.length ? `Bench: ${benchHere.join(", ")}` : "",
    ].filter(Boolean);
    const h = teams.get(fx.team_h)?.short_name ?? "?", a = teams.get(fx.team_a)?.short_name ?? "?";
    out.push([`⚽ ${h} v ${a} lineups out (kickoff ${clock(ko)})`, lines.join("\n")]);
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
    // only this gameweek's claims: the player may have been claimed by someone else earlier in the season
    const winner = rows.find((x) => x.event === r.event && x.element_in === r.element_in && x.result === "a" && x.kind === "w");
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
    if (!(state._lu ?? []).includes(f.id) && !f.started) {
      if (ko - LINEUP_LEAD <= now && now < ko) poll ??= [LIVE_INTERVAL, "waiting for team sheets"];
      else if (ko - LINEUP_LEAD > now) events.push([ko - LINEUP_LEAD, "lineup alert"]);
    }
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
  return { _gw: gw, _rem: old._rem ?? [], _tx: old._tx ?? null, _lc: old._lc ?? [], _wr: old._wr ?? [], _news: old._news ?? {}, _preds: old._preds, outbox: old.outbox ?? [] };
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
    ...await lineups(gw, state, pl, src, now),
    ...await kickoffs(gw, state, pl, src, now),
    ...await waiverResults(state, pl, src, now),
    ...await lineupCheck(state, pl, src, now),
    ...await check(gw, state, pl, src),
  ];
  const next = await nextWake(gw, state, src, now);
  state._next = next.at;
  return { state, alerts, gw, next };
}

export const internals = { source, players, findInRoster };
