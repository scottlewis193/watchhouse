import test from 'node:test';
import assert from 'node:assert/strict';
import { catalogueAlternativeTitles, findReleases } from '../src/lib/server/streamer.js';
import { rankReleases, releaseQuality, releaseSizeTier } from '../media.js';
const media = { type: 'tv', title: 'Silo', season: 1, episode: 1 };
const settings = { indexerUrl: 'https://indexer.example', indexerKey: 'test' };
const xml = (start, count, total) => `<rss><newznab:response offset="${start}" total="${total}" />${Array.from({length:count}, (_, i) => `<item><title>Silo.S01E01.1080p.H264.Release${start+i}</title><enclosure url="https://indexer.example/nzb/${start+i}" /></item>`).join('')}</rss>`;

test('movie searches reject title words in release groups, other films and bonus features', async () => {
  const correct = 'Inception.2010.1080p.BluRay.x264-GROUP';
  const titles = [
    'How to Train Your Dragon.2010.Ger.Eng.DL.AC3.1080p.BluRay.x264-iNCEPTiON',
    'Alice.In.Wonderland.2010.Ger.Eng.AC3.DL.BDRip.x264-iNCEPTiON',
    'Inception.The.Cobol.Job.2010.1080p.BDRip.x264.AC3-ViSiON',
    'Inception.2010.Special.Features.1080p.BluRay.REMUX',
    correct
  ];
  const request = async () => ({ ok: true, text: async () => `<rss>${titles.map((title, i) => `<item><title>${title}</title><enclosure url="https://indexer.example/nzb/${i}" /></item>`).join('')}</rss>` });
  for (const manualReleaseSelection of [false, true]) {
    const releases = await findReleases({ ...settings, manualReleaseSelection }, { type: 'movie', title: 'Inception', year: '2010' }, true, { request });
    assert.deepEqual(releases.map(release => release.title), [correct]);
  }
});

test('a sparse movie endpoint does not hide better releases available through general search', async () => {
  const camera = 'Arrival.2016.HDCAM.x264.AC3-GROUP';
  const healthy = 'Arrival.2016.2160p.WEB-DL.H265-GROUP';
  for (const genericFails of [false, true]) {
    const releases = await findReleases({ ...settings, playbackQuality: 'quality' },
      { type: 'movie', title: 'Arrival', year: '2016' }, true, {
        request: async url => {
          const generic = url.searchParams.get('t') === 'search';
          if (generic && genericFails) throw new Error('Generic endpoint unavailable');
          const title = generic ? healthy : camera;
          return new Response(`<rss><item><title>${title}</title><enclosure url="https://indexer.example/${generic ? 'web' : 'cam'}"/></item></rss>`);
        }
      });
    assert.deepEqual(releases.map(release => release.title), genericFails ? [camera] : [healthy, camera]);
  }
});

test('movie search merges dated and title-only results even when both return releases', async () => {
  const movie = { type: 'movie', title: 'The Secret Life of Pets', year: '2016' };
  const cam = ['cam', 'The.Secret.Life.of.Pets.2016.720p.HDTS.x264-GROUP'];
  const otherCam = ['other-cam', 'The.Secret.Life.of.Pets.2016.720p.HDCAM.x264-OTHER'];
  const disc = ['disc', 'The.Secret.Life.of.Pets.2016.1080p.BluRay.x264-GROUP'];
  const web = ['web', 'The.Secret.Life.of.Pets.1080p.WEB-DL.H264-GROUP'];
  const sequel = ['sequel', 'The.Secret.Life.of.Pets.2.2019.1080p.BluRay.x264-GROUP'];
  const differentYear = ['different-year', 'The.Secret.Life.of.Pets.EXTENDED.2024.1080p.BluRay.x264-GROUP'];

  for (const manualReleaseSelection of [false, true]) {
    for (const titleOnlyFails of [false, true]) {
      const releases = await findReleases({ ...settings, manualReleaseSelection }, movie, true, {
        request: async url => {
          const dated = url.searchParams.get('q').endsWith(' 2016');
          if (!dated && titleOnlyFails) return new Response(null, { status: 503 });
          const entries = dated ? [cam, otherCam] : [cam, disc, web, sequel, differentYear];
          return new Response(`<rss>${entries.map(([id, title]) =>
            `<item><title>${title}</title><enclosure url="https://indexer.example/nzb/${id}" /></item>`).join('')}</rss>`);
        }
      });
      const expected = titleOnlyFails ? [cam, otherCam] : [disc, web, cam, otherCam];
      assert.deepEqual(releases.map(release => release.title).sort(), expected.map(([, title]) => title).sort());
    }
  }
});

