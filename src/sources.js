// External data sources. Every source is labelled with how official it is,
// so the UI can tell verified league data apart from unofficial feeds.

export const SOURCES = {
  sleeper: { name: 'Sleeper API (official, read-only)', url: 'https://docs.sleeper.com/' },
  sleeper_proj: { name: 'Sleeper projections (unofficial, undocumented endpoint)', url: 'https://sleeper.com' },
  espn_proj: { name: 'ESPN fantasy projections (unofficial, undocumented endpoint)', url: 'https://fantasy.espn.com/football/players/projections' },
  sleeper_stats: { name: 'Sleeper weekly stats (unofficial, undocumented endpoint)', url: 'https://sleeper.com' },
  sleeper_sched: { name: 'Sleeper NFL schedule (unofficial, undocumented endpoint)', url: 'https://sleeper.com' },
  espn_scoreboard: { name: 'ESPN public scoreboard (unofficial, undocumented endpoint)', url: 'https://www.espn.com/nfl/scoreboard' },
  espn_odds: { name: 'Betting lines via ESPN scoreboard (DraftKings; unofficial)', url: 'https://www.espn.com/nfl/lines' },
  espn_news: { name: 'ESPN NFL news headlines (unofficial, undocumented endpoint)', url: 'https://www.espn.com/nfl/' },
  open_meteo: { name: 'Open-Meteo weather forecast (free, open data)', url: 'https://open-meteo.com/' },
  nflverse_injuries: { name: 'Official NFL injury and practice reports via nflverse (CC-BY 4.0)', url: 'https://github.com/nflverse/nflverse-data' },
  ffopportunity: { name: 'Expected fantasy points: ffopportunity model via ffverse (CC-BY 4.0)', url: 'https://github.com/ffverse/ffopportunity' },
  dp_ids: { name: 'Player ID map: DynastyProcess (CC-BY 4.0)', url: 'https://github.com/dynastyprocess/data' },
  fantasycalc: { name: 'FantasyCalc trade-market values (unofficial API)', url: 'https://www.fantasycalc.com/' },
};

/** GET text (CSV) with the same retry/backoff as fetchJson. */
export async function fetchText(url, { retries = 2, timeoutMs = 30000 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: ctrl.signal, redirect: 'follow', headers: { 'user-agent': 'fantasy-football-gm/1.0 (personal advisory app)' } });
      clearTimeout(timer);
      if (res.ok) return await res.text();
      lastErr = new FetchError(url, res.status);
      if (res.status !== 429 && res.status < 500) throw lastErr;
    } catch (e) {
      clearTimeout(timer); lastErr = e;
      if (e instanceof FetchError && e.status && e.status !== 429 && e.status < 500) throw e;
    }
    if (attempt < retries) await sleep(400 * 2 ** attempt);
  }
  throw lastErr;
}

/** Minimal RFC-4180 CSV parser -> array of objects keyed by header. Handles quotes and "NA". */
export function parseCsv(text) {
  const rows = []; let row = [], field = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; }
      else field += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  const [head, ...body] = rows;
  return body.map(r => Object.fromEntries(head.map((h, i) => [h, r[i] === undefined || r[i] === 'NA' ? '' : r[i]])));
}

export const extraFeeds = {
  news: () => fetchJson('https://site.api.espn.com/apis/site/v2/sports/football/nfl/news?limit=50', { retries: 2 }),
  injuries: season => fetchText(`https://github.com/nflverse/nflverse-data/releases/download/injuries/injuries_${season}.csv`),
  expectedPoints: season => fetchText(`https://github.com/ffverse/ffopportunity/releases/download/latest-data/ep_weekly_${season}.csv`),
  idMap: () => fetchText('https://github.com/dynastyprocess/data/raw/master/files/db_playerids.csv'),
  fantasyCalc: ({ dynasty, qbs, teams, ppr }) => fetchJson(`https://api.fantasycalc.com/values/current?isDynasty=${dynasty}&numQbs=${qbs}&numTeams=${teams}&ppr=${ppr}`, { retries: 2 }),
  // One week's projections for the most-rostered players. The filter travels in a header (read-only GET).
  espnProjections: (season, week, limit = 450) => fetchJson(`https://lm-api-reads.fantasy.espn.com/apis/v3/games/ffl/seasons/${season}/segments/0/leaguedefaults/3?view=kona_player_info&scoringPeriodId=${week}`, { retries: 2, timeoutMs: 30000,
    headers: { 'x-fantasy-filter': JSON.stringify({ players: { filterSlotIds: { value: [0, 2, 4, 6, 16, 17] }, filterStatsForTopScoringPeriodIds: { value: 1, additionalValue: [`11${season}${week}`] }, limit, sortPercOwned: { sortPriority: 1, sortAsc: false } } }) } }),
  geocode: (city, state) => fetchJson(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=5&countryCode=US`, { retries: 1 }),
  forecast: (lats, lons) => fetchJson(`https://api.open-meteo.com/v1/forecast?latitude=${lats.join(',')}&longitude=${lons.join(',')}&hourly=temperature_2m,precipitation_probability,wind_speed_10m,wind_gusts_10m&wind_speed_unit=mph&temperature_unit=fahrenheit&forecast_days=7&timezone=GMT`, { retries: 1 }),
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
export async function fetchJson(url, { retries = 3, timeoutMs = 20000, allowNull = false, headers = {} } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: ctrl.signal, headers: { accept: 'application/json', 'user-agent': 'fantasy-football-gm/1.0 (personal advisory app)', ...headers } });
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
  losersBracket: id => fetchJson(`${SLEEPER}/league/${id}/losers_bracket`, { allowNull: true, retries: 1 }).then(x => x || []),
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
    const home = teams.find(t => t.home)?.team, away = teams.find(t => !t.home)?.team;
    games.push({
      id: ev.id, kickoff: ev.date, state: ev.status?.type?.state || 'pre', detail: ev.status?.type?.shortDetail || '',
      home, away,
      // Betting line (ESPN shows it only before and during a game) and venue, for game context.
      odds: parseOdds(comp?.odds?.[0], home, away),
      indoor: comp?.venue?.indoor ?? null,
      venue: comp?.venue ? { name: comp.venue.fullName || null, city: comp.venue.address?.city || null, state: comp.venue.address?.state || null } : null,
    });
  }
  return games;
}

/** "CIN -6" + over/under 54.5 -> favorite, spread and each team's implied points. */
export function parseOdds(o, home, away) {
  if (!o || (o.details == null && o.overUnder == null)) return null;
  const total = Number.isFinite(+o.overUnder) && o.overUnder !== '' ? +o.overUnder : null;
  let fav = null, spread = null;
  const m = String(o.details || '').match(/^([A-Z]{2,3})\s*([-+]?\d+(?:\.\d+)?)$/);
  if (m) { fav = normTeam(m[1]); spread = Math.abs(+m[2]); }
  else if (/^(EVEN|PK|PICK)/i.test(String(o.details || ''))) spread = 0;
  const implied = {};
  if (total != null && spread != null) {
    const favPts = (total + spread) / 2, dogPts = (total - spread) / 2;
    const other = fav === home ? away : home;
    if (fav) { implied[fav] = Math.round(favPts * 10) / 10; implied[other] = Math.round(dogPts * 10) / 10; }
    else { implied[home] = implied[away] = Math.round((total / 2) * 10) / 10; }
  }
  return { fav, spread, total, implied, provider: o.provider?.name || null };
}
