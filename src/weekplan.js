// Looking past this week (the next two weeks' published projections) and one combined plan:
// who to add, whom to drop for him, and the lineup to set afterwards.
import { optimizeLineup, slotLabel } from './scoring.js';
import { blendProjection } from './projections.js';
import { trackRecord } from './calibration.js';
import { gamePlan, planText } from './gameplan.js';
import { lineupFor, card, activePool, rosterLimit, lineupMoveText } from './analysis.js';

const r1 = x => Math.round(x * 10) / 10;
const sum = a => a.reduce((t, x) => t + x, 0);
const FUTURE_WEIGHT = 0.5;       // a point next week counts half: projections move, and rosters change
// Smallest gain this week that is worth a roster move. Backtested on both leagues, 2023-2026 (tools/pickuptest.mjs): RB, WR and TE
// gains under 1.5 could not be told from zero, while defenses paid off from 1 point up in every season.
const MIN_WEEK_GAIN = 1.5, MIN_WEEK_DEF = 1;
const QUESTIONABLE_SHORTFALL = 1; // points a Questionable player who does play scored below his projection (same test)
const MIN_TOTAL_GAIN = 2.5;      // or this much once the coming weeks are counted
const MAX_PICKUPS = 3;
// A good or tough week: this far from the player's own average over the weeks shown. Roughly the typical
// week-to-week change in Sleeper's projections (2026 weeks 15-17).
const SWING = { QB: 2.5, RB: 1.5, WR: 1, TE: 1, K: 1, DEF: 1.5 };

/** Last week of this league's fantasy season, or null when its playoff format is not understood. */
export function finalWeek(settings = {}) {
  const start = +settings.playoff_week_start;
  if (!start || settings.playoff_round_type) return null;
  return Math.min(18, start + Math.ceil(Math.log2(Math.max(2, +settings.playoff_teams || 6))) - 1);
}

/** Which of the coming weeks are in view for this league: [{ week, label }]. */
export function comingWeeks(ctx) {
  if (!ctx.week || ctx.sc.mode !== 'regular') return [];
  const last = finalWeek(ctx.settingsL) ?? 18, start = +ctx.settingsL.playoff_week_start || 99;
  return Object.keys(ctx.shared.ahead || {}).map(Number).filter(w => w > ctx.week && w <= last).sort((a, b) => a - b)
    .map(week => ({ week, label: week < start ? 'regular season' : finalWeek(ctx.settingsL) === null ? 'playoffs' : week === last ? 'championship week' : week === last - 1 ? 'semifinal week' : 'playoffs' }));
}

/** A player's published projection for a coming week, in this league's scoring. */
export function aheadProj(ctx, pid, week) {
  ctx.aheadCache ||= new Map();
  const key = `${week}:${pid}`;
  if (ctx.aheadCache.has(key)) return ctx.aheadCache.get(key);
  const a = ctx.shared.ahead?.[week], row = a?.proj?.[pid], p = ctx.pinfo(pid);
  const g = p?.team ? (ctx.shared.schedule || []).find(x => x.week === week && (x.home === p.team || x.away === p.team)) : null;
  const opp = g ? (g.home === p.team ? `vs ${g.away}` : `@ ${g.home}`) : null;
  const proj = opp && p ? blendProjection(row?.s || null, a?.espn?.[pid] || null, ctx.scoring, p.primary).proj : null;
  const out = { proj: proj == null ? null : r1(proj), opp, value: proj ?? 0 };
  ctx.aheadCache.set(key, out);
  return out;
}

/** Best lineup in a coming week from a pool of players (nobody is locked yet). */
function aheadLineup(ctx, pool, week) {
  const info = pid => { const p = ctx.pinfo(pid); return p ? { pos: p.pos, value: aheadProj(ctx, pid, week).value, locked: false } : null; };
  return optimizeLineup(ctx.slots, ctx.slots.map(() => '0'), pool, info);
}

const startable = ctx => new Set(ctx.slots.flatMap(s => ({ FLEX: ['RB', 'WR', 'TE'], SUPER_FLEX: ['QB', 'RB', 'WR', 'TE'], WRRB_FLEX: ['RB', 'WR'], REC_FLEX: ['WR', 'TE'], IDP_FLEX: ['DL', 'LB', 'DB'] }[s] || [s])));

