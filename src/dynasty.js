// Dynasty and keeper leagues: roster value with draft picks, aging players, and trades that fit where a team stands.
// Values are FantasyCalc's (crowd-sourced, unofficial). How players hold up with age is measured (tools/agetest.mjs).
import { teamTable, activePool, rosterLimit, lineupFor } from './analysis.js';
import { r1 } from './scoring.js';

// [oldest age, % of a starter's season points he scores the next season, % two seasons later, cases].
// Starters of 2012-2025, ages on January 1 after the season; players out of the league count as 0.
// `node tools/agetest.mjs 2012 2025`. The oldest TE and QB bands rest on few players.
export const AGE_CURVE = {
  QB: [[35, 87, 74, 294], [99, 72, 57, 41]],
  RB: [[24, 89, 72, 207], [26, 76, 60, 144], [27, 75, 53, 57], [99, 61, 39, 112]],
  WR: [[24, 89, 85, 258], [26, 87, 73, 187], [29, 79, 61, 199], [99, 66, 42, 127]],
  TE: [[24, 83, 85, 70], [27, 83, 68, 116], [31, 77, 61, 101], [99, 64, 45, 45]],
};
/** Stage of a career: 'aging' (last band), 'soon' (one birthday from it), 'young' (24 or less, not QB) or 'prime'. */
export function ageBand(pos, age) {
  const c = AGE_CURVE[pos];
  if (!c || age == null) return null;
  const row = c.find(b => age <= b[0]), lastPrime = c[c.length - 2][0];
  return { stage: age > lastPrime ? 'aging' : age === lastPrime ? 'soon' : pos !== 'QB' && age <= 24 ? 'young' : 'prime', next: row[1], two: row[2], from: lastPrime + 1 };
}

const ROUND = ['1st', '2nd', '3rd', '4th', '5th', '6th', '7th'];
const MIN_VALUE = 800;            // below this a player is roster filler, not a trade piece
const EVEN = 8, PREMIUM = [4, 20]; // % value gap that still counts as even; what two-for-one offers should add (judgements)

/**
 * Every future pick and who owns it, valued by FantasyCalc. Next draft's picks count as early, middle or late by the
 * original team's place in the standings (an estimate: playoff results and league rules decide the real order).
 */
export function draftPicks(ctx) {
  const values = ctx.marketValues || {}, L = ctx.league, started = !['pre_draft', 'drafting'].includes(L.status);
  const seasons = [...new Set(Object.keys(values).map(k => k.match(/^FP_(\d{4})_\d+$/)?.[1]).filter(Boolean))].sort().filter(y => (started ? +y > +L.season : +y >= +L.season));
  const rounds = Math.min(7, +ctx.settingsL.draft_rounds || 4), table = teamTable(ctx), n = table.length;
  const known = table.some(t => t.wins + t.losses + t.ties >= 4), rank = Object.fromEntries(table.map(t => [t.roster_id, t.rank]));
  const traded = {};
  for (const p of ctx.snaps.picks?.data || []) traded[`${p.season}:${p.round}:${p.roster_id}`] = p.owner_id;
  const out = [];
  for (const [i, season] of seasons.entries()) for (let round = 1; round <= rounds; round++) for (const r of ctx.rosters) {
    const id = `${season}:${round}:${r.roster_id}`, q = i === 0 && known ? rank[r.roster_id] / n : null;
    const tier = q == null ? null : q > 2 / 3 ? 'early' : q > 1 / 3 ? 'mid' : 'late';
    const v = (tier && values[`FP_${season}_${tier}_${round - 1}`]) || values[`FP_${season}_${round}`];
    const owner = traded[id] ?? r.roster_id;
    out.push({ id, season, round, tier, owner, from: r.roster_id, value: v?.v ?? null,
      label: `${season} ${ROUND[round - 1]}${tier ? ` (${tier === 'mid' ? 'middle' : tier})` : ''}${owner !== r.roster_id ? ` from ${ctx.teamName(r)}` : ''}` });
  }
  return out;
}

/** Where a team stands, by points scored: a rule of thumb, not a prediction. */
const lane = (place, n) => (place <= Math.ceil(n / 3) ? 'Contend' : place > Math.floor(n / 2) ? 'Rebuild' : 'Retool');