test('episode search rejects a different series year without confusing episode air years', async () => {
  const titles = [
    'The.Office.2001.S03E01.Christmas.Special.Part.1.1080p.H264',
    'The.Office.2005.S03E01.Gay.Witch.Hunt.1080p.H264',
    'The.Office.S03E01.2006.1080p.H264',
    'The.Office.S03E01.Gay.Witch.Hunt.1080p.H264'
  ];
  const request = async () => new Response(`<rss>${titles.map((title, index) =>
    `<item><title>${title}</title><enclosure url="https://indexer.example/${index}"/></item>`).join('')}</rss>`);
  for (const manualReleaseSelection of [false, true]) {
    const releases = await findReleases({ ...settings, manualReleaseSelection },
      { type: 'tv', title: 'The Office', year: '2005', season: 3, episode: 1 }, true, { request });
    assert.deepEqual(new Set(releases.map(release => release.title)), new Set(titles.slice(1)));
  }
});

test('title boundaries retain uploader prefixes, editions, numeric titles and catalogue aliases', () => {
  for (const [title, release, extra = {}] of [
    ['Inception', '[Uploader] Inception.2010.1080p.BluRay.x264-GROUP'],
    ['Inception', 'Inception.EXTENDED.2010.1080p.BluRay.x264-GROUP'],
    ['Inception', 'Inception.mkv'],
    ['2001: A Space Odyssey', '2001.A.Space.Odyssey.1968.1080p.BluRay'],
    ['Blade Runner 2049', 'Blade.Runner.2049.2017.1080p.BluRay'],
    ['Amélie', 'Amelie.2001.1080p.BluRay'],
    ['千と千尋の神隠し', '千と千尋の神隠し.2001.1080p.BluRay'],
    ['The Original Title', 'The.International.Title.2024.1080p.WEB-DL', { alternativeTitles: ['The International Title'] }]
  ]) {
    const candidate = { title: release };
    assert.deepEqual(rankReleases([candidate], { type: 'movie', title, ...extra }), [candidate], release);
  }
  assert.deepEqual(rankReleases([{ title: 'The.Matrix.Reloaded.2003.1080p' }], { type: 'movie', title: 'The Matrix' }), []);
  assert.deepEqual(rankReleases([{ title: 'Another.Show.Reacher.S02E03.1080p' }], { type: 'tv', title: 'Reacher', season: 2, episode: 3 }), []);
});
test('Silo episode search reports an indexer account error instead of no releases', async () => {
  let calls = 0;
  await assert.rejects(findReleases(settings, { ...media, episode: 2 }, true, {
    request: async () => {
      calls++;
      return { ok: true, text: async () => '<?xml version="1.0"?><error code="106" description="Account Flagged - Logon To View Reason"/>' };
    }
  }), /Indexer error 106: Account Flagged - Logon To View Reason/);
  assert.equal(calls, 1);
});
test('automatic search orders target resolution before lower fallbacks while manual search shows every release', async () => {
  const titles = ['Silo.S01E01.720p.H264', 'Silo.S01E01.1080p.H264', 'Silo.S01E01.2160p.HEVC'];
  const request = async () => ({ ok: true, text: async () => `<rss><newznab:response offset="0" total="3" />${titles.map((title, i) => `<item><title>${title}</title><enclosure url="https://indexer.example/nzb/${i}" /></item>`).join('')}</rss>` });
  const target = await findReleases({ ...settings, targetResolution: '2160p' }, media, true, { request });
  assert.deepEqual(target.map(release => release.title), [...titles].reverse());
  const capped = await findReleases({ ...settings, targetResolution: '1080p' }, media, true, { request });
  assert.deepEqual(capped.map(release => release.title), titles.slice(0, 2).reverse());
  const manual = await findReleases({ ...settings, playbackQuality: 'quality', targetResolution: '720p', manualReleaseSelection: true }, media, true, { request });
  assert.deepEqual(manual.map(release => release.title), [...titles].reverse());
});

