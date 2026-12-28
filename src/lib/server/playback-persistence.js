import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, readdir, stat, rm, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { offlineMediaKey } from '../offline.js';

const digest = value => createHash('sha256').update(value).digest('hex');
const usenetProvider = settings => [settings.usenetHost, Number(settings.usenetPort || 563), settings.usenetUser, settings.usenetPass];
const audioFallback = settings => Number(settings.untaggedAudioTrack) || 2;
// Invalidate selections made under the previous ranking without deleting records.
export const playbackScope = settings => digest(JSON.stringify([
  7, ...usenetProvider(settings), settings.indexerUrl, settings.indexerKey, Boolean(settings.manualReleaseSelection),
  audioFallback(settings), Boolean(settings.repairVideoTimeline), Boolean(settings.frameInterpolation), settings.torrentIndexerUrl, settings.torrentIndexerKey
]));
export const playbackRetention = settings => Math.min(168, Math.max(1, Number(settings.cacheRetentionHours) || 24)) * 3600000;
const releaseArchiveMedia = media => digest(offlineMediaKey(media));
const releaseArchivePrefix = (media, settings) => `release-archive:${releaseArchiveMedia(media)}:${playbackScope(settings)}:`;
const sourceIds = new WeakMap();
export function playbackSourceKey(file, settings) {
  const scope = playbackScope(settings);
  let entry = sourceIds.get(file);
  if (!entry || entry.scope !== scope) {
    entry = { scope, id: digest(JSON.stringify([scope, file.subject, file.segments.map(s => [s.id, s.decodedBytes])])) };
    sourceIds.set(file, entry);
  }
  return entry.id;
}
const scopedPlaybackSourceKey = (file, scope) => digest(JSON.stringify([scope, file.subject, file.segments.map(s => [s.id, s.decodedBytes])]));

const archiveLayoutKey = (archives, settings) => `archive-layout:${digest(JSON.stringify([
  2, ...usenetProvider(settings), archives.map(file => [file.subject, file.segments.map(segment => [segment.id, segment.number, segment.bytes ?? null, segment.decodedBytes ?? null])])
]))}`;
function validArchiveLayout(layout) {
  if (!layout || typeof layout.name !== 'string' || !layout.name || !Number.isSafeInteger(layout.size) || layout.size <= 0
    || !Array.isArray(layout.parts) || !layout.parts.length || !Array.isArray(layout.volumeOffsets) || layout.volumeOffsets.length < 2
    || layout.volumeOffsets[0] !== 0 || layout.volumeOffsets.some((offset, index, offsets) => !Number.isSafeInteger(offset) || offset < 0 || index > 0 && offset <= offsets[index - 1])) return false;
  let end = 0, archiveEnd = 0;
  for (const part of layout.parts) {
    if (!part || ![part.videoStart, part.archiveStart, part.length, part.videoEnd].every(Number.isSafeInteger)
      || part.videoStart !== end || part.archiveStart < archiveEnd || part.length <= 0 || part.videoEnd !== part.videoStart + part.length
      || !Number.isSafeInteger(part.videoEnd) || !Number.isSafeInteger(part.archiveStart + part.length)
      || part.archiveStart + part.length > layout.volumeOffsets.at(-1)) return false;
    end = part.videoEnd; archiveEnd = part.archiveStart + part.length;
  }
  return end === layout.size;
}