/** Free agents worth checking: the best few per position in any week in view. */
function freeAgents(ctx, weeks, perPos = 8) {
  if (ctx.freeAgentCache) return ctx.freeAgentCache;
  const need = startable(ctx), by = {};
  for (const [pid, p] of Object.entries(ctx.shared.players)) {
    if (ctx.owner[pid] !== undefined || !need.has(p.p) || (!p.t && p.p !== 'DEF')) continue;
    const i = ctx.pinfo(pid);
    if (!i) continue;
    const vals = [i.locked ? 0 : i.value, ...weeks.map(w => aheadProj(ctx, pid, w.week).value)];
    if (Math.max(...vals) > 0) (by[p.p] ||= []).push({ pid, vals });
  }
  const out = { ids: [], best: {} };
  for (const [pos, list] of Object.entries(by)) {
    const n = weeks.length + 1;
    out.best[pos] = Array.from({ length: n }, (_, k) => Math.max(0, ...list.map(x => x.vals[k])));
    const pick = new Set();
    for (let k = 0; k < n; k++) [...list].sort((a, b) => b.vals[k] - a.vals[k]).slice(0, perPos).forEach(x => pick.add(x.pid));
    out.ids.push(...pick);
  }
  return (ctx.freeAgentCache = out);
}

/**
 * Bench RBs who back up one of my own starting RBs on the same NFL team and have scored more per game lately than
 * the best free-agent RB projects: the one player who becomes a starter if mine gets hurt. A judgement, not a tested rule.
 */
export function insurance(ctx, pool, optimal, fa = freeAgents(ctx, comingWeeks(ctx))) {
  const starters = optimal.map(id => ctx.pinfo(id)).filter(p => p?.primary === 'RB' && p.team);
  return pool.filter(pid => !optimal.includes(pid)).flatMap(pid => {
    const p = ctx.pinfo(pid), lead = p?.primary === 'RB' && !p.out ? starters.find(s => s.team === p.team && s.value > p.value) : null;
    return lead && (p.avg ?? 0) > (fa.best.RB?.[0] ?? 0) ? [{ pid, name: p.name, starter: lead.name, avg: p.avg }] : [];
  });
}

/**
 * Bench players in the order they are safest to drop. Protected: anyone in the best lineup this week or in a
 * coming week, the backups named in the game-day plan, and a starting RB's own backup (see insurance). Dynasty and keeper leagues rank by trade value
 * first; redraft leagues by how much better a player is than the best free agent at his position.
 */
export function dropOrder(ctx, pool, optimal, { keep = [] } = {}) {
  const weeks = comingWeeks(ctx), fa = freeAgents(ctx, weeks);
  const plan = gamePlan({ slots: ctx.slots, optimal, pool, pinfo: ctx.pinfo });
  const safe = new Set([...keep, ...optimal, ...plan.plans.flatMap(p => p.if_out.start.map(x => x.id)), ...weeks.flatMap(w => aheadLineup(ctx, pool, w.week).optimal)]);
  insurance(ctx, pool, optimal, fa).forEach(x => safe.add(x.pid));
  const rank = pid => {
    const p = ctx.pinfo(pid), vals = [p.value, ...weeks.map(w => aheadProj(ctx, pid, w.week).value)];
    const over = sum(vals.map((v, k) => Math.max(0, v - (fa.best[p.primary]?.[k] ?? 0))));
    // An injured player projects to 0 now but can still return, so his usual level counts unless the season is ending.
    const back = p.out && weeks.length > 1 && finalWeek(ctx.settingsL) !== weeks.at(-1).week ? Math.max(0, p.ros - (fa.best[p.primary]?.[0] ?? 0)) : 0;
    return { pid, p, market: p.market?.value ?? 0, over: over + back, total: sum(vals) };
  };
  const redraft = ctx.leagueType === 'Redraft';
  const order = list => list.map(rank).sort((a, b) => (redraft ? 0 : a.market - b.market) || a.over - b.over || a.total - b.total).map(x => x.p);
  const free = pool.filter(pid => !safe.has(pid) && !ctx.pinfo(pid)?.locked);
  // Everyone protected: fall back to bench players outside this week's lineup.
  return order(free.length ? free : pool.filter(pid => !optimal.includes(pid) && !keep.includes(pid) && !ctx.pinfo(pid)?.locked));
}

