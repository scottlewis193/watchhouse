import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { preparePlayback, createPlaybackPlanCache, findReleases } from '../src/lib/server/streamer.js';
import { createPlaybackPersistence } from '../src/lib/server/playback-persistence.js';

const media = { type: 'movie', id: 1, title: 'Film', year: '2024' };
const settings = { usenetHost: 'fixture', maxConnections: 4 };
const archives = [{ subject: 'film.part1.rar', segments: [{ id: 'volume@fixture', number: 1, bytes: 1000 }] }];
const release = 'Film.2024.1080p.BluRay.x264-Saved';
const health = { has: async () => false, get: async () => null, reject: async () => {} };
const source = () => ({ randomAccess: true, complete: true, closed: false, failure: null, async close() { this.closed = true; } });

for (const fails of [false, true]) test(`saved successful archive ${fails ? 'falls back to search after fresh validation fails' : 'opens and validates before any search'}`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'archive-plan-selection-'));
  let saving;
  try {
    await createPlaybackPersistence(root).setPlan(media, settings, { archives, release, strategy: 'remux' });
    const persistence = createPlaybackPersistence(root), calls = [], opened = source();
    const job = { id: 'fixture', media, events: [] };
    await preparePlayback(job, settings, {
      persistence: { ...persistence, setPlan: (...args) => saving = persistence.setPlan(...args) },
      health, plans: createPlaybackPlanCache(), archivePlans: { get() { return null; }, delete() {} }, hints: null,
      progressive: async (job, _settings, saved) => {
        calls.push('open'); assert.deepEqual(saved, archives);
        Object.assign(job, { archiveSource: opened, progressiveArchive: true, file: { subject: 'film.mkv' }, strategy: 'remux', mode: 'direct' });
        return true;
      },
      preflight: async job => { calls.push(`validate:${job.release}`); if (fails && job.release === release) throw Object.assign(new Error('Opening timeline has a gap'), { code: 'INVALID_MEDIA_TIMELINE' }); return { close: async () => {} }; },
      search: async () => { calls.push('search'); return [{ title: 'Film.2024.1080p.BluRay.x264-Fallback', nzbUrl: 'https://fixture.invalid/nzb' }]; },
      load: async () => '<nzb><file subject="film.mkv"><segments><segment bytes="1000" number="1">video@fixture</segment></segments></file></nzb>',
      check: async () => Buffer.from('opening'), connectAhead: null, archiveCheck: null, archiveHeader: null,
      cache: async () => { throw new Error('Unexpected full download'); }
    });
    assert.deepEqual(calls, fails ? ['open', `validate:${release}`, 'search', 'validate:Film.2024.1080p.BluRay.x264-Fallback'] : ['open', `validate:${release}`]);
    assert.equal(job.status, 'ready');
    assert.equal(job.release, fails ? 'Film.2024.1080p.BluRay.x264-Fallback' : release);
    assert.equal(opened.closed, fails);
    if (!fails) assert.ok(job.events.some(event => event.activity === 'persistent-archive-plan-hit'));
  } finally {
    try { await saving; }
    finally { await rm(root, { recursive: true, force: true }); }
  }
});

for (const isArchive of [false, true]) test(`validated Usenet ${isArchive ? 'archive' : 'standalone file'} plays while its disk save is pending`, async () => {
  const job = { id: 'fixture', media, events: [] };
  let finishWrite, reportSaving;
  const write = new Promise(resolve => { finishWrite = resolve; });
  const saving = new Promise(resolve => { reportSaving = resolve; });
  const preparedSession = { sessionUrl: '/prepared' };
  const preparation = preparePlayback(job, settings, {
    persistence: {
      getPlan: async () => null,
      setPlan: async (_media, _settings, plan) => { reportSaving(plan); await write; }
    },
    plans: createPlaybackPlanCache(), health, hints: null,
    archivePlans: { get() { return null; }, delete() {} },
    search: async () => [{ title: release }],
    load: async () => `<nzb><file subject="film.${isArchive ? 'part1.rar' : 'mkv'}"><segments><segment bytes="1000" number="1">video@fixture</segment></segments></file></nzb>`,
    check: async () => Buffer.from('opening'),
    progressive: async candidate => {
      Object.assign(candidate, { archiveSource: source(), progressiveArchive: true, file: { subject: 'film.mkv' }, strategy: 'remux', mode: 'direct' });
      return true;
    },
    preflight: async candidate => {
      assert.equal(candidate.status, 'selecting');
      return preparedSession;
    },
    cache: async () => assert.fail('Must stream without downloading the release')
  });
  try {
    const plan = await Promise.race([saving, preparation.then(() => assert.fail('No validated source was saved'))]);
    assert.equal(plan.release, release);
    assert.equal(job.status, 'ready');
    assert.equal(job.preparedSession, preparedSession);
  } finally {
    finishWrite();
    await preparation;
  }
});