test('automatic presets rank size fallbacks without hiding manual choices', async () => {
  const movie = { type: 'movie', title: 'Film', year: '2024', durationHint: 3600 };
  const sizes = [7, 5, 3, 0, 1];
  const titles = sizes.map(size => `Film.2024.1080p.WEB-DL.H264.Release${size}`);
  const request = async () => new Response(`<rss>${titles.map((title, index) =>
    `<item><title>${title}</title><enclosure url="https://indexer.example/${index}" length="${sizes[index] * 1024 ** 3}"/></item>`).join('')}</rss>`);
  for (const [playbackQuality, order] of [
    ['fast', [4, 3, 0, 1, 2]],
    ['balanced', [2, 4, 3, 0, 1]],
    ['quality', [0, 1, 2, 3, 4]]
  ]) {
    const automatic = await findReleases({ ...settings, playbackQuality }, movie, true, { request });
    assert.deepEqual(automatic.map(release => release.title), order.map(index => titles[index]));
    const manual = await findReleases({ ...settings, playbackQuality, manualReleaseSelection: true }, movie, true, { request });
    assert.deepEqual(manual.map(release => release.title), titles);
  }
});

test('size deferral scales with runtime, includes the exact cap, and treats invalid sizes as unknown', () => {
  const large = { title: 'Silo.S01E01.2160p.H264', size: 4 * 1024 ** 3 };
  const small = { title: 'Silo.S01E01.1080p.H264', size: 1024 ** 3 };
  const unknown = { title: 'Silo.S01E01.2160p.HEVC', size: 0 };
  const preferences = { playbackQuality: 'fast', targetResolution: '2160p' };
  for (const [selection, expected] of [
    [{ ...media, durationHint: 1800 }, [small, unknown, large]],
    [{ ...media, durationHint: 7200 }, [large, small, unknown]],
    [{ ...media, durationHint: '7200' }, [large, small, unknown]],
    [{ ...media, durationHint: 0 }, [small, unknown, large]],
    [{ ...media, durationHint: -1 }, [small, unknown, large]],
    [{ ...media, durationHint: Infinity }, [small, unknown, large]],
    [{ ...media, type: 'movie', durationHint: NaN }, [large, small, unknown]]
  ]) {
    assert.deepEqual(rankReleases([large, unknown, small], selection, preferences), expected);
  }
  for (const size of [undefined, 0, -1, NaN, Infinity]) {
    const invalid = { ...large, size };
    assert.deepEqual(rankReleases([invalid, small], media, preferences), [small, invalid]);
  }
});

test('Best ranks known output resolution before source and size, with requested resolution as a ceiling', () => {
  const movie = { type: 'movie', title: 'Film', durationHint: 7200 };
  const fullHd = { title: 'Film.1080p.BluRay.REMUX.H264', size: 8 * 1024 ** 3 };
  const uhd = { title: 'Film.2160p.WEB-DL.HEVC', size: 20 * 1024 ** 3 };
  const unknown = { title: 'Film.BluRay.REMUX.H264', size: 40 * 1024 ** 3 };
  const downscale = { title: 'Film.1080p.UHD.BluRay.x265', size: 12 * 1024 ** 3 };
  const preferences = { playbackQuality: 'quality' };
  assert.deepEqual(rankReleases([unknown, fullHd, downscale, uhd], movie, preferences), [uhd, fullHd, downscale, unknown]);
  assert.deepEqual(rankReleases([unknown, fullHd, uhd], movie, { ...preferences, targetResolution: '1080p' }), [fullHd, unknown]);
  assert.deepEqual(rankReleases([unknown, fullHd, uhd], movie, { ...preferences, targetResolution: '2160p' }), [uhd, fullHd, unknown]);
});

