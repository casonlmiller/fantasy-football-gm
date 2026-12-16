// Game-day planning for the recommended lineup: what to do if a Questionable starter is
// ruled out, and which slot each player should sit in so late news can still be acted on.
import { optimizeLineup, eligible, SLOT_ELIGIBILITY, slotLabel, r1 } from './scoring.js';

// Share of players with an OFFICIAL Questionable tag who played, by last practice status.
// nflverse injury reports joined to Sleeper stats: RB/WR/TE, 2024 wk 1-18, 2025 wk 1-18, 2026 wk 1-14.
// QBs are left out: an active backup QB who never takes a snap looks the same as a scratch.
export const PLAY_RATES = { dnp: { pct: 52, n: 143 }, limited: { pct: 67, n: 549 }, full: { pct: 75, n: 251 }, all: { pct: 67, n: 958 } };
export const PLAY_RATE_NOTE = 'Play rates: RB, WR and TE officially listed Questionable, 2024 to week 14 of 2026 (nflverse injury reports and Sleeper stats). None of the 129 players listed Doubtful in that time played, so Doubtful players count as 0 in the lineup.';
// Teams must name inactives 90 minutes before kickoff.
const INACTIVES_MS = 90 * 60e3;
const EARLIER_MS = 3 * 3600e3;

/** Measured chance-to-play record for one player, or null when there is no official Questionable designation to go on. */
export function playRate(p) {
  if (p?.practice?.status !== 'Questionable' || !['RB', 'WR', 'TE'].includes(p.primary)) return null;
  const s = String(p.practice.practice || '').toLowerCase();
  const key = s.startsWith('did not') ? 'dnp' : s.startsWith('limited') ? 'limited' : s.startsWith('full') ? 'full' : 'all';
  return { ...PLAY_RATES[key], basis: { dnp: 'did not practice', limited: 'limited in practice', full: 'practiced fully', all: 'Questionable' }[key] };
}

const kick = p => (p?.kickoff ? Date.parse(p.kickoff) : null);

/**
 * Same players, better slots: the later someone kicks off, the more flexible his slot should be,
 * because a flexible slot can be refilled by more positions. Only swaps at least 3 hours apart.
 */
export function flexibleOrder(slots, lineup, pinfo) {
  const out = [...lineup], swaps = [];
  const open = pid => { const p = pid && pid !== '0' ? pinfo(pid) : null; return p && !p.locked && kick(p) ? p : null; };
  for (let guard = 0; guard < slots.length; guard++) {
    let best = null;
    for (let i = 0; i < slots.length; i++) for (let j = 0; j < slots.length; j++) {
      if ((SLOT_ELIGIBILITY[slots[j]]?.length || 0) <= (SLOT_ELIGIBILITY[slots[i]]?.length || 0)) continue;
      const fixed = open(out[i]), flex = open(out[j]);
      if (!fixed || !flex || !eligible(slots[i], flex.pos) || !eligible(slots[j], fixed.pos)) continue;
      const diff = kick(fixed) - kick(flex);
      if (diff >= EARLIER_MS && (!best || diff > best.diff)) best = { i, j, diff };
    }
    if (!best) break;
    const { i, j } = best;
    swaps.push({ early: { id: out[j], name: pinfo(out[j]).name, kickoff: pinfo(out[j]).kickoff, to: slotLabel(slots[i]) }, late: { id: out[i], name: pinfo(out[i]).name, kickoff: pinfo(out[i]).kickoff, to: slotLabel(slots[j]) } });
    [out[i], out[j]] = [out[j], out[i]];
  }
  return { order: out, swaps };
}

/** Plan for every Questionable player in the recommended lineup. One player at a time: the others are assumed to play. */
export function gamePlan({ slots, optimal, pool, pinfo }) {
  const { order, swaps } = flexibleOrder(slots, optimal, pinfo);
  const value = pid => (pid && pid !== '0' ? pinfo(pid)?.value ?? 0 : 0);
  const total = ids => r1(ids.reduce((t, pid) => t + value(pid), 0));
  const full = total(order);
  const plans = [];
  for (const pid of order) {
    const p = pid && pid !== '0' ? pinfo(pid) : null;
    if (!p || p.locked || p.inj !== 'Questionable' || !kick(p)) continue;
    // Best lineup without him. `late`: by his kickoff, everyone who started earlier is locked where he is.
    const without = late => {
      const info = id => { const q = pinfo(id); return q ? { pos: q.pos, value: q.value, locked: q.locked || (late && kick(q) !== null && kick(q) < kick(p)) } : null; };
      const r = optimizeLineup(slots, order.map(id => (id === pid ? '0' : id)), pool.filter(id => id !== pid), info);
      const start = r.optimal.filter(id => id !== '0' && !order.includes(id) && value(id) > 0).map(id => { const q = pinfo(id); return { id, name: q.name, pos: q.primary, proj: q.proj ?? q.avg, inj: q.inj }; });
      return { start, total: total(r.optimal) };
    };
    const ifOut = without(true), now = without(false), rate = playRate(p);
    // Worth of waiting for news, using the measured play rate; only judged on an official report.
    const wait = rate ? r1(rate.pct / 100 * full + (1 - rate.pct / 100) * ifOut.total) : null;
    plans.push({
      player: { id: pid, name: p.name, pos: p.primary, kickoff: p.kickoff, proj: p.proj ?? p.avg }, play_rate: rate, official: p.practice?.status === 'Questionable',
      check_from: new Date(kick(p) - INACTIVES_MS).toISOString(),
      if_out: { start: ifOut.start, cost: r1(full - ifOut.total) },
      verdict: !ifOut.start.length ? 'no_backup' : wait !== null && wait < now.total - 0.05 ? 'switch' : 'hold',
      switch_to: now.start, switch_gain: wait !== null ? r1(now.total - wait) : null,
    });
  }
  return { plans, slot_swaps: swaps, note: PLAY_RATE_NOTE };
}

/** One-sentence plan, used in the action list, alerts and briefing. */
export function planText(plan) {
  const names = list => list.map(x => `${x.name} (${x.proj ?? '—'} proj${x.inj ? `, ${x.inj}` : ''})`).join(' and ');
  const rate = plan.play_rate ? ` Players listed Questionable${{ 'did not practice': ' who did not practice', 'limited in practice': ' who were limited in practice', 'practiced fully': ' who practiced fully' }[plan.play_rate.basis] || ''} have played ${plan.play_rate.pct}% of the time.` : '';
  if (plan.verdict === 'no_backup') return `No one on your bench can replace ${plan.player.name} if he is ruled out late. Consider a free agent who plays at the same time or later.${rate}`;
  if (plan.verdict === 'switch') return `On past play rates, starting ${names(plan.switch_to)} now is worth ${plan.switch_gain} more points than waiting on ${plan.player.name}.${rate}`;
  return `Still your best start. If ${plan.player.name} is ruled out, start ${names(plan.if_out.start)}.${rate}`;
}
