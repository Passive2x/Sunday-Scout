const BASE = 'https://api.sleeper.app/v1';

async function getJson(path) {
  const response = await fetch(`${BASE}${path}`);
  if (!response.ok) {
    const error = new Error(`Sleeper returned ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return response.json();
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Use a GET request.' });
  }

  const { action } = req.query;
  try {
    if (action === 'leagues') {
      const username = String(req.query.username || '').trim();
      const season = String(req.query.season || new Date().getFullYear());
      if (!username || !/^\d{4}$/.test(season)) {
        return res.status(400).json({ error: 'Enter a Sleeper username and four-digit season.' });
      }
      const user = await getJson(`/user/${encodeURIComponent(username)}`);
      if (!user?.user_id) return res.status(404).json({ error: 'Sleeper user was not found.' });
      const leagues = await getJson(`/user/${encodeURIComponent(user.user_id)}/leagues/nfl/${season}`);
      return res.status(200).json({ user: { user_id: user.user_id, username: user.username, display_name: user.display_name }, leagues: leagues || [] });
    }

    if (action === 'rosters') {
      const leagueId = String(req.query.leagueId || '').trim();
      if (!/^\d+$/.test(leagueId)) return res.status(400).json({ error: 'Enter a valid Sleeper league ID.' });
      const [league, rosters, users] = await Promise.all([
        getJson(`/league/${leagueId}`),
        getJson(`/league/${leagueId}/rosters`),
        getJson(`/league/${leagueId}/users`),
      ]);
      const rosteredPlayerIds = [...new Set((rosters || []).flatMap((roster) => roster.players || []))];
      const userId = String(req.query.userId || '').trim();
      const userRoster = userId ? (rosters || []).find((roster) => String(roster.owner_id) === userId) : null;
      if (userId && !userRoster) return res.status(404).json({ error: 'Your roster was not found in this league.' });
      return res.status(200).json({ league, rosters: rosters || [], users: users || [], rosteredPlayerIds, userRosterPlayerIds: userRoster?.players || [] });
    }

    return res.status(400).json({ error: 'Choose action=leagues or action=rosters.' });
  } catch (error) {
    const status = error.status === 404 ? 404 : 502;
    return res.status(status).json({ error: status === 404 ? 'Sleeper data was not found.' : 'Could not load Sleeper league data right now.' });
  }
};