test('Best prefers source provenance then adequate bitrate, without rewarding unlimited size', () => {
  const movie = { type: 'movie', title: 'Film', durationHint: 3600 };
  const remux = { title: 'Film.2160p.BluRay.REMUX.HEVC', size: 50e9 };
  const bluray = { title: 'Film.2160p.BluRay.HEVC', size: 8e9 };
  const low = { title: 'Film.2160p.WEB-DL.HEVC.Tiny', size: 1e9 };
  const preferred = { title: 'Film.2160p.WEB-DL.HEVC.Normal', size: 8e9 };
  const larger = { title: 'Film.2160p.WEB-DL.HEVC.Larger', size: 16e9 };
  const high = { title: 'Film.2160p.WEB-DL.HEVC.Huge', size: 80e9 };
  const unknown = { title: 'Film.2160p.WEB-DL.HEVC.Unknown' };
  const webrip = { title: 'Film.2160p.WEBRip.HEVC', size: 8e9 };
  const releases = [low, preferred, larger, high, unknown, webrip, bluray, remux];
  assert.deepEqual(rankReleases(releases, movie, { playbackQuality: 'quality' }),
    [remux, bluray, preferred, larger, unknown, high, low, webrip]);
  assert.deepEqual(rankReleases([larger, preferred], movie, { playbackQuality: 'quality' }), [larger, preferred]);
  assert.deepEqual(rankReleases(releases, movie, { playbackQuality: 'quality', manualReleaseSelection: true }),
    [remux, bluray, preferred, larger, unknown, high, low, webrip]);
});

test('Best judges efficient codecs by their own bitrate bands, not a blanket file-size cap', () => {
  const movie = { type: 'movie', title: 'Film', durationHint: 3600 };
  const avc = { title: 'Film.2160p.WEB-DL.H264', size: 3.6e9 };
  const hevc = { title: 'Film.2160p.WEB-DL.H265', size: 3.6e9 };
  const av1 = { title: 'Film.2160p.WEB-DL.AV1', size: 2.7e9 };
  const adequateAvc = { ...avc, size: 9e9 };
  assert.equal(releaseQuality(avc, movie).bitrateTier, 'low');
  assert.equal(releaseQuality(hevc, movie).bitrateTier, 'preferred');
  assert.equal(releaseQuality(av1, movie).bitrateTier, 'preferred');
  assert.deepEqual(rankReleases([avc, hevc, av1], movie, { playbackQuality: 'quality' }), [hevc, av1, avc]);
  assert.deepEqual(rankReleases([adequateAvc, hevc], movie, { playbackQuality: 'quality' }), [adequateAvc, hevc]);
  assert.equal(releaseSizeTier(adequateAvc, movie, { playbackQuality: 'quality' }), 0);
});

test('quality summaries expose estimated total bitrate, title provenance and low-bitrate warnings', () => {
  const movie = { type: 'movie', title: 'Film', durationHint: 7200 };
  const release = { title: 'Film.2160p.WEB-DL.x265', size: 9e9 };
  assert.deepEqual(releaseQuality(release, movie), {
    codec: 'HEVC', source: 'WEB-DL', bitrateMbps: 10, bitrateEstimated: true, bitrateTier: 'preferred',
    summary: '2160p · WEB-DL · HEVC · ~10.0 Mbps total (estimate from size and runtime)'
  });
  const low = releaseQuality({ ...release, size: 9e8 }, movie);
  assert.equal(low.bitrateMbps, 1);
  assert.equal(low.bitrateTier, 'low');
  assert.match(low.summary, /Low estimated bitrate.*may be heavily compressed/);
  assert.doesNotMatch(low.summary, /video bitrate|measured quality/i);
  for (const [tag, source] of [
    ['Blu-ray.REMUX', 'REMUX'], ['BDRip', 'Blu-ray'], ['WEB_DL', 'WEB-DL'],
    ['WEBRip', 'WEBRip'], ['HDTV', 'HDTV'], ['DVDRip', 'DVD'], ['CAM.BluRay', 'CAM']
  ]) {
    assert.equal(releaseQuality({ title: `Film.1080p.${tag}.H.264` }, movie).source, source);
  }
});