const archiveProbeVersion = 1;
const archiveProbePrefix = (archives, settings) => `archive-probe:${archiveLayoutKey(archives, settings).slice('archive-layout:'.length)}:`;
const archiveProbeKey = (archives, settings, layout) => `${archiveProbePrefix(archives, settings)}${digest(JSON.stringify([archiveProbeVersion, audioFallback(settings), layout]))}`;
function completeArchiveLayout(archives, layout) {
  if (!validArchiveLayout(layout) || !archives.length || layout.parts.length !== archives.length
    || layout.volumeOffsets.length !== archives.length + 1 || Buffer.byteLength(layout.name) > 4096
    || /[\\/\0]/.test(layout.name) || !/\.(mkv|mp4|m4v|mov|webm)$/i.test(layout.name)
    || /(^|[._ -])(sample|trailer|preview|proof)([._ -]|$)/i.test(layout.name)
    || layout.size < layout.volumeOffsets.at(-1) / 2) return false;
  for (let index = 0; index < layout.parts.length; index++) {
    if (!Number.isSafeInteger(layout.volumeOffsets[index + 1])
      || layout.parts[index].archiveStart <= layout.volumeOffsets[index]
      || layout.parts[index].archiveStart + layout.parts[index].length > layout.volumeOffsets[index + 1]) return false;
  }
  return true;
}
function archiveProbeMetadata(metadata) {
  const streamIndex = value => Number.isSafeInteger(value) && value >= 0;
  const frameRate = value => Number.isFinite(value) && value > 0;
  if (!metadata || !Array.isArray(metadata.tracks)
    || !(metadata.audioIndex === null || streamIndex(metadata.audioIndex)) || !streamIndex(metadata.videoIndex)
    || !Number.isFinite(metadata.duration) || metadata.duration < 0
    || !(metadata.videoFrameRate === null || frameRate(metadata.videoFrameRate))
    || !(metadata.videoCodec === null || typeof metadata.videoCodec === 'string')
    || metadata.repairVideoFrameRate !== undefined && !frameRate(metadata.repairVideoFrameRate)) return null;
  const tracks = [];
  for (const track of metadata.tracks) {
    if (!track || !streamIndex(track.index) || !['audio', 'captions'].includes(track.type)
      || ['language', 'label'].some(key => track[key] !== undefined && typeof track[key] !== 'string')
      || track.supported !== undefined && typeof track.supported !== 'boolean') return null;
    tracks.push({
      index: track.index, type: track.type,
      ...(track.language !== undefined ? { language: track.language } : {}),
      ...(track.label !== undefined ? { label: track.label } : {}),
      ...(track.supported !== undefined ? { supported: track.supported } : {})
    });
  }
  return {
    tracks, audioIndex: metadata.audioIndex, videoIndex: metadata.videoIndex, duration: metadata.duration,
    videoFrameRate: metadata.videoFrameRate, videoCodec: metadata.videoCodec,
    ...(typeof metadata.videoPixelFormat === 'string' ? { videoPixelFormat: metadata.videoPixelFormat } : {}),
    ...(metadata.repairVideoFrameRate !== undefined ? { repairVideoFrameRate: metadata.repairVideoFrameRate } : {})
  };
}

const archivePlanVersion = 1;
const isArchivePlan = value => Object.hasOwn(value, 'archivePlanVersion') || Object.hasOwn(value, 'archives') || Object.hasOwn(value, 'manifest');
function archivePlanManifest(plan) {
  if (!plan || !Array.isArray(plan.archives) || !plan.archives.length || plan.archives.length > 4096
    || typeof plan.release !== 'string' || !plan.release.trim() || Buffer.byteLength(plan.release) > 4096
    || plan.releaseKey !== undefined && (typeof plan.releaseKey !== 'string' || !plan.releaseKey.trim() || Buffer.byteLength(plan.releaseKey) > 4096)
    || !['raw', 'remux', 'transcode'].includes(plan.strategy)) return null;
  let count = 0;
  const archives = [];
  for (const file of plan.archives) {
    if (!file || typeof file.subject !== 'string' || !file.subject.trim() || Buffer.byteLength(file.subject) > 4096
      || /[\0\r\n]/.test(file.subject) || !Array.isArray(file.segments) || !file.segments.length
      || (count += file.segments.length) > 1000000) return null;
    const segments = [], ids = new Set();
    let previous = 0, bytes = 0, decodedBytes = 0;
    for (const segment of file.segments) {
      if (!segment || typeof segment.id !== 'string' || !segment.id || Buffer.byteLength(segment.id) > 1024
        || !/^(?:[^\s<>\x00-\x1f\x7f]+|<[^\s<>\x00-\x1f\x7f]+>)$/.test(segment.id) || ids.has(segment.id)
        || !Number.isSafeInteger(segment.number) || segment.number <= previous) return null;
      const saved = { id: segment.id, number: segment.number };
      for (const field of ['bytes', 'decodedBytes']) {
        if (segment[field] === undefined) continue;
        if (!Number.isSafeInteger(segment[field]) || segment[field] <= 0) return null;
        saved[field] = segment[field];
      }
      bytes += segment.bytes ?? 0; decodedBytes += segment.decodedBytes ?? 0;
      if (!Number.isSafeInteger(bytes) || !Number.isSafeInteger(decodedBytes)) return null;
      previous = segment.number; ids.add(segment.id); segments.push(saved);
    }
    archives.push({ subject: file.subject, segments });
  }
  return { archives, release: plan.release, ...(plan.releaseKey !== undefined ? { releaseKey: plan.releaseKey } : {}), strategy: plan.strategy };
}

