const path = require('path');
const http = require('http');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const express = require('express');
const cors = require('cors');
const authRouter = require('./routes/auth');
const matchesRouter = require('./routes/matches');
const predictionsRouter = require('./routes/predictions');
const chatRouter = require('./routes/chat');
const askRouter = require('./routes/ask');
const { attachWsHub, closeWsHub } = require('./ws/hub');
const { startDemoSimulator, stopDemoSimulator } = require('./services/ballSimulator');
const { pool } = require('./db');

const app = express();
const PORT = process.env.PORT || 4000;

const allowedOrigins = (process.env.CORS_ORIGIN || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

app.use(
  cors({
    origin: allowedOrigins.length > 0 ? allowedOrigins : true,
    credentials: true,
  })
);
app.use(express.json({ limit: '100kb' }));

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok' });
});

app.use('/api/auth', authRouter);
app.use('/api/matches', matchesRouter);
app.use('/api/matches/:id', predictionsRouter);
app.use('/api/matches/:id', chatRouter);
app.use('/api/matches/:id', askRouter);

app.use((err, req, res, _next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON body' });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Request body too large' });
  }
  console.error('Unhandled error:', err.message);
  return res.status(500).json({ error: 'Internal server error' });
});

if (require.main === module) {
  const server = http.createServer(app);
  attachWsHub(server);

  server.listen(PORT, () => {
    console.log(`Server listening on http://localhost:${PORT}`);
    if (process.env.DISABLE_SIMULATOR !== 'true') {
      startDemoSimulator();
    }
  });

  const shutdown = () => {
    stopDemoSimulator();
    closeWsHub();
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    server.close(() => {
      pool.end().finally(() => process.exit(0));
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = app;
