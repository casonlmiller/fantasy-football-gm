// Deterministic fantasy scoring, roster eligibility and lineup optimisation.

const PTS_ALLOW_TIERS = [
  ['pts_allow_0', 0, 0], ['pts_allow_1_6', 1, 6], ['pts_allow_7_13', 7, 13], ['pts_allow_14_20', 14, 20],
  ['pts_allow_21_27', 21, 27], ['pts_allow_28_34', 28, 34], ['pts_allow_35p', 35, Infinity],
];
const YDS_ALLOW_TIERS = [
  ['yds_allow_0_100', 0, 99], ['yds_allow_100_199', 100, 199], ['yds_allow_200_299', 200, 299], ['yds_allow_300_349', 300, 349],
  ['yds_allow_350_399', 350, 399], ['yds_allow_400_449', 400, 449], ['yds_allow_450_499', 450, 499],
  ['yds_allow_500_549', 500, 549], ['yds_allow_550p', 550, Infinity],
];
const YARD_BONUSES = [
  ['bonus_pass_yd_300', 'pass_yd', 300, 399], ['bonus_pass_yd_400', 'pass_yd', 400, Infinity],
  ['bonus_rush_yd_100', 'rush_yd', 100, 199], ['bonus_rush_yd_200', 'rush_yd', 200, Infinity],
  ['bonus_rec_yd_100', 'rec_yd', 100, 199], ['bonus_rec_yd_200', 'rec_yd', 200, Infinity],
];

/**
 * Fantasy points for one stat line under a league's scoring_settings.
 * Sleeper's scoring keys match its stat keys, so this is a dot product, plus
 * derived keys (position reception bonuses, defensive tiers, yardage bonuses)
 * when the stat line does not already carry them. Yardage bonuses are only
 * derived for actual stats: applying thresholds to a projected mean is wrong.
 */
export function fantasyPoints(stats, scoring, pos, { actual = true } = {}) {
  if (!stats || !scoring) return null;
  const s = { ...stats };
  const P = String(pos || '').toUpperCase();
  for (const b of ['rb', 'wr', 'te']) {
    const k = `bonus_rec_${b}`;
    if (s[k] === undefined && P === b.toUpperCase() && scoring[k]) s[k] = s.rec || 0;
  }
  if (P === 'DEF') {
    if (typeof s.pts_allow === 'number' && !PTS_ALLOW_TIERS.some(([k]) => s[k] !== undefined)) {
      for (const [k, lo, hi] of PTS_ALLOW_TIERS) if (s.pts_allow >= lo && s.pts_allow <= hi) s[k] = 1;
    }
    if (typeof s.yds_allow === 'number' && !YDS_ALLOW_TIERS.some(([k]) => s[k] !== undefined)) {
      for (const [k, lo, hi] of YDS_ALLOW_TIERS) if (s.yds_allow >= lo && s.yds_allow <= hi) s[k] = 1;
    }
  }
  if (actual) {
    for (const [k, stat, lo, hi] of YARD_BONUSES) {
      if (s[k] === undefined && scoring[k] && typeof s[stat] === 'number' && s[stat] >= lo && s[stat] <= hi) s[k] = 1;
    }
  }
  let pts = 0;
  for (const [k, w] of Object.entries(scoring)) {
    const v = s[k];
    if (typeof v === 'number' && typeof w === 'number') pts += v * w;
  }
  return Math.round(pts * 100) / 100;
}

export function scoringFormat(scoring = {}, rosterPositions = []) {
  const rec = scoring.rec ?? 0;
  const ppr = rec >= 0.99 ? 'PPR' : rec >= 0.49 ? 'Half-PPR' : rec > 0 ? `${rec} PPR` : 'Standard';
  const tags = [ppr];
  if (rosterPositions.includes('SUPER_FLEX')) tags.push('Superflex');
  if (rosterPositions.filter(p => p === 'QB').length >= 2) tags.push('2QB');
  if (scoring.bonus_rec_te) tags.push(`TE premium +${scoring.bonus_rec_te}`);
  if ((scoring.pass_td ?? 4) >= 6) tags.push('6pt pass TD');
  if (rosterPositions.some(p => ['DL', 'LB', 'DB', 'IDP_FLEX'].includes(p))) tags.push('IDP');
  return tags;
}