test('quality metadata and ranking retain unknown sizes and label fallback runtime estimates', () => {
  const movie = { type: 'movie', title: 'Film' };
  const release = { title: 'Film.2160p.WEB-DL.HEVC', size: 9e9 };
  for (const durationHint of [undefined, 0, -1, NaN, Infinity]) {
    const quality = releaseQuality(release, { ...movie, durationHint });
    assert.equal(quality.bitrateMbps, 10);
    assert.equal(quality.bitrateEstimated, true);
    assert.match(quality.summary, /runtime estimate/);
  }
  assert.equal(releaseQuality({ ...release, size: 3.375e9 }, { type: 'tv' }).bitrateMbps, 10);
  assert.doesNotMatch(releaseQuality(release, { ...movie, durationHint: '7200' }).summary, /runtime estimate/);
  const low = { ...release, size: 9e8 };
  for (const size of [undefined, 0, -1, NaN, Infinity]) {
    const unknown = { ...release, size };
    const quality = releaseQuality(unknown, movie);
    assert.equal(quality.bitrateMbps, null);
    assert.equal(quality.bitrateEstimated, false);
    assert.equal(quality.bitrateTier, 'unknown');
    assert.match(quality.summary, /Total bitrate unknown/);
    assert.deepEqual(rankReleases([low, unknown, release], movie, { playbackQuality: 'quality' }), [release, unknown, low]);
  }
  const unknown = releaseQuality({ title: 'Film', size: 9e9 }, movie);
  assert.equal(unknown.codec, 'Unknown');
  assert.equal(unknown.source, 'Unknown');
  assert.equal(unknown.bitrateTier, 'unknown');
  assert.match(unknown.summary, /Resolution unknown.*Source unknown.*Codec unknown/);
});

test('quality bitrate bands include exact boundaries across resolutions and codecs', () => {
  const movie = { type: 'movie', title: 'Film', durationHint: 3600 };
  for (const [resolution, codec, minimum, maximum] of [
    [2160, 'H264', 15, 100], [2160, 'HEVC', 8, 100], [2160, 'AV1', 6, 100],
    [1080, 'H264', 5, 40], [1080, 'HEVC', 3, 40], [1080, 'AV1', 2.5, 40],
    [720, 'H264', 2.5, 20], [720, 'HEVC', 1.5, 20], [720, 'AV1', 1.2, 20]
  ]) {
    const candidate = { title: `Film.${resolution}p.WEB-DL.${codec}` };
    for (const [mbps, expected] of [[minimum - 0.1, 'low'], [minimum, 'preferred'], [maximum, 'preferred'], [maximum + 1, 'high']]) {
      assert.equal(releaseQuality({ ...candidate, size: mbps * 450_000_000 }, movie).bitrateTier, expected,
        `${resolution}p ${codec} at ${mbps} Mbps`);
    }
  }
});

test('Best retains English, SDR and title filtering for automatic and manual choices', () => {
  const movie = { type: 'movie', title: 'Film', durationHint: 7200 };
  const valid = { title: 'Film.2160p.WEB-DL.English.HEVC', size: 9e9 };
  const releases = [
    { ...valid, title: 'Another.Film.2160p.WEB-DL.English.HEVC' },
    { ...valid, title: 'Film.2160p.WEB-DL.French.HEVC' },
    { ...valid, title: 'Film.2160p.WEB-DL.English.HDR10.HEVC' },
    { ...valid, title: 'Film.2160p.WEB-DL.English.DV.HEVC' },
    valid
  ];
  for (const manualReleaseSelection of [false, true]) {
    assert.deepEqual(rankReleases(releases, movie, { playbackQuality: 'quality', manualReleaseSelection }), [valid]);
  }
});