function assets(ctx, roster, picks) {
  const out = [];
  for (const pid of new Set([...(roster.players || []), ...(roster.reserve || []), ...(roster.taxi || [])])) {
    const p = ctx.pinfo(pid);
    if (!p?.market?.value) continue;
    out.push({ id: pid, name: p.name, pos: p.primary, team: p.team, age: p.age, inj: p.inj, value: p.market.value, trend: p.market.trend ?? null, avg: p.avg, band: ageBand(p.primary, p.age) });
  }
  for (const k of picks) if (k.owner === roster.roster_id && k.value) out.push({ id: k.id, name: k.label, pos: 'PICK', pick: true, value: k.value, round: k.round });
  return out.sort((a, b) => b.value - a.value);
}
const total = l => l.reduce((t, x) => t + x.value, 0);
const listText = l => l.map(x => x.name).join(' + ');

/** Trades close to even in value that move both teams the way they are heading. */
function ideas(ctx, me, teams) {
  const mine = me.assets.filter(a => a.value >= MIN_VALUE && !['K', 'DEF'].includes(a.pos)).slice(0, 14), out = [];
  const old = a => a.band?.stage === 'aging' || a.band?.stage === 'soon', young = a => a.pick || a.band?.stage === 'young';
  const add = (them, give, get, kind, why, why_they_might, lo, hi) => {
    const g = total(give), t = total(get), pct = 100 * (g - t) / t; // how much more I give than I get
    if (pct < lo || pct > hi) return;
    out.push({ kind, partner: { roster_id: them.roster_id, team: them.team, lane: them.lane }, give, get, give_value: g, get_value: t, premium_pct: Math.round(pct), why, why_they_might, fit: Math.min(g, t) * (1 - Math.abs(pct - (lo + hi) / 2) / 100) });
  };
  for (const them of teams) {
    if (them === me) continue;
    const theirs = them.assets.filter(a => a.value >= MIN_VALUE && !['K', 'DEF'].includes(a.pos)).slice(0, 14);
    // Two for one: the best player in the deal is worth more than the sum says, so the side giving two adds a little.
    if (them.lane !== 'Contend' || me.lane !== 'Rebuild') for (const c of theirs) {
      if (c.pick || c.band?.stage === 'aging' || (me.lane === 'Rebuild' && !young(c))) continue;
      for (let i = 0; i < mine.length; i++) for (let j = i + 1; j < mine.length; j++) {
        const a = mine[i], b = mine[j];
        if (a.value >= c.value * 0.92 || (a.pick && b.pick) || b.value < c.value * 0.2) continue;
        if (me.lane === 'Rebuild' && (a.pick || b.pick || young(a) && young(b))) continue; // do not spend the future
        add(them, [a, b], [c], '2-for-1', `Turns two pieces into the best player in the deal${old(a) || old(b) ? ' and moves on from a player near his decline' : ''}. It also frees a roster spot.`,
          `They get two useful pieces and ${them.lane === 'Rebuild' ? 'more to build on' : 'more depth'}, and a little more total value.`, ...PREMIUM);
      }
    }
    if (me.lane === 'Rebuild' && them.lane !== 'Rebuild') for (const a of mine.filter(x => !x.pick && old(x))) {
      const targets = theirs.filter(young);
      for (let i = 0; i < targets.length; i++) {
        const why = `Sells a ${a.age}-year-old ${a.pos}: starters aged ${a.band.stage === 'aging' ? `${a.band.from} or more` : `${a.band.from - 1}`} kept about ${a.band.two}% of their points two seasons later.`;
        const they = `They are ${them.lane === 'Contend' ? 'among the top scorers' : 'in the middle'} and get points now.`;
        add(them, [a], [targets[i]], '1-for-1', why, they, -EVEN, EVEN);
        for (let j = i + 1; j < targets.length; j++) add(them, [a], [targets[i], targets[j]], '1-for-2', why, they, -PREMIUM[1], -PREMIUM[0] + EVEN);
      }
    }
    if (me.lane === 'Contend' && them.lane === 'Rebuild') for (const c of theirs.filter(x => !x.pick && old(x) && (x.avg ?? 0) >= 10)) {
      const pay = mine.filter(young), why = `Adds ${r1(c.avg)} points a game now. Expect a short window: starters like him kept about ${c.band.two}% of their points two seasons later.`, they = 'They are rebuilding and get younger pieces or picks for a player who will not be part of it.';
      for (let i = 0; i < pay.length; i++) { add(them, [pay[i]], [c], '1-for-1', why, they, -EVEN, EVEN); for (let j = i + 1; j < pay.length; j++) add(them, [pay[i], pay[j]], [c], '2-for-1', why, they, ...PREMIUM); }
    }
  }
  // The bigger and better balanced first; keep variety across partners and players.
  out.sort((a, b) => b.fit - a.fit);
  const perTeam = {}, perAsset = {}, picked = [];
  for (const o of out) {
    const ids = [...o.give, ...o.get].map(x => x.id);
    if ((perTeam[o.partner.roster_id] || 0) >= 2 || ids.some(x => (perAsset[x] || 0) >= 2)) continue;
    perTeam[o.partner.roster_id] = (perTeam[o.partner.roster_id] || 0) + 1; ids.forEach(x => { perAsset[x] = (perAsset[x] || 0) + 1; });
    picked.push(o); if (picked.length === 8) break;
  }
  const limit = rosterLimit(ctx.league), size = activePool(ctx.myRoster).length;
  return picked.map(({ fit, ...o }) => {
    const players = { give: o.give.filter(x => !x.pick).map(x => x.id), get: o.get.filter(x => !x.pick).map(x => x.id) };
    // Points a week for today's best lineup, only while there is form to judge by.
    const pool = activePool(ctx.myRoster).filter(p => !players.give.includes(p)).concat(players.get);
    const before = lineupFor(ctx, ctx.myRoster, 'ros').optimal_total, after = lineupFor(ctx, ctx.myRoster, 'ros', pool).optimal_total;
    return { ...o, lineup_change: before > 0 ? r1(after - before) : null, needs_drop: Math.max(0, size - players.give.length + players.get.length - limit) };
  });
}