export const SLOT_ELIGIBILITY = {
  QB: ['QB'], RB: ['RB'], WR: ['WR'], TE: ['TE'], K: ['K'], DEF: ['DEF'],
  FLEX: ['RB', 'WR', 'TE'], WRRB_FLEX: ['RB', 'WR'], REC_FLEX: ['WR', 'TE'], WRT_FLEX: ['RB', 'WR', 'TE'],
  SUPER_FLEX: ['QB', 'RB', 'WR', 'TE'],
  DL: ['DL', 'DE', 'DT'], LB: ['LB'], DB: ['DB', 'CB', 'S'], IDP_FLEX: ['DL', 'DE', 'DT', 'LB', 'DB', 'CB', 'S'],
};
export const NON_STARTING = new Set(['BN', 'IR', 'TAXI', 'RES']);
export const starterSlots = rosterPositions => (rosterPositions || []).filter(p => !NON_STARTING.has(p));
export const slotLabel = s => ({ SUPER_FLEX: 'SFLX', WRRB_FLEX: 'W/R', REC_FLEX: 'W/T', IDP_FLEX: 'IDP' }[s] || s);

export function eligible(slot, fantasyPositions) {
  const allowed = SLOT_ELIGIBILITY[slot];
  if (!allowed) return false;
  return (fantasyPositions || []).some(p => allowed.includes(p));
}

/** Min-cost assignment (Hungarian algorithm), rows <= cols. Returns col index per row. */
function hungarian(cost) {
  const n = cost.length, m = cost[0]?.length || 0;
  if (!n) return [];
  const INF = 1e18, u = new Array(n + 1).fill(0), v = new Array(m + 1).fill(0), p = new Array(m + 1).fill(0), way = new Array(m + 1).fill(0);
  for (let i = 1; i <= n; i++) {
    p[0] = i; let j0 = 0;
    const minv = new Array(m + 1).fill(INF), used = new Array(m + 1).fill(false);
    do {
      used[j0] = true; const i0 = p[j0]; let delta = INF, j1 = 0;
      for (let j = 1; j <= m; j++) if (!used[j]) {
        const cur = cost[i0 - 1][j - 1] - u[i0] - v[j];
        if (cur < minv[j]) { minv[j] = cur; way[j] = j0; }
        if (minv[j] < delta) { delta = minv[j]; j1 = j; }
      }
      for (let j = 0; j <= m; j++) { if (used[j]) { u[p[j]] += delta; v[j] -= delta; } else minv[j] -= delta; }
      j0 = j1;
    } while (p[j0] !== 0);
    do { const j1 = way[j0]; p[j0] = p[j1]; j0 = j1; } while (j0);
  }
  const ans = new Array(n).fill(-1);
  for (let j = 1; j <= m; j++) if (p[j]) ans[p[j] - 1] = j - 1;
  return ans;
}

/**
 * Optimal lineup under eligibility and game locks.
 *  slots:      starter slot names in Sleeper order
 *  current:    current starters aligned to slots ('0' = empty)
 *  pool:       candidate player ids (roster minus IR/taxi)
 *  info(pid):  { pos: string[], value: number|null, locked: bool }
 * Locked starters stay where they are; locked bench players cannot move in.
 */