test('automatic and manual searches omit HDR releases that need CPU tone mapping', async () => {
  const titles = ['Silo.S01E01.2160p.HDR10.HEVC', 'Silo.S01E01.2160p.SDR.HEVC', 'Silo.S01E01.1080p.H264'];
  const request = async () => ({ ok: true, text: async () => `<rss><newznab:response offset="0" total="3" />${titles.map((title, i) => `<item><title>${title}</title><enclosure url="https://indexer.example/nzb/${i}" /></item>`).join('')}</rss>` });
  for (const manualReleaseSelection of [false, true]) {
    const releases = await findReleases({ ...settings, targetResolution: '2160p', manualReleaseSelection }, media, true, { request });
    assert.deepEqual(new Set(releases.map(release => release.title)), new Set([titles[1], titles[2]]));
  }
});
test('manual anime search offers unverified audio while automatic search remains English-only', async () => {
  const anime = { type: 'tv', title: 'Attack on Titan', season: 1, episode: 17 };
  const titles = [
    'Attack.on.Titan.S01E17.1080p.Blu-ray.Dual-Audio.x265',
    'Attack.on.Titan.2013-S01E17.17-Female.Titan.The.57th.Exterior.Scouting.Mission.Part.1.1080p.BluRay.x265.ImE',
    'Attack.on.Titan.S01E17.1080p.WEB-DL.MULTi.VO.VFF',
    'Attack.on.Titan.S01E17.Sub.1080p.WEB-DL'
  ];
  const request = async () => ({ ok: true, text: async () => `<rss><newznab:response offset="0" total="4" />${titles.map((title, i) => `<item><title>${title}</title><category>TV &gt; Anime</category><enclosure url="https://indexer.example/nzb/${i}" /></item>`).join('')}</rss>` });
  const automatic = await findReleases(settings, anime, true, { request });
  assert.deepEqual(automatic.map(release => release.title), [titles[0]]);
  const manual = await findReleases({ ...settings, manualReleaseSelection: true }, anime, true, { request, allowUnverifiedAnimeAudio: true });
  assert.deepEqual(manual.map(release => release.title), [titles[0], titles[1]]);
  const automaticFallback = await findReleases(settings, anime, true, { request, allowUnverifiedAnimeAudio: true });
  assert.deepEqual(automaticFallback.map(release => release.title), [titles[0], titles[1]]);
});
test('falls back to general indexer search when movie search returns no releases', async () => {
  const queries = [];
  const releases = await findReleases(settings, { id: 671, type: 'movie', title: "Harry Potter and the Philosopher's Stone", year: '2001' }, true, {
    request: async url => {
      const mode = url.searchParams.get('t');
      const query = url.searchParams.get('q');
      queries.push([mode, query]);
      const item = mode === 'search' && query === 'Harry Potter and the Philosophers Stone 2001'
        ? '<item><title>Harry.Potter.and.the.Philosophers.Stone.2001.1080p.WEB-DL</title><enclosure url="https://indexer.example/nzb/movie" /></item>'
        : '';
      return { ok: true, text: async () => `<rss><newznab:response offset="0" total="${item ? 1 : 0}" />${item}</rss>` };
    }
  });
  assert.ok(queries.some(([mode, query]) => mode === 'search' && query === 'Harry Potter and the Philosophers Stone 2001'));
  assert.deepEqual(releases.map(release => release.title), ['Harry.Potter.and.the.Philosophers.Stone.2001.1080p.WEB-DL']);
});
test('finds Sorcerer’s Stone releases when the selected film uses the Philosopher’s Stone title', async () => {
  const queries = [];
  const releases = await findReleases(settings, { type: 'movie', title: "Harry Potter and the Philosopher's Stone", year: '2001' }, true, {
    request: async url => {
      const query = url.searchParams.get('q');
      queries.push(query);
      const item = /Sorcerers Stone/.test(query)
        ? '<item><title>Harry.Potter.and.the.Sorcerers.Stone.2001.1080p.BluRay</title><enclosure url="https://indexer.example/nzb/stone" /></item>'
        : '';
      return { ok: true, text: async () => `<rss><newznab:response offset="0" total="${item ? 1 : 0}" />${item}</rss>` };
    }
  });
  assert.ok(queries.some(query => /Sorcerers Stone/.test(query)), `Missing alternate-title query: ${queries.join(', ')}`);
  assert.deepEqual(releases.map(release => release.title), ['Harry.Potter.and.the.Sorcerers.Stone.2001.1080p.BluRay']);
});
test('searches catalogue alternative titles and accepts their release names', async () => {
  const movie = { id: 42, type: 'movie', title: 'The Original Title', year: '2024' };
  const queried = [];
  const releases = await findReleases({ ...settings, tmdbToken: 'test' }, movie, true, {
    alternativeTitles: async () => ['The International Title'],
    request: async url => {
      const query = url.searchParams.get('q');
      queried.push([url.searchParams.get('t'), query]);
      const item = query.startsWith('The International Title')
        ? '<item><title>The.International.Title.2024.1080p.WEB-DL</title><enclosure url="https://indexer.example/nzb/alternate" /></item>'
        : '';
      return { ok: true, text: async () => `<rss><newznab:response offset="0" total="${item ? 1 : 0}" />${item}</rss>` };
    }
  });
  assert.deepEqual(queried, [
    ['movie', 'The Original Title 2024'],
    ['movie', 'The Original Title'],
    ['search', 'The Original Title 2024'],
    ['search', 'The Original Title'],
    ['movie', 'The International Title 2024'],
    ['movie', 'The International Title']
  ]);
  assert.deepEqual(releases.map(release => release.title), ['The.International.Title.2024.1080p.WEB-DL']);
});
test('reads movie and series alternative titles from their catalogue endpoints', async () => {
  const configured = { tmdbToken: 'test' };
  const movie = await catalogueAlternativeTitles(configured, { id: 42, type: 'movie' }, {
    request: async (_settings, path) => {
      assert.equal(path, 'movie/42/alternative_titles');
      return { titles: [{ iso_3166_1: 'FR', title: 'Le Film' }, { iso_3166_1: 'US', title: 'The Film' }] };
    }
  });
  const series = await catalogueAlternativeTitles(configured, { id: 7, type: 'tv' }, {
    request: async (_settings, path) => {
      assert.equal(path, 'tv/7/alternative_titles');
      return { results: [{ iso_3166_1: 'GB', title: 'The Show' }] };
    }
  });
  assert.deepEqual(movie, ['The Film', 'Le Film']);
  assert.deepEqual(series, ['The Show']);
});
test('searches a series alternative name with the selected episode', async () => {
  const queries = [];
  const releases = await findReleases({ ...settings, tmdbToken: 'test' }, { id: 7, type: 'tv', title: 'Original Series', season: 2, episode: 3 }, true, {
    alternativeTitles: async () => ['Other Series'],
    request: async url => {
      queries.push([url.searchParams.get('q'), url.searchParams.get('season'), url.searchParams.get('ep')]);
      const item = url.searchParams.get('q') === 'Other Series'
        ? '<item><title>Other.Series.S02E03.1080p.WEB-DL</title><enclosure url="https://indexer.example/nzb/series" /></item>'
        : '';
      return { ok: true, text: async () => `<rss><newznab:response offset="0" total="${item ? 1 : 0}" />${item}</rss>` };
    }
  });
  assert.deepEqual(queries, [
    ['Original Series', '2', '3'],
    ['Original Series S02E03', null, null],
    ['Other Series', '2', '3'],
    ['Other Series S02E03', null, null]
  ]);
  assert.deepEqual(releases.map(release => release.title), ['Other.Series.S02E03.1080p.WEB-DL']);
});