/** An injured bench player who could go to an open IR slot instead of someone being dropped. */
function irCandidate(ctx, pool, optimal) {
  const s = ctx.settingsL, used = (ctx.myRoster.reserve || []).length;
  if (!(+s.reserve_slots > used)) return null;
  const ok = p => p && (p.inj === 'IR' || p.inj === 'PUP' || (p.inj === 'Out' && s.reserve_allow_out) || (p.inj === 'Sus' && s.reserve_allow_sus) || (p.inj === 'Doubtful' && s.reserve_allow_doubtful));
  return pool.filter(pid => !optimal.includes(pid)).map(pid => ctx.pinfo(pid)).find(ok) || null;
}

/**
 * The next weeks for my team: matchups that help or hurt, weak spots, and free agents who fit them.
 * @param planned this week's pickups from weeklyPlan; the coming weeks assume they were made.
 */
export function lookAhead(ctx, planned = []) {
  const weeks = comingWeeks(ctx);
  if (!ctx.myRoster || !weeks.length) return null;
  if (ctx.playoffs?.title_hopes === false) return { weeks: [], note: 'Your title chances are over, so the coming weeks are not planned for this league.' };
  const gone = new Set(planned.flatMap(p => [p.drop?.id, p.to_ir?.id])), adding = new Set(planned.map(p => p.add.id));
  const pool = [...activePool(ctx.myRoster), ...adding].filter(x => !gone.has(x));
  const now = lineupFor(ctx, ctx.myRoster, 'value', pool), best = weeks.map(w => aheadLineup(ctx, pool, w.week));
  const inView = new Set([...now.optimal, ...best.flatMap(b => b.optimal)].filter(x => x !== '0'));
  const players = [...inView].map(pid => {
    const p = ctx.pinfo(pid);
    const cells = [{ week: ctx.week, opp: p.opp, proj: p.proj, starts: now.optimal.includes(pid) }, ...weeks.map((w, k) => { const a = aheadProj(ctx, pid, w.week); return { week: w.week, opp: a.opp, proj: a.proj, starts: best[k].optimal.includes(pid) }; })];
    const vals = cells.map(c => c.proj).filter(x => x > 0), avg = vals.length > 1 ? sum(vals) / vals.length : null;
    for (const c of cells) c.tone = avg == null || !(c.proj > 0) ? null : c.proj - avg >= (SWING[p.primary] ?? 1.5) ? 'good' : avg - c.proj >= (SWING[p.primary] ?? 1.5) ? 'tough' : null;
    return { id: pid, name: p.name, pos: p.primary, team: p.team, inj: p.inj, adding: adding.has(pid), weeks: cells };
  });
  const order = ['QB', 'RB', 'WR', 'TE', 'K', 'DEF'];
  players.sort((a, b) => order.indexOf(a.pos) - order.indexOf(b.pos) || sum(b.weeks.map(c => c.proj || 0)) - sum(a.weeks.map(c => c.proj || 0)));
  // Who would improve the coming weeks' lineups. Kickers only when a week has none: their edges barely hold up.
  const adds = [];
  for (const pid of freeAgents(ctx, weeks).ids) {
    const p = ctx.pinfo(pid);
    if (p.inj === 'IR' || pool.includes(pid)) continue;
    const by = weeks.map((w, k) => {
      const b = aheadLineup(ctx, [...pool, pid], w.week), gone = best[k].optimal.filter(x => x !== '0' && !b.optimal.includes(x));
      return { week: w.week, opp: aheadProj(ctx, pid, w.week).opp, proj: aheadProj(ctx, pid, w.week).proj, gain: r1(b.optimal_total - best[k].optimal_total), over: gone.length === 1 ? ctx.pinfo(gone[0]).name : null };
    });
    const gain = r1(sum(by.map(x => x.gain)));
    if (gain < 2 || (p.primary === 'K' && Math.max(...by.map(x => x.gain)) < 4)) continue;
    adds.push({ id: pid, name: p.name, pos: p.primary, team: p.team, inj: p.inj, gain, weeks: by });
  }
  adds.sort((a, b) => b.gain - a.gain);
  const perPos = {};
  return {
    weeks: weeks.map((w, k) => ({ ...w, total: r1(best[k].optimal_total), empty: best[k].optimal.map((x, i) => (x === '0' || !(aheadProj(ctx, x, w.week).proj > 0) ? slotLabel(ctx.slots[i]) : null)).filter(Boolean) })),
    players, pickups: adds.filter(a => (perPos[a.pos] = (perPos[a.pos] || 0) + 1) <= 2).slice(0, 5),
    updated_at: weeks.map(w => ctx.shared.ahead[w.week].updated_at).sort()[0],
    note: 'Projections published today for later weeks (average of Sleeper and ESPN, both unofficial). They will change with injuries and news. How accurate they are this early has not been tested.',
  };
}

