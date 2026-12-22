/**
 * 50-client WebSocket load & ordering check against any configurable server URL.
 *
 * Usage:
 *   node scripts/loadTestWs.js --url=ws://localhost:4000/ws --matchId=demo --clients=50 --balls=5
 *   or via env vars: WS_URL, MATCH_ID, CLIENTS, BALLS
 */
const WebSocket = require('ws');

function parseArgs(argv) {
  const opts = {};
  for (const arg of argv) {
    const m = arg.match(/^--([^=]+)=(.+)$/);
    if (m) opts[m[1]] = m[2];
  }
  return opts;
}

const args = parseArgs(process.argv.slice(2));
const wsUrlBase = (args.url || process.env.WS_URL || 'ws://localhost:4000/ws').replace(/\/$/, '');
const matchId = args.matchId || process.env.MATCH_ID || 'demo';
const numClients = Number(args.clients || process.env.CLIENTS || 50);
const targetBalls = Number(args.balls || process.env.BALLS || 5);
const timeoutMs = Number(args.timeoutMs || process.env.TIMEOUT_MS || 30_000);

function openClient(idx) {
  return new Promise((resolve, reject) => {
    const url = `${wsUrlBase}?matchId=${encodeURIComponent(matchId)}`;
    const ws = new WebSocket(url);
    const balls = [];
    const state = { idx, ws, balls, snapshotSeq: null };
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error(`client #${idx} open timeout`));
    }, 15_000);

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'snapshot' && msg.scoreboard) {
          state.snapshotSeq = Number(msg.scoreboard.lastSeq || 0);
        } else if (msg.type === 'ball') {
          balls.push({ seq: Number(msg.seq), receivedAt: Date.now() });
        }
      } catch {
        // ignore non-JSON frames
      }
    });

    ws.once('open', () => {
      clearTimeout(timer);
      resolve(state);
    });
    ws.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

(async () => {
  console.log(`Connecting ${numClients} clients to ${wsUrlBase}?matchId=${matchId} (waiting for ${targetBalls} live balls)...`);
  const connectStart = Date.now();
  const clients = await Promise.all(
    Array.from({ length: numClients }, (_, i) => openClient(i + 1))
  );
  console.log(`Connected: ${clients.length}/${numClients} in ${Date.now() - connectStart}ms`);

  try {
    const deadline = Date.now() + timeoutMs;

    // Wait for every client's initial snapshot so we measure strictly from the first ball
    // bowled AFTER all clients are connected (avoids false positives on the boundary ball).
    while (Date.now() < deadline && !clients.every((c) => c.snapshotSeq !== null)) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const maxSnapshotSeq = Math.max(...clients.map((c) => c.snapshotSeq ?? 0));
    const startSeq = maxSnapshotSeq + 1;
    const expectedSeqs = Array.from({ length: targetBalls }, (_, i) => startSeq + i);
    const endSeq = expectedSeqs[expectedSeqs.length - 1];

    while (
      Date.now() < deadline &&
      !clients.every((c) => c.balls.some((b) => b.seq >= endSeq))
    ) {
      await new Promise((r) => setTimeout(r, 100));
    }

    const refSeqs = expectedSeqs;
    if (!clients.some((c) => c.balls.some((b) => b.seq >= endSeq))) {
      const maxGot = Math.max(0, ...clients.flatMap((c) => c.balls.map((b) => b.seq)));
      throw new Error(`Timed out waiting for seq ${endSeq} (highest received: ${maxGot})`);
    }

    let missedCount = 0;
    let dupCount = 0;
    let orderErrors = 0;

    for (const c of clients) {
      const seen = new Set();
      let prev = -Infinity;
      for (const b of c.balls) {
        if (seen.has(b.seq)) dupCount += 1;
        seen.add(b.seq);
        if (b.seq < prev) orderErrors += 1;
        prev = b.seq;
      }
      for (const expectedSeq of refSeqs) {
        if (!seen.has(expectedSeq)) missedCount += 1;
      }
    }

    const spreads = refSeqs.map((seq) => {
      const times = clients
        .map((c) => c.balls.find((b) => b.seq === seq)?.receivedAt)
        .filter((t) => typeof t === 'number');
      return times.length > 0 ? Math.max(...times) - Math.min(...times) : 0;
    });
    const maxSpreadMs = Math.max(...spreads);
    const avgSpreadMs = Math.round(spreads.reduce((a, b) => a + b, 0) / spreads.length);

    console.log('--- Load Test Report ---');
    console.log(`URL:            ${wsUrlBase}?matchId=${matchId}`);
    console.log(`Clients:        ${clients.length}/${numClients}`);
    console.log(`After snapshot: #${maxSnapshotSeq} (checked next ${targetBalls} balls)`);
    console.log(`Ball sequences: [${refSeqs.join(', ')}]`);
    console.log(`Missed balls:   ${missedCount}`);
    console.log(`Duplicate balls:${dupCount}`);
    console.log(`Order errors:   ${orderErrors}`);
    console.log(`Delivery spread: avg=${avgSpreadMs}ms max=${maxSpreadMs}ms`);

    if (missedCount > 0 || dupCount > 0 || orderErrors > 0) {
      process.exitCode = 1;
    }
  } finally {
    for (const c of clients) {
      try { c.ws.close(); } catch {}
    }
  }
})().catch((err) => {
  console.error('LOAD_TEST_FAILED:', err.message);
  process.exit(1);
});