test('fresh playback ranks a previously inspected archive behind a playable standalone release without opening it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'known-archive-ranking-'));
  const archiveRelease = { title: 'Film.2024.2160p.BluRay.x264', nzbUrl: 'https://fixture.invalid/nzb/archive' };
  const standalone = { title: 'Film.2024.1080p.WEB-DL.x264', nzbUrl: 'https://fixture.invalid/nzb/video' };
  const sourceSettings = { ...settings, indexerUrl: 'https://fixture.invalid' };
  const calls = [];
  let writing;
  const prepare = async (job, persistence) => preparePlayback(job, sourceSettings, {
    persistence, plans: createPlaybackPlanCache(), archivePlans: { get() { return null; } }, hints: null, health,
    search: (settings, media, includeYear, options) => findReleases(settings, media, includeYear, {
      ...options,
      request: async () => ({ ok: true, text: async () => `<rss>${[archiveRelease, standalone].map(item =>
        `<item><title>${item.title}</title><enclosure url="${item.nzbUrl}" /></item>`).join('')}</rss>` })
    }),
    load: async release => {
      calls.push(release.title);
      const file = release.title === archiveRelease.title ? 'film.part1.rar' : 'film.mkv';
      return `<nzb><file subject="${file}"><segments><segment bytes="1000" number="1">opening@fixture</segment></segments></file></nzb>`;
    },
    check: async () => Buffer.from('opening'),
    progressive: async candidate => {
      assert.ok(candidate.manualRelease, 'The second play must not open the known archive');
      Object.assign(candidate, { archiveSource: source(), file: { subject: 'film.mkv' }, strategy: 'remux', mode: 'direct' });
      return true;
    },
    preflight: async () => ({ close: async () => {} })
  });
  try {
    const persistence = createPlaybackPersistence(root);
    await prepare({ id: 'learn', media, manualRelease: archiveRelease }, {
      ...persistence, setReleaseArchive: (...args) => writing = persistence.setReleaseArchive(...args)
    });
    await writing;
    assert.deepEqual(calls.splice(0), [archiveRelease.title]);
    const job = { id: 'rank', media };
    await prepare(job, { ...createPlaybackPersistence(root), setPlan: async () => {} });
    assert.equal(job.release, standalone.title);
    assert.deepEqual(calls, [standalone.title]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a saved upscale is reconsidered at the beginning but still reused for resume', async () => {
  const root = await mkdtemp(join(tmpdir(), 'saved-upscale-ranking-'));
  const upscale = 'Film.2024.2160p.AI.Upscale.x264';
  const standalone = 'Film.2024.1080p.WEB-DL.x264';
  try {
    const persistence = createPlaybackPersistence(root);
    await persistence.setPlan(media, settings, { archives, release: upscale, strategy: 'remux' });
    const calls = [];
    for (const selectionStart of [0, 30]) {
      const job = { id: `upscale-${selectionStart}`, media, selectionStart };
      await preparePlayback(job, settings, {
        persistence: { ...persistence, setPlan: async () => {} }, plans: createPlaybackPlanCache(),
        archivePlans: { get() { return null; } }, health, hints: null,
        search: async (_settings, _media, _year, { knownArchive }) => {
          calls.push('search');
          assert.equal(knownArchive({ title: upscale }), 'archive');
          return [{ title: standalone }];
        },
        load: async () => '<nzb><file subject="film.mkv"><segments><segment bytes="1000" number="1">video@fixture</segment></segments></file></nzb>',
        check: async () => Buffer.from('opening'),
        progressive: async candidate => {
          calls.push('open archive');
          Object.assign(candidate, { archiveSource: source(), file: { subject: 'film.mkv' }, strategy: 'remux', mode: 'direct' });
          return true;
        },
        preflight: async () => ({ close: async () => {} })
      });
      assert.equal(job.release, selectionStart ? upscale : standalone);
    }
    assert.deepEqual(calls, ['search', 'open archive']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a validated fallback archive survives restart for resume without another release search', async () => {
  const root = await mkdtemp(join(tmpdir(), 'archive-fallback-resume-'));
  let searches = 0;
  const starts = [];
  try {
    for (const start of [0, 30]) {
      const job = { id: `resume-${start}`, media, selectionStart: start, events: [] };
      const persistence = createPlaybackPersistence(root);
      let saving;
      await preparePlayback(job, settings, {
        persistence: { ...persistence, setPlan: (...args) => saving = persistence.setPlan(...args) }, plans: createPlaybackPlanCache(), health,
        archivePlans: { get() { return null; }, delete() {} }, hints: null,
        search: async () => { searches++; return [{ title: release }]; },
        load: async () => '<nzb><file subject="film.part1.rar"><segments><segment bytes="1000" number="1">volume@fixture</segment></segments></file></nzb>',
        progressive: async candidate => {
          Object.assign(candidate, { archiveSource: source(), progressiveArchive: true,
            file: { subject: 'film.mkv' }, strategy: 'remux', mode: 'direct' });
          return true;
        },
        preflight: async (_candidate, _settings, offset) => { starts.push(offset); return { start: offset }; },
        check: async () => Buffer.from('opening'), connectAhead: null, archiveCheck: null, archiveHeader: null,
        archive: async () => assert.fail('A working progressive source must not download the full archive'),
        cache: async () => assert.fail('A working progressive source must not download the full video')
      });
      assert.equal(job.status, 'ready');
      assert.equal(job.release, release);
      assert.equal(job.preparedSession.start, start);
      // Restart after the background save has finished.
      await saving;
    }
    assert.equal(searches, 1, 'resume must reopen the validated fallback rather than search again');
    assert.deepEqual(starts, [0, 30], 'the saved source must still pass fresh validation at the resumed position');
  } finally { await rm(root, { recursive: true, force: true }); }
});