test('widens an episode search when TV search finds only one eligible release', async () => {
  const queries = [];
  const releases = await findReleases(settings, { type: 'tv', title: 'Attack on Titan', season: 1, episode: 17 }, true, {
    request: async url => {
      const mode = url.searchParams.get('t'), query = url.searchParams.get('q');
      queries.push([mode, query, url.searchParams.get('season'), url.searchParams.get('ep')]);
      const title = mode === 'tvsearch'
        ? 'Attack.on.Titan.S01E17.1080p.Dual-Audio.Bluray'
        : mode === 'search' && query === 'Attack on Titan S01E17'
          ? 'Attack.on.Titan.S01E17.720p.English.WEB-DL' : '';
      return { ok: true, text: async () => `<rss><newznab:response offset="0" total="${title ? 1 : 0}" />${title ? `<item><title>${title}</title><enclosure url="https://indexer.example/nzb/${mode}" /></item>` : ''}</rss>` };
    }
  });
  assert.deepEqual(releases.map(release => release.title).sort(), [
    'Attack.on.Titan.S01E17.1080p.Dual-Audio.Bluray',
    'Attack.on.Titan.S01E17.720p.English.WEB-DL'
  ].sort());
  assert.deepEqual(queries, [['tvsearch', 'Attack on Titan', '1', '17'], ['search', 'Attack on Titan S01E17', null, null]]);
});