// Direct-source metadata has no age/count eviction; archive records and video bytes remain bounded.
// Torrent metadata may contain private tracker URLs. Records are owner-only.
export function createPlaybackPersistence(root, { maximumBytes = 512 * 1024 * 1024, now = Date.now } = {}) {
  const legacyPath = join(root, 'records.json'), recordsRoot = join(root, 'records-v3'), bytesRoot = join(root, 'articles');
  let initialized, bytesInitialized, recordWrites = Promise.resolve(), byteWrites = Promise.resolve(), queuedBytes = 0, size = 0;
  const records = new Map(), articles = new Map(), pending = new Map();
  let dirty = new Set();
  const recordFilename = key => `${digest(key)}.json`;
  const readJson = path => readFile(path, 'utf8').then(JSON.parse).catch(error => {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    return null;
  });
  function loadRecord(entry, filename) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string'
        || !entry[1]?.value || typeof entry[1].value !== 'object') return;
    const [key, { value }] = entry;
    if (!filename || recordFilename(key) === filename) records.set(key, { value });
  }
  const initialize = () => initialized ||= (async () => {
    const files = await readdir(recordsRoot).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (files) {
      for (const filename of files) {
        if (/^[a-f0-9]{64}\.json$/.test(filename)) loadRecord(await readJson(join(recordsRoot, filename)), filename);
      }
    } else {
      const data = await readJson(legacyPath);
      if ([1, 2].includes(data?.version) && Array.isArray(data.records)) {
        for (const entry of data.records) loadRecord(entry);
      }
      // Publish the new cache only once every legacy record is written.
      const staging = `${recordsRoot}.pending`;
      await rm(staging, { recursive: true, force: true });
      await mkdir(staging, { recursive: true, mode: 0o700 });
      try {
        for (const [key, entry] of records) {
          await writeFile(join(staging, recordFilename(key)), JSON.stringify([key, entry]), { mode: 0o600 });
        }
        await rename(staging, recordsRoot);
      } finally { await rm(staging, { recursive: true, force: true }).catch(() => {}); }
    }
    await rm(legacyPath, { force: true });
  })();
  function putRecord(key, value) {
    records.set(key, { value });
    dirty.add(key);
  }
  function removeRecord(key) {
    if (records.delete(key)) dirty.add(key);
  }
  const flush = () => {
    if (!dirty.size) return recordWrites;
    const keys = dirty;
    dirty = new Set();
    recordWrites = recordWrites.catch(() => {}).then(async () => {
      for (const key of keys) {
        const path = join(recordsRoot, recordFilename(key)), entry = records.get(key);
        if (!entry) {
          await rm(path, { force: true });
          continue;
        }
        const temporary = `${path}.${randomUUID()}.pending`;
        try {
          await writeFile(temporary, JSON.stringify([key, entry]), { mode: 0o600 });
          await rename(temporary, path);
        } finally { await rm(temporary, { force: true }).catch(() => {}); }
      }
    }).catch(error => {
      for (const key of keys) dirty.add(key);
      throw error;
    });
    return recordWrites;
  };
  async function getRecord(key) {
    await initialize();
    const entry = records.get(key);
    return entry ? structuredClone(entry.value) : null;
  }
  async function setRecord(key, value) {
    await initialize();
    putRecord(key, value);
    await flush();
  }
  async function removeArticle(key) {
    const entry = articles.get(key);
    if (!entry) return;
    articles.delete(key); size -= entry.size;
    await rm(join(bytesRoot, key), { force: true });
  }
  async function trim(ttl) {
    for (const [key, entry] of articles) if (entry.at + ttl <= now()) await removeArticle(key);
    while (size > maximumBytes) {
      const oldest = [...articles].reduce((a, b) => a[1].at <= b[1].at ? a : b);
      await removeArticle(oldest[0]);
    }
  }
  const initializeBytes = () => bytesInitialized ||= (async () => {
    await mkdir(bytesRoot, { recursive: true });
    for (const name of await readdir(bytesRoot)) {
      if (!/^[a-f0-9]{64}$/.test(name)) continue;
      const info = await stat(join(bytesRoot, name)).catch(() => null);
      if (info?.isFile()) { articles.set(name, { size: info.size, at: info.mtimeMs }); size += info.size; }
    }
    await trim(168 * 3600000);
  })();
  const articleKey = (file, index, settings) => digest(`${playbackSourceKey(file, settings)}:${index}`);
  const trimArchiveRecords = prefix => {
    const layouts = [];
    for (const [key, entry] of records) {
      if (!key.startsWith(prefix)) continue;
      if (!(entry.value.expires > now())) removeRecord(key);
      else layouts.push([key, entry.value.at]);
    }
    layouts.sort((a, b) => a[1] - b[1]);
    while (layouts.length > 128) removeRecord(layouts.shift()[0]);
  };
  return {
    async getArchiveProbe(archives, settings, layout) {
      if (!completeArchiveLayout(archives, layout)) return null;
      const key = archiveProbeKey(archives, settings, layout), value = await getRecord(key);
      if (!value) return null;
      const metadata = archiveProbeMetadata(value.metadata);
      if (value.version !== archiveProbeVersion || !Number.isFinite(value.at) || value.at > now() || !Number.isFinite(value.expires)
        || !(Math.min(value.expires, value.at + playbackRetention(settings)) > now())
        || !metadata || value.checksum !== digest(JSON.stringify([key, value.metadata]))) {
        removeRecord(key); await flush(); return null;
      }
      return metadata;
    },
    async setArchiveProbe(archives, settings, layout, metadata, media) {
      if (!completeArchiveLayout(archives, layout)) return;
      const saved = archiveProbeMetadata(metadata);
      if (!saved) return;
      await initialize();
      const at = now(), key = archiveProbeKey(archives, settings, layout);
      putRecord(key, {
        version: archiveProbeVersion, at, expires: at + playbackRetention(settings), metadata: saved,
        checksum: digest(JSON.stringify([key, saved])), media: media ? digest(offlineMediaKey(media)) : null
      });
      trimArchiveRecords('archive-probe:'); await flush();
    },
    async getArchiveLayout(archives, settings) {
      const key = archiveLayoutKey(archives, settings), value = await getRecord(key);
      if (!value) return null;
      if (value.version !== 1 || !Number.isFinite(value.at) || !(Math.min(value.expires, value.at + playbackRetention(settings)) > now())
        || !validArchiveLayout(value.layout) || value.checksum !== digest(JSON.stringify(value.layout))) {
        removeRecord(key); await flush(); return null;
      }
      return value.layout;
    },
    async setArchiveLayout(archives, settings, layout, media) {
      if (!validArchiveLayout(layout)) return;
      await initialize();
      const mapping = structuredClone(layout), at = now();
      putRecord(archiveLayoutKey(archives, settings), {
        version: 1, at, expires: at + playbackRetention(settings), layout: mapping,
        checksum: digest(JSON.stringify(mapping)), media: media ? digest(offlineMediaKey(media)) : null
      });
      trimArchiveRecords('archive-layout:'); await flush();
    },
    async deleteArchiveLayout(archives, settings) {
      await initialize();
      removeRecord(archiveLayoutKey(archives, settings));
      const prefix = archiveProbePrefix(archives, settings);
      for (const key of records.keys()) if (key.startsWith(prefix)) removeRecord(key);
      await flush();
    },
    async getReleaseArchives(media, settings) {
      await initialize();
      const prefix = releaseArchivePrefix(media, settings), time = now(), ttl = playbackRetention(settings);
      const kinds = new Map();
      for (const [key, { value }] of records) {
        if (key.startsWith(prefix) && Math.min(value.expires, value.at + ttl) > time
          && ['archive', 'download'].includes(value.kind)) kinds.set(value.releaseKey, value.kind);
      }
      return kinds;
    },
    async setReleaseArchive(media, settings, releaseKey, kind) {
      await initialize();
      const key = releaseArchivePrefix(media, settings) + digest(releaseKey);
      const at = now(), ttl = playbackRetention(settings), expires = at + ttl, previous = records.get(key)?.value;
      if (previous?.kind === kind && Math.min(previous.expires, previous.at + ttl) > at) return;
      putRecord(key, { releaseKey, kind, at, expires });
      trimArchiveRecords('release-archive:');
      await flush();
    },
    async getPlan(media, settings) {
      const key = `plan:${offlineMediaKey(media)}:${playbackScope(settings)}`;
      await initialize();
      const value = records.get(key)?.value;
      if (!value) return null;
      if (!isArchivePlan(value)) return structuredClone(value);
      const manifest = archivePlanManifest(value.manifest);
      if (value.archivePlanVersion !== archivePlanVersion || !manifest || !Number.isFinite(value.at) || value.at > now()
        || !Number.isFinite(value.expires) || !(Math.min(value.expires, value.at + playbackRetention(settings)) > now())
        || value.checksum !== digest(JSON.stringify([key, manifest]))) {
        removeRecord(key); await flush(); return null;
      }
      return manifest;
    },
    async setPlan(media, settings, plan) {
      const key = `plan:${offlineMediaKey(media)}:${playbackScope(settings)}`;
      if (!plan.torrentSource && Object.hasOwn(plan, 'archives')) {
        const manifest = archivePlanManifest(plan);
        if (!manifest) return;
        await initialize();
        const at = now();
        putRecord(key, {
          archivePlanVersion, manifest, at, expires: at + playbackRetention(settings),
          checksum: digest(JSON.stringify([key, manifest]))
        });
        const plans = [];
        for (const [recordKey, entry] of records) {
          if (!recordKey.startsWith('plan:') || !isArchivePlan(entry.value)) continue;
          if (!(entry.value.expires > at)) removeRecord(recordKey);
          else plans.push([recordKey, entry.value.at]);
        }
        plans.sort((a, b) => a[1] - b[1]);
        while (plans.length > 128) removeRecord(plans.shift()[0]);
        await flush(); return;
      }
      const { file, release, releaseKey, strategy, torrentSource } = plan;
      const value = torrentSource ? { torrentSource } : { file, release, ...(releaseKey ? { releaseKey } : {}), strategy };
      await setRecord(key, value);
    },
    async deletePlan(media) {
      await initialize();
      const prefix = `plan:${offlineMediaKey(media)}:`;
      for (const key of records.keys()) if (key.startsWith(prefix)) removeRecord(key);
      await flush();
    },
    async deleteMedia(media) {
      await initialize();
      await initializeBytes();
      await byteWrites.catch(() => {});
      const prefix = `plan:${offlineMediaKey(media)}:`;
      const sources = [];
      let removed = 0;
      const archiveMedia = releaseArchiveMedia(media), releasePrefix = `release-archive:${archiveMedia}:`;
      for (const [key, entry] of records) {
        if (key.startsWith(releasePrefix)
          || (key.startsWith('archive-layout:') || key.startsWith('archive-probe:')) && entry.value.media === archiveMedia) removeRecord(key);
      }
      for (const [key, entry] of records) {
        if (!key.startsWith(prefix)) continue;
        removed++;
        const file = entry?.value?.file;
        if (file?.segments?.length) sources.push({ file, id: scopedPlaybackSourceKey(file, key.slice(prefix.length)) });
        removeRecord(key);
      }
      for (const source of sources) {
        removeRecord(`probe:${source.id}`);
        for (let index = 0; index < source.file.segments.length; index++) await removeArticle(digest(`${source.id}:${index}`));
      }
      await flush();
      return { sources: removed };
    },
    getProbe: (file, settings) => getRecord(`probe:${playbackSourceKey(file, settings)}`),
    setProbe: (file, settings, metadata) => setRecord(`probe:${playbackSourceKey(file, settings)}`, metadata),
    async getSegment(file, index, settings) {
      const key = articleKey(file, index, settings);
      await initializeBytes(); await pending.get(key);
      const entry = articles.get(key);
      if (!entry || entry.at + playbackRetention(settings) <= now()) return null;
      try {
        const data = await readFile(join(bytesRoot, key)), bytes = data.subarray(32);
        if (bytes.length !== file.segments[index].decodedBytes || !createHash('sha256').update(bytes).digest().equals(data.subarray(0, 32))) return null;
        entry.at = now();
        void utimes(join(bytesRoot, key), new Date(entry.at), new Date(entry.at)).catch(() => {});
        return bytes;
      } catch { return null; }
    },
    setSegment(file, index, settings, bytes) {
      if (bytes.length !== file.segments[index].decodedBytes || bytes.length + 32 > maximumBytes || queuedBytes + bytes.length > 16 * 1024 * 1024) return;
      const key = articleKey(file, index, settings);
      if (pending.has(key)) return;
      queuedBytes += bytes.length;
      const write = byteWrites.catch(() => {}).then(async () => {
        await initializeBytes();
        const temporary = join(bytesRoot, `${key}.${randomUUID()}.pending`);
        try {
          const data = Buffer.concat([createHash('sha256').update(bytes).digest(), bytes]);
          await writeFile(temporary, data, { mode: 0o600 });
          await rename(temporary, join(bytesRoot, key));
          size -= articles.get(key)?.size || 0;
          articles.set(key, { size: data.length, at: now() }); size += data.length;
          await trim(playbackRetention(settings));
        } finally { await rm(temporary, { force: true }).catch(() => {}); }
      }).finally(() => { pending.delete(key); queuedBytes -= bytes.length; });
      byteWrites = write; pending.set(key, write.catch(() => {}));
      void write.catch(() => {});
    },
    async flush() { await flush(); await byteWrites; },
    async prune(settings) { await initializeBytes(); await byteWrites.catch(() => {}); await trim(playbackRetention(settings)); }
  };
}