/**
 * The best pickup among those worth a move: highest score, with two exceptions.
 * - A Questionable player who would start with nobody able to replace him late (`stranded`) gives way to any healthy
 *   pickup that gains as much this week, give or take the point Questionable players usually fall short.
 * - At a position with a single slot (`single`), someone who mainly helps later gives way to someone who helps now,
 *   unless his score is clearly higher: only one of them can start, and the later move can wait a week.
 * options: [{ pos, week, score, healthy, stranded }]
 */
export function choosePickup(options, single = new Set()) {
  const left = options.filter(o => !(o.stranded && options.some(h => h.healthy && h.week >= o.week - QUESTIONABLE_SHORTFALL - 0.001)));
  const canWait = o => single.has(o.pos) && o.week < MIN_WEEK_GAIN && left.some(h => h.pos === o.pos && h.week >= MIN_WEEK_GAIN && o.score - h.score < MIN_WEEK_GAIN);
  return left.filter(o => !canWait(o)).reduce((best, o) => (!best || o.score > best.score ? o : best), null);
}

/** Positions where only one player can start: the plan adds at most one of each. */
const singleSlots = slots => new Set(['QB', 'K', 'DEF'].filter(pos => slots.filter(s => s === pos || (pos === 'QB' && s === 'SUPER_FLEX')).length === 1));

/**
 * One plan for the week: pickups (each with the safest drop), then the lineup to set, then who to check.
 * Pickups are chosen one at a time by this week's gain plus half of the coming weeks' gain (see choosePickup).
 */