test('searches series aliases even when the primary episode title has one release', async () => {
  const queries = [];
  const releases = await findReleases({ ...settings, tmdbToken: 'test' }, { id: 1429, type: 'tv', title: 'Attack on Titan', season: 1, episode: 17 }, true, {
    alternativeTitles: async () => ['Shingeki no Kyojin'],
    request: async url => {
      const mode = url.searchParams.get('t'), query = url.searchParams.get('q');
      queries.push([mode, query]);
      const title = mode === 'tvsearch' && query === 'Attack on Titan'
        ? 'Attack.on.Titan.S01E17.1080p.Dual-Audio.Bluray'
        : mode === 'search' && query === 'Shingeki no Kyojin S01E17'
          ? 'Shingeki.no.Kyojin.S01E17.720p.English.WEB-DL' : '';
      return { ok: true, text: async () => `<rss><newznab:response offset="0" total="${title ? 1 : 0}" />${title ? `<item><title>${title}</title><enclosure url="https://indexer.example/nzb/${mode}-${encodeURIComponent(query)}" /></item>` : ''}</rss>` };
    }
  });
  assert.equal(releases.length, 2);
  assert.ok(queries.some(([mode, query]) => mode === 'search' && query === 'Shingeki no Kyojin S01E17'));
});
test('release discovery follows all result pages and retains later uploads', async () => {
  const offsets=[];
  const releases=await findReleases(settings, media, true, {request:async url=>{
    const offset=Number(url.searchParams.get('offset'));offsets.push(offset);
    assert.equal(url.searchParams.get('season'),'1'); assert.equal(url.searchParams.get('ep'),'1');
    return {ok:true,text:async()=>xml(offset, Math.min(100,415-offset),415)};
  }});
  assert.deepEqual(offsets,[0,100,200,300,400]);assert.equal(releases.length,415);
  assert.ok(releases.some(r=>r.title.endsWith('Release414')));
});
test('release discovery stops when an indexer ignores pagination',async()=>{
  let calls=0;
  const releases=await findReleases(settings,media,true,{request:async()=>{calls++;return {ok:true,text:async()=>xml(0,100,415)};}});
  assert.equal(calls,2);assert.equal(releases.length,100);
});
test('release discovery keeps requests bounded for oversized result sets',async()=>{
  let calls=0;
  const releases=await findReleases(settings,media,true,{request:async url=>{calls++;return {ok:true,text:async()=>xml(Number(url.searchParams.get('offset')),100,100000)};}});
  assert.equal(calls,5);assert.equal(releases.length,500);
});
test('release discovery follows provider page limits smaller than requested',async()=>{
  const offsets=[];
  const releases=await findReleases(settings,media,true,{request:async url=>{
    const offset=Number(url.searchParams.get('offset'));offsets.push(offset);
    return {ok:true,text:async()=>xml(offset,Math.min(24,55-offset),55)};
  }});
  assert.deepEqual(offsets,[0,24,48]);assert.equal(releases.length,55);
});
test('a later-page failure preserves earlier candidates',async()=>{
  let calls=0;
  const releases=await findReleases(settings,media,true,{request:async()=>{
    if(calls++)throw new Error('Temporary indexer failure');
    return {ok:true,text:async()=>xml(0,100,415)};
  }});
  assert.equal(calls,2);assert.equal(releases.length,100);
});
test('cancellation propagates even after earlier pages succeeded',async()=>{
  const controller=new AbortController();let calls=0;
  await assert.rejects(findReleases({...settings,signal:controller.signal},media,true,{request:async()=>{
    if(calls++){controller.abort();throw controller.signal.reason;}
    return {ok:true,text:async()=>xml(0,100,415)};
  }}),{name:'AbortError'});
});
