const TEAM_LINEUPS = {
  IND: {
    batters: [
      'R. Sharma',
      'Y. Jaiswal',
      'V. Kohli',
      'S. Yadav',
      'H. Pandya',
      'R. Pant',
      'R. Jadeja',
      'A. Patel',
      'J. Bumrah',
      'A. Singh',
      'M. Siraj',
    ],
    bowlers: ['J. Bumrah', 'A. Singh', 'M. Siraj', 'H. Pandya', 'R. Jadeja', 'A. Patel'],
  },
  AUS: {
    batters: [
      'T. Head',
      'D. Warner',
      'M. Marsh',
      'G. Maxwell',
      'M. Stoinis',
      'T. David',
      'M. Wade',
      'P. Cummins',
      'M. Starc',
      'A. Zampa',
      'J. Hazlewood',
    ],
    bowlers: ['M. Starc', 'J. Hazlewood', 'P. Cummins', 'A. Zampa', 'M. Stoinis', 'G. Maxwell'],
  },
};

// Full names, first names, and surnames mapped to the stored short names.
const FULL_NAME_MAP = {
  'R. Sharma': 'Rohit Sharma',
  'Y. Jaiswal': 'Yashasvi Jaiswal',
  'V. Kohli': 'Virat Kohli',
  'S. Yadav': 'Suryakumar Yadav',
  'H. Pandya': 'Hardik Pandya',
  'R. Pant': 'Rishabh Pant',
  'R. Jadeja': 'Ravindra Jadeja',
  'A. Patel': 'Axar Patel',
  'J. Bumrah': 'Jasprit Bumrah',
  'A. Singh': 'Arshdeep Singh',
  'M. Siraj': 'Mohammed Siraj',
  'T. Head': 'Travis Head',
  'D. Warner': 'David Warner',
  'M. Marsh': 'Mitchell Marsh',
  'G. Maxwell': 'Glenn Maxwell',
  'M. Stoinis': 'Marcus Stoinis',
  'T. David': 'Tim David',
  'M. Wade': 'Matthew Wade',
  'P. Cummins': 'Pat Cummins',
  'M. Starc': 'Mitchell Starc',
  'A. Zampa': 'Adam Zampa',
  'J. Hazlewood': 'Josh Hazlewood',
};

function getLineup(teamName) {
  return (
    TEAM_LINEUPS[teamName] || {
      batters: [
        `${teamName} Batter 1`,
        `${teamName} Batter 2`,
        `${teamName} Batter 3`,
        `${teamName} Batter 4`,
        `${teamName} Batter 5`,
        `${teamName} Batter 6`,
        `${teamName} Batter 7`,
        `${teamName} Batter 8`,
        `${teamName} Batter 9`,
        `${teamName} Batter 10`,
        `${teamName} Batter 11`,
      ],
      bowlers: [
        `${teamName} Bowler 1`,
        `${teamName} Bowler 2`,
        `${teamName} Bowler 3`,
        `${teamName} Bowler 4`,
        `${teamName} Bowler 5`,
      ],
    }
  );
}

function getAllPlayersForMatch(teamA, teamB) {
  const entries = [];
  for (const team of [teamA, teamB]) {
    const lineup = getLineup(team);
    const seen = new Set();
    for (const shortName of [...lineup.batters, ...lineup.bowlers]) {
      if (seen.has(shortName)) continue;
      seen.add(shortName);
      const fullName = FULL_NAME_MAP[shortName] || shortName;
      const parts = fullName.split(/\s+/);
      const aliases = new Set([shortName.toLowerCase(), fullName.toLowerCase()]);
      if (parts.length >= 2) {
        // First name (avoid ambiguous short words or shared first names like Mitchell)
        const first = parts[0].toLowerCase();
        const last = parts[parts.length - 1].toLowerCase();
        if (first.length > 2) aliases.add(first);
        if (last.length > 2) aliases.add(last);
      }
      entries.push({
        name: shortName,
        fullName,
        team,
        aliases: Array.from(aliases),
      });
    }
  }
  return entries;
}

function escapeRe(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Resolves a player mentioned in a question (full name, first name, surname, or stored short name)
 * to the canonical { name, fullName, team } entry from the match lineups.
 * Checks longer (more specific) aliases first so "Mitchell Starc" beats "Mitchell".
 */
function resolvePlayerFromQuestion(question, teamA, teamB) {
  const q = String(question || '').toLowerCase();
  const players = getAllPlayersForMatch(teamA, teamB);
  const candidates = [];

  for (const player of players) {
    for (const alias of player.aliases) {
      candidates.push({ alias, player });
    }
  }
  candidates.sort((a, b) => b.alias.length - a.alias.length);

  for (const { alias, player } of candidates) {
    const re = new RegExp(`(?<![a-z0-9])${escapeRe(alias)}(?![a-z0-9])`, 'i');
    if (re.test(q)) {
      return player;
    }
  }
  return null;
}

function getAllKnownShortNames() {
  return Object.keys(FULL_NAME_MAP);
}

module.exports = {
  TEAM_LINEUPS,
  FULL_NAME_MAP,
  getLineup,
  getAllPlayersForMatch,
  resolvePlayerFromQuestion,
  getAllKnownShortNames,
};