export function dynastyView(ctx) {
  if (ctx.leagueType === 'Redraft') return { available: false, reason: 'This is a redraft league: rosters start over every year, so long-term value does not matter here.' };
  if (!ctx.myRoster) return { available: false, reason: 'Your team was not found in this league.' };
  if (!Object.keys(ctx.marketValues || {}).length) return { available: false, reason: 'Trade values have not loaded yet. Refresh and try again.' };
  const picks = draftPicks(ctx), table = teamTable(ctx), byPf = [...table].sort((a, b) => b.pf - a.pf).map(t => t.roster_id), scored = table.some(t => t.pf > 0);
  const teams = ctx.rosters.map(r => {
    const list = assets(ctx, r, picks), players = list.filter(a => !a.pick), v = total(players), w = players.filter(a => a.age != null);
    return { roster_id: r.roster_id, team: ctx.teamName(r), is_me: r === ctx.myRoster, assets: list, players_value: v, picks_value: total(list.filter(a => a.pick)), total: total(list),
      age: w.length ? r1(w.reduce((t, a) => t + a.age * a.value, 0) / total(w)) : null, lane: scored ? lane(byPf.indexOf(r.roster_id) + 1, table.length) : 'Retool', points_rank: scored ? byPf.indexOf(r.roster_id) + 1 : null };
  }).sort((a, b) => b.total - a.total).map((t, i) => ({ ...t, rank: i + 1 }));
  const me = teams.find(t => t.is_me), mine = me.assets.filter(a => !a.pick);
  return {
    available: true, league_id: ctx.leagueId, league: ctx.league.name, trading: ctx.trading, scored,
    me: { rank: me.rank, lane: me.lane, points_rank: me.points_rank, total: me.total, players_value: me.players_value, picks_value: me.picks_value, age: me.age },
    advice: { Contend: 'You score with the best teams: spend picks and prospects on points now, but not for players about to decline unless this is the year.', Retool: 'You are in the middle: trade depth for one better player, and do not pay up for aging ones.',
      Rebuild: 'You are in the lower half for points: sell players near their decline while they still have value, and collect picks and players of 24 or less.' }[me.lane],
    teams: teams.map(({ assets: _, ...t }) => t),
    players: mine, aging: mine.filter(a => a.value >= MIN_VALUE && ['aging', 'soon'].includes(a.band?.stage)),
    picks: picks.filter(p => p.owner === me.roster_id).map(({ id, season, round, label, value }) => ({ id, season, round, label, value })),
    traded_away: picks.filter(p => p.from === me.roster_id && p.owner !== me.roster_id).map(p => ({ season: p.season, round: p.round, to: teams.find(t => t.roster_id === p.owner)?.team || null })),
    ideas: ideas(ctx, me, teams), curve: AGE_CURVE, market: { format: ctx.market, at: ctx.marketAt },
    note: 'Values are FantasyCalc\'s crowd-sourced trade values: opinions about price, not predictions. Trade ideas are close to even by those values and fit both teams\' direction, which is a rule of thumb from points scored; whether the other manager agrees is unknown. Two-for-one offers give 4 to 20% more in total, because the best player in a deal is hard to replace. That range is a judgement, not a tested number.',
  };
}
