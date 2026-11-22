// External data sources. Every source is labelled with how official it is,
// so the UI can tell verified league data apart from unofficial feeds.

export const SOURCES = {
  sleeper: { name: 'Sleeper API (official, read-only)', url: 'https://docs.sleeper.com/' },
  sleeper_proj: { name: 'Sleeper projections (unofficial, undocumented endpoint)', url: 'https://sleeper.com' },
  sleeper_stats: { name: 'Sleeper weekly stats (unofficial, undocumented endpoint)', url: 'https://sleeper.com' },
  sleeper_sched: { name: 'Sleeper NFL schedule (unofficial, undocumented endpoint)', url: 'https://sleeper.com' },
  espn_scoreboard: { name: 'ESPN public scoreboard (unofficial, undocumented endpoint)', url: 'https://www.espn.com/nfl/scoreboard' },
};

const SLEEPER = 'https://api.sleeper.app/v1';
const SLEEPER_ALT = 'https://api.sleeper.app';
const POSITIONS = ['QB', 'RB', 'WR', 'TE', 'K', 'DEF'];
const IDP = ['DL', 'LB', 'DB'];

const sleep = ms => new Promise(r => setTimeout(r, ms));

export class FetchError extends Error {
  constructor(url, status, message) { super(message || `HTTP ${status} for ${url}`); this.url = url; this.status = status; }
}

/** GET JSON with timeout, retries and exponential backoff (429 / 5xx / network). */
export async function fetchJson(url, { retries = 3, timeoutMs = 20000, allowNull = false } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: ctrl.signal, headers: { accept: 'application/json', 'user-agent': 'fantasy-football-gm/1.0 (personal advisory app)' } });
      clearTimeout(timer);
      if (res.ok) {
        const text = await res.text();
        if (!text || text === 'null') {
          if (allowNull) return null;
          throw new FetchError(url, res.status, `Empty response from ${url}`);
        }
        return JSON.parse(text);
      }
      lastErr = new FetchError(url, res.status);
      if (res.status !== 429 && res.status < 500) throw lastErr; // not retryable
    } catch (e) {
      clearTimeout(timer);
      lastErr = e;
      if (e instanceof FetchError && e.status && e.status !== 429 && e.status < 500) throw e;
    }
    if (attempt < retries) await sleep(400 * 2 ** attempt + Math.random() * 250);
  }
  throw lastErr;
}

/** Run async tasks with bounded concurrency (be polite to providers). */
export async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const idx = i++; out[idx] = await fn(items[idx], idx); }
  });
  await Promise.all(workers);
  return out;
}

// ---------- Official Sleeper endpoints ----------
export const sleeper = {
  state: () => fetchJson(`${SLEEPER}/state/nfl`),
  user: (usernameOrId) => fetchJson(`${SLEEPER}/user/${encodeURIComponent(usernameOrId)}`, { allowNull: true }),
  leagues: (userId, season) => fetchJson(`${SLEEPER}/user/${userId}/leagues/nfl/${season}`),
  league: id => fetchJson(`${SLEEPER}/league/${id}`),
  rosters: id => fetchJson(`${SLEEPER}/league/${id}/rosters`),
  users: id => fetchJson(`${SLEEPER}/league/${id}/users`),
  matchups: (id, week) => fetchJson(`${SLEEPER}/league/${id}/matchups/${week}`, { allowNull: true }).then(x => x || []),
  transactions: (id, round) => fetchJson(`${SLEEPER}/league/${id}/transactions/${round}`, { allowNull: true }).then(x => x || []),
  winnersBracket: id => fetchJson(`${SLEEPER}/league/${id}/winners_bracket`, { allowNull: true, retries: 1 }).then(x => x || []),
  tradedPicks: id => fetchJson(`${SLEEPER}/league/${id}/traded_picks`, { allowNull: true }).then(x => x || []),
  trending: (type = 'add', hours = 24, limit = 50) => fetchJson(`${SLEEPER}/players/nfl/trending/${type}?lookback_hours=${hours}&limit=${limit}`),
  // ~5 MB. Sleeper asks callers to fetch this at most once per day.
  allPlayers: () => fetchJson(`${SLEEPER}/players/nfl`, { timeoutMs: 60000, retries: 2 }),
};

// ---------- Unofficial endpoints (may change without notice) ----------
function posQuery(includeIdp) {
  return [...POSITIONS, ...(includeIdp ? IDP : [])].map(p => `position[]=${p}`).join('&');
}
/** Normalises both known response shapes (array of rows, or object keyed by player_id). */
function rowsOf(data) {
  if (Array.isArray(data)) return data;
  if (data && typeof data === 'object') return Object.entries(data).map(([player_id, stats]) => ({ player_id, stats }));
  return [];
}
export async function weeklyProjections(season, week, seasonType = 'regular', includeIdp = false) {
  return rowsOf(await fetchJson(`${SLEEPER_ALT}/projections/nfl/${season}/${week}?season_type=${seasonType}&${posQuery(includeIdp)}`, { retries: 2 }));
}
export async function weeklyStats(season, week, seasonType = 'regular', includeIdp = false) {
  return rowsOf(await fetchJson(`${SLEEPER_ALT}/stats/nfl/${season}/${week}?season_type=${seasonType}&${posQuery(includeIdp)}`, { retries: 2 }));
}
export async function nflSchedule(season, seasonType = 'regular') {
  const data = await fetchJson(`https://api.sleeper.com/schedule/nfl/${seasonType}/${season}`, { retries: 2 });
  return (Array.isArray(data) ? data : []).map(g => ({ week: +g.week, date: g.date, home: normTeam(g.home), away: normTeam(g.away), status: g.status }));
}

const TEAM_FIX = { WSH: 'WAS', JAC: 'JAX', LA: 'LAR', OAK: 'LV', SD: 'LAC', STL: 'LAR' };
export const normTeam = t => (t ? (TEAM_FIX[String(t).toUpperCase()] || String(t).toUpperCase()) : null);

/** Kickoff times and live game state for one NFL week. */
export async function espnWeek(season, week, seasonType = 2) {
  const data = await fetchJson(`https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?seasontype=${seasonType}&week=${week}&dates=${season}`, { retries: 2 });
  const games = [];
  for (const ev of data?.events || []) {
    const comp = ev.competitions?.[0];
    const teams = (comp?.competitors || []).map(c => ({ team: normTeam(c.team?.abbreviation), home: c.homeAway === 'home', score: c.score }));
    games.push({
      id: ev.id, kickoff: ev.date, state: ev.status?.type?.state || 'pre', detail: ev.status?.type?.shortDetail || '',
      home: teams.find(t => t.home)?.team, away: teams.find(t => !t.home)?.team,
    });
  }
  return games;
}