export function weeklyPlan(ctx) {
  const r = ctx.myRoster;
  if (!r || !ctx.week || ctx.playoffs?.plays === false) return null;
  const weeks = comingWeeks(ctx), base = lineupFor(ctx, r, 'value');
  let pool = activePool(r), lineup = base;
  const pickups = [], limit = rosterLimit(ctx.league), added = [], movedToIr = new Set(), single = singleSlots(ctx.slots);
  const alive = ctx.playoffs?.title_hopes !== false;
  if (alive) while (pickups.length < MAX_PICKUPS) {
    const ahead = weeks.map(w => aheadLineup(ctx, pool, w.week).optimal_total);
    const options = [];
    for (const pid of freeAgents(ctx, weeks).ids) {
      const p = ctx.pinfo(pid);
      if (pool.includes(pid) || p.locked || p.out || p.inj === 'Doubtful') continue;
      if (single.has(p.primary) && pickups.some(x => x.add.pos === p.primary)) continue;
      const l = lineupFor(ctx, r, 'value', [...pool, pid]), week = l.optimal_total - lineup.optimal_total;
      const later = weeks.map((w, k) => aheadLineup(ctx, [...pool, pid], w.week).optimal_total - ahead[k]);
      // Kicker gaps hold up too poorly to spend a move on unless there is no kicker at all.
      if (p.primary === 'K' && Math.max(week, ...later) < 4) continue;
      const score = week + FUTURE_WEIGHT * sum(later);
      if (week < (p.primary === 'DEF' ? MIN_WEEK_DEF : MIN_WEEK_GAIN) && score < MIN_TOTAL_GAIN) continue;
      const stranded = p.inj === 'Questionable' && l.optimal.includes(pid)
        && gamePlan({ slots: ctx.slots, optimal: l.optimal, pool: [...pool, pid], pinfo: ctx.pinfo }).plans.some(x => x.player.id === pid && x.verdict === 'no_backup');
      options.push({ pid, pos: p.primary, l, week, later, score, healthy: !p.inj, stranded });
    }
    const best = choosePickup(options, single);
    if (!best) break;
    const next = [...pool, best.pid];
    const ir = next.length > limit && !movedToIr.size ? irCandidate(ctx, pool, best.l.optimal) : null;
    const drop = next.length > limit && !ir ? dropOrder(ctx, next, best.l.optimal, { keep: [best.pid, ...added] })[0] : null;
    if (next.length > limit && !ir && !drop) break;
    if (ir) movedToIr.add(ir.id);
    const gone = lineup.optimal.filter(x => x !== '0' && !best.l.optimal.includes(x)), over = best.l.optimal.includes(best.pid) && gone.length === 1 ? card(ctx, gone[0]) : null;
    pickups.push({
      add: card(ctx, best.pid), drop: drop ? card(ctx, drop.id) : null, to_ir: ir ? card(ctx, ir.id) : null, week_gain: r1(best.week), replaces: over, track: over ? trackRecord(card(ctx, best.pid), over) : null,
      later: weeks.map((w, k) => ({ week: w.week, gain: r1(best.later[k]), opp: aheadProj(ctx, best.pid, w.week).opp, proj: aheadProj(ctx, best.pid, w.week).proj })),
    });
    added.push(best.pid);
    pool = next.filter(x => x !== drop?.id && x !== ir?.id);
    lineup = lineupFor(ctx, r, 'value', pool);
  }
  const toMoves = l => l.moves.map(m => ({ slot: slotLabel(m.slot), out: m.out ? card(ctx, m.out) : null, in: m.in ? card(ctx, m.in) : null, moved: m.moved, gain: m.gain }));
  const moves = toMoves(lineup);
  const plan = gamePlan({ slots: ctx.slots, optimal: lineup.optimal, pool, pinfo: ctx.pinfo });
  return {
    week: ctx.week, pickups, lineup_text: moves.length ? lineupMoveText({ moves }) : null,
    // Same shape as the league's `lineup`, but after the pickups.
    lineup: { moves, current_total: r1(base.current_total), optimal_total: r1(lineup.optimal_total), gain: r1(lineup.optimal_total - base.current_total), game_plan: plan,
      changes: lineup.changes.map(c => { const start = card(ctx, c.start), bench = c.bench ? card(ctx, c.bench) : null; return { start, bench, gain: c.gain, track: trackRecord(start, bench) }; }) },
    act_by: lineup.moves.flatMap(m => [m.out, m.in]).filter(Boolean).map(id => ctx.pinfo(id)).filter(p => p && !p.locked && p.kickoff).map(p => p.kickoff).sort()[0] || null,
    insurance: insurance(ctx, pool, lineup.optimal).map(({ name, starter, avg }) => ({ name, starter, avg })),
    checks: plan.plans.map(p => ({ player: p.player, check_from: p.check_from, text: planText(p) })),
    current_total: r1(base.current_total), total: r1(lineup.optimal_total), gain: r1(lineup.optimal_total - base.current_total),
    without_pickups: pickups.length ? { total: r1(base.optimal_total), gain: r1(base.gain), lineup_text: base.moves.length ? lineupMoveText({ moves: toMoves(base) }) : null } : null,
    note: alive ? 'Pickups count this week in full and the coming weeks at half. Sleeper does not say whether a player is on waivers or free to add, and a claim can fail.' : 'Your title chances are over, so no pickups are suggested, only the lineup.',
  };
}

/** The plan in one line, for the briefing: "1) Add A, drop B. 2) Bench C · Start D. +7.9 projected points in all." */
export function planSummary(plan) {
  if (!plan?.pickups.length) return null;
  const adds = plan.pickups.map(p => `Add ${p.add.name} (${p.add.pos})${p.drop ? `, drop ${p.drop.name}` : p.to_ir ? `, move ${p.to_ir.name} to IR` : ''}`);
  const steps = [...adds, ...(plan.lineup_text ? [plan.lineup_text] : [])].map((s, i) => `${i + 1}) ${s}.`).join(' ');
  const fallback = plan.without_pickups.lineup_text ? ` If ${plan.pickups.length === 1 ? 'the pickup does' : 'the pickups do'} not go through: ${plan.without_pickups.lineup_text} (+${plan.without_pickups.gain}).` : '';
  return `${steps} +${plan.gain} projected points in all.${fallback}`;
}