export function optimizeLineup(slots, current, pool, info) {
  const val = pid => (pid && pid !== '0' ? (info(pid)?.value ?? 0) : 0);
  const fixed = slots.map((_, i) => { const pid = current[i]; return pid && pid !== '0' && info(pid)?.locked ? pid : null; });
  const fixedSet = new Set(fixed.filter(Boolean));
  const openRows = slots.map((s, i) => i).filter(i => !fixed[i]);
  const cands = [...new Set(pool)].filter(pid => pid && pid !== '0' && !fixedSet.has(pid) && !info(pid)?.locked);
  const result = slots.map((_, i) => fixed[i] || '0');
  if (openRows.length) {
    const cols = cands.length + openRows.length; // dummy "empty" columns
    const cost = openRows.map(ri => {
      const row = new Array(cols).fill(0);
      cands.forEach((pid, ci) => {
        const inf = info(pid);
        if (!eligible(slots[ri], inf?.pos)) { row[ci] = 1e9; return; }
        // tiny bonus keeps the current starter on exact ties (avoids no-op swaps)
        row[ci] = -(val(pid) + (current[ri] === pid ? 1e-3 : 0));
      });
      return row;
    });
    const assign = hungarian(cost);
    openRows.forEach((ri, k) => {
      const ci = assign[k];
      result[ri] = ci >= 0 && ci < cands.length && cost[k][ci] < 1e8 ? cands[ci] : '0';
    });
  }
  // keep players who stay in the lineup in their current slot where eligible (cosmetic)
  for (let i = 0; i < slots.length; i++) {
    if (fixed[i] || result[i] === current[i]) continue;
    const j = result.findIndex((pid, k) => k !== i && !fixed[k] && pid === current[i]);
    if (j >= 0 && eligible(slots[i], info(result[j])?.pos) && eligible(slots[j], info(result[i])?.pos)) {
      [result[i], result[j]] = [result[j], result[i]];
    }
  }
  const sum = arr => Math.round(arr.reduce((t, pid) => t + val(pid), 0) * 100) / 100;
  const curSet = new Set(current.filter(p => p && p !== '0'));
  const optSet = new Set(result.filter(p => p && p !== '0'));
  const ins = [...optSet].filter(p => !curSet.has(p)).sort((a, b) => val(b) - val(a));
  const emptySlots = current.map((p, i) => (!p || p === '0' ? slots[i] : null)).filter(Boolean);
  // Who each newcomer really replaces: whoever leaves his slot, or, if that player only shifted to another slot, whoever
  // he pushed out there, and so on. Each such chain stands alone, so in an optimal lineup no pair can show a loss.
  const changes = ins.map(pin => {
    let out = current[result.indexOf(pin)];
    for (let n = 0; n < slots.length && out && out !== '0' && optSet.has(out); n++) out = current[result.indexOf(out)];
    const bench = out && out !== '0' ? out : null;
    return { start: pin, bench, gain: Math.round((val(pin) - val(bench)) * 100) / 100 };
  });
  // Slot-level view: what leaves and what enters each slot. `moved` = the incoming player was already starting elsewhere.
  const moves = slots.map((slot, i) => {
    if (result[i] === current[i]) return null;
    const out = current[i] && current[i] !== '0' ? current[i] : null, inn = result[i] !== '0' ? result[i] : null;
    return { slot, index: i, out, in: inn, moved: !!inn && curSet.has(inn), gain: Math.round(((inn ? val(inn) : 0) - (out ? val(out) : 0)) * 100) / 100 };
  }).filter(Boolean);
  return {
    slots, current, optimal: result, current_total: sum(current), optimal_total: sum(result),
    gain: Math.round((sum(result) - sum(current)) * 100) / 100, changes, moves, empty_slots: emptySlots,
    locked: [...fixedSet],
  };
}

export function percentile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q, lo = Math.floor(pos), hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}
export const mean = a => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
export function stdev(a) {
  if (a.length < 2) return null;
  const m = mean(a);
  return Math.sqrt(a.reduce((t, x) => t + (x - m) ** 2, 0) / (a.length - 1));
}
export const r1 = x => (x === null || x === undefined || Number.isNaN(x) ? null : Math.round(x * 10) / 10);
