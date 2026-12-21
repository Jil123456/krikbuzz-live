const fs = require('fs');
const path = require('path');
const { pool } = require('./index');

async function initDatabase() {
  if (!process.env.DATABASE_URL) {
    throw new Error(
      'DATABASE_URL is not set. Add your PostgreSQL connection string to server/.env and try again.'
    );
  }

  const schemaPath = path.join(__dirname, 'schema.sql');
  const schemaSql = fs.readFileSync(schemaPath, 'utf8');

  console.log('Applying schema from src/db/schema.sql...');
  await pool.query(schemaSql);

  console.log('Seeding default demo match (id: "demo")...');
  await pool.query(
    `INSERT INTO matches (id, title, team_a, team_b, status, overs_limit, current_innings, batting_team, bowling_team)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (id) DO NOTHING`,
    ['demo', 'IND vs AUS · Demo T20', 'IND', 'AUS', 'live', 20, 1, 'IND', 'AUS']
  );

  console.log('Database initialized successfully.');
}

initDatabase()
  .catch((err) => {
    console.error('Database initialization failed:', err.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
