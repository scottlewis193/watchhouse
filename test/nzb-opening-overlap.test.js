import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNntpServer } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = await mkdtemp(join(tmpdir(), 'opening-nzb-'));
process.env.WATCHHOUSE_PLAYBACK_CACHE_ROOT = root;
const { createPlaybackPlanCache, preparePlayback } = await import('../src/lib/server/streamer.js');
// The production byte cache persists validated articles off the playback path.
test.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));

const payload = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4]);
const encoded = Array.from(payload, byte => (byte + 42) % 256).map(byte =>
  [0, 10, 13, 61].includes(byte) ? `=${String.fromCharCode((byte + 64) % 256)}` : String.fromCharCode(byte)).join('');
const segments = (kind, count) => Array.from({ length: count }, (_, i) => `<segment number="${i + 1}">${kind}-${i + 1}@fixture</segment>`).join('');
const file = (kind, count) => `<file subject="${kind}.mkv"><segments>${segments(kind, count)}</segments></file>`;
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

for (const variant of ['confirmed', 'different file', 'invalid early body']) test(`NZB opening overlap: ${variant}`, { timeout: 5000 }, async () => {
  const counts = new Map(), beforeEnd = new Set(), sockets = new Set();
  let finish, ended = false, nzbRequests = 0;
  const finishedNzB = new Promise(resolve => { finish = resolve; });
  const provider = createNntpServer(socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.write('200 fixture\r\n');
    socket.setEncoding('latin1');
    let input = '';
    socket.on('data', data => {
      input += data;
      for (let end; (end = input.indexOf('\r\n')) !== -1;) {
        const command = input.slice(0, end);
        input = input.slice(end + 2);
        if (command.startsWith('AUTHINFO USER ')) socket.write('381 fixture\r\n');
        else if (command.startsWith('AUTHINFO PASS ')) socket.write('281 fixture\r\n');
        else if (command.startsWith('BODY ')) {
          const [id, kind, article] = /<(opening|winner)-(\d+)@fixture>/.exec(command).slice(0, 3);
          const index = Number(article), count = kind === 'opening' ? 12 : 16;
          counts.set(id, (counts.get(id) || 0) + 1);
          if (!ended) beforeEnd.add(id);
          const invalid = variant === 'invalid early body' && kind === 'opening' && index === 1 && counts.get(id) === 1;
          const begin = (index - 1) * payload.length + 1;
          socket.write(`222 fixture\r\n=ybegin size=${count * payload.length} name=${kind}.mkv\r\n`
            + `=ypart begin=${begin} end=${index * payload.length}\r\n${encoded}\r\n=yend size=${invalid ? 1 : payload.length}\r\n.\r\n`, 'latin1');
          if (beforeEnd.size === 2) finish();
        } else if (command === 'QUIT') socket.end();
      }
    });
  });
  const indexer = createHttpServer(async (_req, res) => {
    nzbRequests++;
    res.write(`<nzb>${file('opening', 12)}`);
    await finishedNzB;
    ended = true;
    res.end(`${variant === 'different file' ? file('winner', 16) : ''}</nzb>`);
  });
  await Promise.all([listen(provider), listen(indexer)]);
  const timer = setTimeout(finish, 1000);
  try {
    const job = { media: { type: 'movie', id: 99381, title: 'Fixture', year: 2020 }, events: [], diagnosticsEnabled: true, status: 'selecting' };
    await preparePlayback(job, { playbackDiagnostics: true, maxConnections: 2,
      usenetHost: '127.0.0.1', usenetPort: provider.address().port, usenetUser: 'fixture', usenetPass: 'fixture' }, {
      search: async () => [{ title: 'Fixture.2020.1080p.BluRay.REMUX.AVC', nzbUrl: `http://127.0.0.1:${indexer.address().port}/nzb` }],
      preflight: async () => ({}), plans: createPlaybackPlanCache(), health: { has: async () => false }
    });
    assert.equal(job.status, 'ready');
    assert.equal(nzbRequests, 1);
    assert.deepEqual([...beforeEnd].sort(), ['<opening-1@fixture>', '<opening-2@fixture>']);
    const ready = job.events.find(event => event.activity === 'ready');
    if (variant === 'different file') {
      assert.equal(job.file.subject, 'winner.mkv');
      assert.equal(counts.get('<winner-1@fixture>'), 1);
      assert.equal(ready.openingArticlesReused, undefined);
    } else {
      assert.equal(job.file.subject, 'opening.mkv');
      assert.equal(counts.get('<opening-1@fixture>'), variant === 'confirmed' ? 1 : 2);
      assert.equal(counts.get('<opening-2@fixture>'), 1);
      assert.ok(ready.openingArticlesReused > 0);
    }
  } finally {
    clearTimeout(timer); finish();
    for (const socket of sockets) socket.destroy();
    indexer.closeAllConnections();
    await Promise.all([provider, indexer].map(server => new Promise(resolve => server.close(resolve))));
  }
});
