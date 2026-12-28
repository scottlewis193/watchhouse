import { readFile, mkdir, writeFile, mkdtemp, readdir, rm, rename, stat } from 'node:fs/promises';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { comparableStandalone, englishAudioRelease, episodeTag, likelyDirectRelease, mapTmdbEpisodes, mapTmdbRuntime, mapTmdbSeasons, mapTmdbTitleDetails, mapTmdbTitles, playbackStrategy, rankReleases, releaseDynamicRange, releasePlaybackTier, releasePreferenceKey, releaseQuality, releaseReadiness, releaseResolution, releaseUpscaled, titleVariants, unverifiedAnimeAudioRelease } from '../../../media.js';
import { offlineMediaKey } from '../offline.js';
import { cancelDownloadJob, isDownloadCancelled, onDownloadCancel, throwIfDownloadCancelled } from './download-cancellation.js';
import { articleSetIdentity, createReleaseHealthStore, releaseIdentity } from './release-health.js';
import { createReleaseHints } from './release-hints.js';
import { probePlaybackSource } from './source-probe.js';
import { createMediaStateStore } from './media-state.js';
import { nextContinueWatchingEpisodes } from './continue-watching.js';
import { stopConversion } from './conversion-process.js';
import { waitForDrain } from './stream-drain.js';
import { validateOpeningVideoDecode } from './video-decode-validation.js';
import { conversionAdmission } from './conversion-admission.js';
import { hasEnglishAudioTrack, playbackTracks, extractCaptions } from './playback-tracks.js';
import { createHlsSession, hlsOutputArgs, hlsKeyframeArgs } from './hls-session.js';
import { createHlsPacing } from './hls-pacing.js';
import { createArticleDeliveryMeter, createVideoOutputMeter, createVideoTimelineGuard } from './playback-throughput.js';
import { createValidatedPreparationCache } from './validated-preparation.js';
import { createPlaybackPersistence, playbackScope } from './playback-persistence.js';
import { concurrencyLimit } from './concurrency-limit.js';
import { notifyPlayback, waitForPlayback } from './playback-notifications.js';
import { createNntpPool } from './nntp-pool.js';
import { createSegmentCache } from './segment-cache.js';
import { prefetchReleaseDescriptions } from './release-prefetch.js';
import { createTransferCoordinator, createBackgroundNntpClient } from './background-transfer.js';
import { downloadPostedFiles } from './archive-download.js';
import { createArchiveResumeCache } from './archive-resume-cache.js';
import { createProgressiveArchiveSource } from './progressive-archive.js';
import { inspectArchiveHeader, tryCreateStoredRarSource } from './stored-rar-source.js';
import { logPlaybackEvent } from './playback-log.js';
import { createBufferingReportStore, readBufferingReport } from './buffering-reports.js';
import { fetchDiscoveryShelves, fetchDiscoveryShelfPage } from './discovery.js';
import { createTorrentStreaming } from './torrent-streaming.js';
import { createSettingsStore } from './settings-store.js';

const ROOT = process.cwd();
const SETTINGS_PATH = join(ROOT, 'data', 'settings.json');
const settingsStore = createSettingsStore(SETTINGS_PATH);
const MEDIA_STATE_PATH = join(ROOT, 'data', 'media-state.json');
const PLAYBACK_CACHE_ROOT = process.env.WATCHHOUSE_PLAYBACK_CACHE_ROOT || join(ROOT, 'data', 'cache');
const DISCOVERY_CACHE_PATH = join(PLAYBACK_CACHE_ROOT, `tmdb-discovery-v5-${new Date().getUTCFullYear()}.json`);
const RUNTIME_CACHE_PATH = join(PLAYBACK_CACHE_ROOT, 'tmdb-runtime-v1.json');
const OFFLINE_ROOT = join(ROOT, 'data', 'offline');
const OFFLINE_STATE_PATH = join(ROOT, 'data', 'offline-downloads.json');
const downloads = new Map();
const playbackJobs = new Map();
const hlsSessions = new Map();
const nextEpisodeJobs = new Map();
const NEXT_PREPARATION_MS = 6 * 60 * 1000;

function takeNextPreparation(job) {
  const preparation = job.nextPreparation;
  if (!preparation) return null;
  delete job.nextPreparation;
  clearTimeout(preparation.timer);
  nextEpisodeJobs.delete(preparation.parentId);
  return preparation;
}

async function discardNextEpisode(job) {
  const preparation = takeNextPreparation(job);
  if (!preparation) return;
  playbackJobs.delete(job.id);
  cancelDownloadJob(job);
  preparation.controller.abort();
  for (const entry of hlsSessions.values()) if (entry.jobId === job.id) await entry.session.close();
}

async function prepareNextEpisode(job, settings) {
  await preparePlayback(job, settings);
  if (job.status !== 'ready' || job.preparedSession
      || job.mode !== 'direct' && job.mode !== 'cached-convert' && !(job.mode === 'cached' && job.frameInterpolation)) return;
  setJob(job, 'selecting', 'Opening the next episode…', 95);
  try {
    job.preparedSession = await preflightLiveCandidate(job, settings, 0);
    setJob(job, 'ready', 'Next episode is ready.', 100);
  } catch (error) {
    if (!settings.signal.aborted) setJob(job, 'error', error.message, 0);
  }
}

function hlsSessionEntry(id, job, settings, start, audioTrack = null) {
  return { id, jobId: job.id, job, scope: playbackScope(settings), start, audioTrack, validated: false };
}

async function makeHlsRoom() {
  const admission = conversionAdmission.stats();
  if (hlsSessions.size < 4 && admission.active < admission.limit) return;
  for (const entry of hlsSessions.values()) {
    if (entry.session.health().detached) { await entry.session.close(); return; }
  }
}

async function takeRetainedHlsSession(job, settings, start, { audioTrack, excludeSessionUrl, allowActive = false } = {}) {
  const mediaKey = offlineMediaKey(job.media), scope = playbackScope(settings);
  if (!mediaKey || settings.signal?.aborted) return null;
  for (const entry of [...hlsSessions.values()].reverse()) {
    const oldId = entry.id, previous = entry.job;
    if (!entry.validated || entry.scope !== scope || offlineMediaKey(previous.media) !== mediaKey
      || previous.status !== 'ready' || previous.cancelled || previous.sourceRecoveryError
      || previous.rejectedReleases?.has(previous.releaseKey || previous.release)
      || job.rejectedReleases?.has(previous.releaseKey || previous.release)
      || previous.archiveSource?.failure || previous.manualRelease && previous.id !== job.id
      || job.release && (job.releaseKey || job.release) !== (previous.releaseKey || previous.release)
      || audioTrack == null && entry.audioTrack != null
      || audioTrack != null && Number(audioTrack) !== entry.result.selectedAudioTrack
      || excludeSessionUrl === entry.result.sessionUrl) continue;
    const state = entry.session.health();
    if (state.failed || state.closed || !state.detached && !(allowActive && entry.jobId === job.id)) continue;
    if (settings.usenetHost && await releaseHealth.has(settings, job.media, previous.releaseKey || previous.release)) continue;
    if (!await entry.session.covers(start - entry.start)) continue;
    if (hlsSessions.get(oldId) !== entry || settings.signal?.aborted) continue;
    if (previous.id !== job.id) {
      for (const field of ['mode', 'file', 'strategy', 'release', 'releaseKey', 'archiveSource', 'archives',
        'progressiveArchive', 'torrentSource', 'torrentPreflightInfoHash', 'sourceDuration', 'playbackTracks',
        'selectedAudioTrack', 'frameInterpolation', 'videoAcceleration', 'prefetchedSegments', 'path', 'sourcePath', 'mime']) {
        if (Object.hasOwn(previous, field)) job[field] = previous[field];
      }
    }
    // Rotate the URL lease: a delayed stop from the old page cannot pause its successor.
    hlsSessions.delete(oldId);
    if (previous.preparedSession?.sessionUrl === entry.result.sessionUrl) delete previous.preparedSession;
    entry.id = randomUUID(); entry.jobId = job.id; entry.job = job;
    entry.result = { ...entry.result, playlistUrl: `/api/play/${job.id}/hls/${entry.id}/index.m3u8`,
      sessionUrl: `/api/play/${job.id}/hls/${entry.id}`, start, offset: entry.start, position: start - entry.start };
    hlsSessions.set(entry.id, entry);
    entry.session.touch();
    entry.session.playbackState({ paused: false, position: start - entry.start });
    jobEvent(job, 'retained-hls-hit', 'Reusing validated playback segments.', { start, offset: entry.start });
    return entry.result;
  }
  return null;
}
const hlsPacing = createHlsPacing();
const manualReleases = new Map();
const offlineJobs = new Map();
const offlineSeriesJobs = new Map();
const offlineFinalizations = new Map();
const playbackPlans = createPlaybackPlanCache({ maximum: 1200 });
const archiveResumePlans = createArchiveResumeCache();
const playbackPersistence = createPlaybackPersistence(join(PLAYBACK_CACHE_ROOT, 'resume-v1'));
const resumeSegments = createSegmentCache();
const openingArticleBatches = new WeakMap();
const OPENING_ARTICLE_COUNT = 12;
const MAX_OPENING_ARTICLE_BYTES = 1024 * 1024;
const transfers = createTransferCoordinator();
const nntpPool = createNntpPool(openNntp, { acquire: settings => transfers.acquire(settings) });
const releaseHealth = createReleaseHealthStore(join(ROOT, 'data', 'release-health.json'));
const releaseHints = createReleaseHints();
const mediaState = createMediaStateStore(MEDIA_STATE_PATH);
const bufferingReports = createBufferingReportStore(join(ROOT, 'data', 'playback-diagnostics.json'));
const torrentStreaming = createTorrentStreaming();
const torrentPlans = createPlaybackPlanCache({ maximum: 1200 });
async function prepareTorrentPlayback(job, settings, persistence, preflight) {
  const start = job.selectionStart || 0;
  if (!settings.torrentIndexerUrl || job.manualRelease || job.offlineDownload || settings.manualReleaseSelection) return false;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(Object.assign(new Error('Torrent selection timed out.'), { code: 'TORRENT_SELECTION_TIMEOUT' })), 90000);
  timeout.unref?.();
  const removeCancel = onDownloadCancel(job, () => controller.abort(new Error('Torrent selection cancelled.')));
  settings = { ...settings, signal: settings.signal ? AbortSignal.any([settings.signal, controller.signal]) : controller.signal };
  try {
    settings.signal.throwIfAborted();
    const scope = playbackScope(settings);
    const excluded = new Set([...(job.rejectedReleases || [])].filter(key => key.startsWith('torrent:')).map(key => key.slice(8)));
    const reject = async (source, error) => {
      if (isDownloadCancelled(job, error) || settings.signal.aborted) throw error;
      excluded.add(source.infoHash);
      job.rejectedReleases ||= new Set();
      job.rejectedReleases.add(`torrent:${source.infoHash}`);
      torrentPlans.delete(job.media);
      await persistence?.deletePlan(job.media).catch(() => {});
      delete job.preparedSession;
      delete job.torrentPreflightInfoHash;
      jobEvent(job, 'release-rejected', `Torrent playback check failed: ${error.message}`, { release: source.title });
    };
    const validate = async (source, { signal = settings.signal } = {}) => {
      signal.throwIfAborted();
      if (job.torrentSource?.infoHash !== source.infoHash) {
        delete job.videoHandling; delete job.quality;
        delete job.preparedSession;
        delete job.torrentPreflightInfoHash;
      }
      delete job.progressiveArchive; delete job.archives;
      Object.assign(job, { torrentSource: source, file: { subject: source.name, segments: [] },
        release: source.title || source.name, releaseKey: `torrent:${source.infoHash}`,
        quality: releaseQuality({ title: source.title || source.name, size: source.size }, job.media),
        strategy: source.strategy || playbackStrategy(source.name, source.title), mode: 'direct' });
      if (job.torrentPreflightInfoHash !== source.infoHash) {
        setJob(job, 'selecting', 'Opening torrent metadata…', 45);
        const prepared = await preflight(job, { ...settings, signal }, start, { timeoutMs: 40000 });
        if (signal.aborted) {
          await hlsSessions.get(prepared.sessionUrl.split('/').pop())?.session.close();
          signal.throwIfAborted();
        }
        job.preparedSession = prepared;
        job.torrentPreflightInfoHash = source.infoHash;
      }
    };
    let source = torrentPlans.get(job.media, scope) || job.torrentSource;
    if (source && excluded.has(source.infoHash)) {
      torrentPlans.delete(job.media); source = null;
      await persistence?.deletePlan(job.media).catch(() => {});
    }
    if (source) {
      try { await validate(source); }
      catch (error) { await reject(source, error); source = null; }
    }
    if (!source) {
      source = await torrentStreaming.select(job.media, settings, {
        signal: settings.signal, excludeInfoHashes: excluded,
        validate: async (candidate, options) => {
          try { await validate(candidate, options); }
          catch (error) { await reject(candidate, error); throw error; }
        }
      });
      if (!source) return false;
      settings.signal.throwIfAborted();
      if (persistence) await persistence.setPlan(job.media, settings, { torrentSource: source }).catch(() => {});
    }
    torrentPlans.set(job.media, source, scope);
    setJob(job, 'ready', 'Torrent playback verified.', 100);
    return true;
  } finally { clearTimeout(timeout); removeCancel(); }
}
let discoveryCache = null;
let runtimeCache = null;
let offlineRecords = null;
const CACHE_SWEEP_MS = 60 * 60 * 1000;
const DISCOVERY_CACHE_MS = 7 * 24 * 60 * 60 * 1000;

export function indexerEndpoint(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Indexer URL must use http or https.');
  // Newznab indexers expose their search API at /api. Accepting a provider's
  // bare host is friendlier than requiring every user to know that detail.
  if (url.pathname === '/' || url.pathname === '') url.pathname = '/api';
  return url;
}

async function readSettings() { return settingsStore.read(); }
async function readOfflineRecords() {
  if (offlineRecords) return offlineRecords;
  const stored = await readFile(OFFLINE_STATE_PATH, 'utf8').then(JSON.parse).catch(() => ({ downloads: [] }));
  offlineRecords = new Map((stored.downloads || []).filter(download => existsSync(download.path || download.sourcePath || '')).map(download => [download.key, download]));
  return offlineRecords;
}
async function writeOfflineRecords() {
  await mkdir(join(ROOT, 'data'), { recursive: true });
  await writeFile(OFFLINE_STATE_PATH, JSON.stringify({ version: 1, downloads: [...offlineRecords.values()] }, null, 2), { mode: 0o600 });
}
function publicOfflineRecord(record) {
  const { path, sourcePath, directory, mime, strategy, ...safe } = record;
  return { ...safe, streamUrl: `/api/offline/${encodeURIComponent(record.key)}/stream` };
}
function publicOfflineJob(job) {
  return { id: job.id, key: job.offlineKey || offlineMediaKey(job.media), media: job.media, status: job.status, message: job.message, progress: job.progress, download: job.download || null, created: job.created, ...(job.total ? { completed: job.completed || 0, total: job.total } : {}), ...(job.currentMedia ? { currentMedia: job.currentMedia } : {}) };
}
async function clearExpiredPlaybackCache() {
  const settings = await readSettings();
  await playbackPersistence.prune(settings).catch(() => {});
  const retentionHours = Math.min(168, Math.max(1, Number(settings.cacheRetentionHours) || 24));
  const activeDirectories = new Set([...playbackJobs.values()].map(job => job.directory).filter(Boolean));
  for (const { session } of hlsSessions.values()) activeDirectories.add(session.directory);
  const cutoff = Date.now() - retentionHours * 60 * 60 * 1000;
  const entries = await readdir(PLAYBACK_CACHE_ROOT, { withFileTypes: true }).catch(() => []);
  await Promise.all(entries.filter(entry => entry.isDirectory() && (entry.name.startsWith('playback-') || entry.name.startsWith('hls-'))).map(async entry => {
    const directory = join(PLAYBACK_CACHE_ROOT, entry.name);
    if (activeDirectories.has(directory)) return;
    if ((await stat(directory)).mtimeMs < cutoff) await rm(directory, { recursive: true, force: true });
  }));
}
function playbackCacheDirectory(directory, root) {
  if (!directory || !basename(directory).startsWith('playback-')) return false;
  const path = relative(resolve(root), resolve(directory));
  return path && !path.startsWith('..') && !isAbsolute(path);
}
export async function clearPlaybackCacheForMedia(media, {
  plans = playbackPlans, archivePlans = archiveResumePlans, persistence = playbackPersistence,
  health = releaseHealth, jobs = playbackJobs, sessions = hlsSessions,
  inspections = playbackInspections, segments = resumeSegments,
  root = PLAYBACK_CACHE_ROOT, remove = rm
} = {}) {
  const key = offlineMediaKey(media);
  if (!key || media.type === 'tv' && (!Number.isInteger(Number(media.season)) || !Number.isInteger(Number(media.episode)))) {
    throw new Error('Choose an individual movie or episode to clear.');
  }
  plans.delete(media);
  torrentPlans.delete(media);
  archivePlans.delete(media);
  const matched = [...jobs].filter(([, job]) => offlineMediaKey(job.media) === key);
  const ids = new Set(matched.map(([id]) => id));
  let closedSessions = 0;
  for (const [id, entry] of [...sessions]) {
    if (!ids.has(entry.jobId)) continue;
    await entry.session.close();
    sessions.delete(id);
    closedSessions++;
  }
  const directories = new Set();
  for (const [id, job] of matched) {
    cancelDownloadJob(job);
    await job.archiveSource?.close();
    if (job.file) { inspections.delete(job.file); segments.delete(job.file); }
    if (job.torrentSource) inspections.delete(job.torrentSource);
    if (playbackCacheDirectory(job.directory, root)) directories.add(job.directory);
    jobs.delete(id);
  }
  torrentStreaming.clear(media);
  const persisted = await persistence.deleteMedia(media);
  await health.delete(media);
  for (const directory of directories) await remove(directory, { recursive: true, force: true });
  return { jobs: matched.length, sessions: closedSessions, sources: persisted?.sources || 0, directories: directories.size };
}

export function clearWatchedPlaybackWarmth(media, { archivePlans = archiveResumePlans } = {}) {
  archivePlans.delete(media);
}

export function shouldClearPlaybackWarmth(update = {}) {
  return update.watched === true || update.reset === true;
}
const cacheSweep = setInterval(() => clearExpiredPlaybackCache().catch(() => {}), CACHE_SWEEP_MS);
cacheSweep.unref();
export function publicSettings(settings) {
  const { indexerKey, torrentIndexerKey, usenetPass, tmdbToken, omdbKey, watchmodeKey, downloadNextEpisode, prepareSeries, playbackQuality, targetResolution, ...safe } = settings;
  if (settings.bundledTorrent?.active) safe.torrentIndexerUrl = '';
  return { autoPlayNextEpisode: settings.autoPlayNextEpisode !== false, repairVideoTimeline: false, frameInterpolation: false, ...safe, hasIndexerKey: Boolean(indexerKey), hasTorrentIndexer: Boolean(settings.torrentIndexerUrl), hasTorrentIndexerKey: Boolean(torrentIndexerKey) && !settings.bundledTorrent?.active, hasUsenetPass: Boolean(usenetPass), hasTmdbToken: Boolean(tmdbToken) };
}
export function connectionTestSettings(saved, entered = {}) {
  return { ...saved, ...Object.fromEntries(Object.entries(entered).filter(([, value]) => value !== '')) };
}
function json(res, status, body) { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(body)); }
function entityDecode(value = '') { return value.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>'); }
function indexerError(xml) { return entityDecode((xml.match(/<error[^>]*\bdescription="([^"]*)"/i) || [, 'The indexer returned a non-NZB response.'])[1]); }
function field(xml, name) { return entityDecode((xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${name}>`, 'i')) || [, ''])[1].replace(/<!\[CDATA\[|\]\]>/g, '').trim()); }
export function searchResults(xml) {
  // Newznab providers can return account/auth/rate-limit errors with HTTP 200.
  // An error response is not evidence that the requested title has no releases.
  const error = xml.match(/<(?:\w+:)?error\b([^>]*)>/i);
  if (error) {
    const code = error[1].match(/\bcode\s*=\s*["']([^"']*)["']/i)?.[1];
    const description = error[1].match(/\bdescription\s*=\s*(["'])([\s\S]*?)\1/i)?.[2];
    throw new Error(`Indexer error${code ? ` ${entityDecode(code)}` : ''}: ${description ? entityDecode(description) : 'The provider rejected the search.'}`);
  }
  return [...xml.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi)].map(([, item]) => ({
    title: field(item, 'title') || 'Untitled result',
    published: field(item, 'pubDate'),
    category: field(item, 'category') || 'Media',
    size: (item.match(/<enclosure[^>]*\blength="(\d+)"/i) || [, ''])[1],
    nzbUrl: entityDecode((item.match(/<enclosure[^>]*\burl="([^"]+)"/i) || [, ''])[1])
  }));
}
function formatSize(bytes) { const n = Number(bytes); return n ? `${(n / 1024 ** 3).toFixed(n >= 1024 ** 3 ? 1 : 2)} GB` : ''; }
function playbackSetupByteSize(bytes) {
  const value = Math.max(0, Number(bytes) || 0);
  return value >= 1024 ** 3 ? `${(value / 1024 ** 3).toFixed(1)} GB` : `${Math.round(value / 1024 ** 2)} MB`;
}
function playbackSetupTime(seconds) {
  const value = Math.max(0, Math.floor(Number(seconds) || 0));
  return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, '0')}`;
}
export function archivePlaybackSetupProgress(job, start, completed = 0) {
  const source = job?.archiveSource;
  if (!job?.progressiveArchive || !source || source.complete || completed >= 2) return null;
  const available = Math.max(0, Number(source.available) || 0);
  const total = Math.max(0, Number(source.metadata?.size) || 0);
  const duration = Math.max(0, Number(job.sourceDuration) || 0);
  if (start > 0) {
    const target = total && duration ? Math.min(total, Math.ceil(total * Math.min(1, start / duration))) : 0;
    return {
      message: `Restoring your saved position at ${playbackSetupTime(start)}`,
      detail: target
        ? `${playbackSetupByteSize(Math.min(available, target))} of about ${playbackSetupByteSize(target)} prepared`
        : `${playbackSetupByteSize(available)} prepared so far`,
      ...(target ? { percent: 25 + Math.round(Math.min(1, available / target) * 24) } : {})
    };
  }
  return {
    message: completed ? 'Preparing the first playable segment' : 'Opening the archived episode',
    detail: `${playbackSetupByteSize(available)} unpacked and ready for playback`
  };
}
function addDownload(url, title, apiKey) {
  const id = randomUUID();
  const target = new URL(url); if (!target.searchParams.has('apikey')) target.searchParams.set('apikey', apiKey);
  downloads.set(id, { url: target.href, title, expires: Date.now() + 20 * 60 * 1000 });
  return id;
}
async function body(req) {
  let raw = ''; for await (const chunk of req) raw += chunk;
  try { return JSON.parse(raw || '{}'); } catch { throw new Error('Request body must be valid JSON.'); }
}
export async function testNntp(settings) {
  if (!settings.usenetHost || !settings.usenetUser || !settings.usenetPass) throw new Error('Enter a provider host, username, and password first.');
  const client = await openNntp(settings);
  client.close();
}
export class NntpClient {
  constructor(socket) { this.socket = socket; this.buffer = Buffer.alloc(0); this.waiters = []; this.error = null; socket.on('data', chunk => this.push(chunk)); socket.on('error', error => this.fail(error)); socket.on('end', () => this.fail(new Error('Provider server closed the connection.'))); socket.on('close', () => this.fail(new Error('Provider server closed the connection.'))); }
  push(chunk) { this.buffer = Buffer.concat([this.buffer, chunk]); while (this.waiters.length) { const end = this.buffer.indexOf('\r\n'); if (end < 0) break; const waiter = this.waiters.shift(); const line = this.buffer.subarray(0, end).toString('latin1'); this.buffer = this.buffer.subarray(end + 2); waiter.resolve(line); } }
  fail(error) { if (this.error) return; this.error = error; while (this.waiters.length) this.waiters.shift().reject(error); }
  line() { const end = this.buffer.indexOf('\r\n'); if (end >= 0) { const line = this.buffer.subarray(0, end).toString('latin1'); this.buffer = this.buffer.subarray(end + 2); return Promise.resolve(line); } if (this.error) return Promise.reject(this.error); return new Promise((resolve, reject) => this.waiters.push({ resolve, reject })); }
  async command(value) { this.socket.write(`${value}\r\n`); return this.line(); }
  async has(messageId) {
    const status = await this.command(`STAT <${messageId.replace(/[<>]/g, '')}>`);
    if (/^223 /.test(status)) return true;
    if (/^430 /.test(status)) return false;
    throw new Error(`Provider server could not check an article (${status}).`);
  }
  async body(messageId, onLine) { const status = await this.command(`BODY <${messageId.replace(/[<>]/g, '')}>`); if (!/^222 /.test(status)) throw Object.assign(new Error(`Provider server could not retrieve an article (${status}).`), /^430 /.test(status) ? { code: 'USENET_ARTICLE_MISSING' } : {}); for (;;) { const line = await this.line(); if (line === '.') return; await onLine(line.startsWith('..') ? line.slice(1) : line); } }
  close() { this.socket.end('QUIT\r\n'); }
}
async function connectNntp(settings) {
  if (settings.backgroundJob && (!settings.nextEpisodeJob || settings.backgroundJob.nextPreparation)) return createBackgroundNntpClient(settings, transfers, async next => {
    nntpPool.clearIdle();
    return openNntp(next);
  });
  return nntpPool.client(settings);
}
async function openNntp(settings) {
  if (!settings.usenetHost || !settings.usenetUser || !settings.usenetPass) throw new Error('Provider connection settings are incomplete.');
  const port = Number(settings.usenetPort || 563), signal = settings.signal;
  signal?.throwIfAborted();
  let socket, detachAbort = () => {};
  try {
    socket = await new Promise((resolve, reject) => {
      const next = port === 563 ? tls.connect({ host: settings.usenetHost, port, servername: settings.usenetHost }) : net.connect({ host: settings.usenetHost, port });
      const abort = () => { next.destroy(); reject(signal.reason); };
      detachAbort = () => signal?.removeEventListener('abort', abort);
      signal?.addEventListener('abort', abort, { once: true });
      next.setTimeout(15000, () => { next.destroy(); reject(new Error('Provider server timed out.')); });
      next.once('error', reject); next.once('connect', () => resolve(next));
      if (signal?.aborted) abort();
    });
    const client = new NntpClient(socket);
    const greeting = await client.line();
    if (!/^20[01]/.test(greeting)) throw new Error(`Provider server rejected the connection (${greeting}).`);
    const user = await client.command(`AUTHINFO USER ${settings.usenetUser}`); if (!/^381/.test(user)) throw new Error('Provider server rejected the username.');
    const pass = await client.command(`AUTHINFO PASS ${settings.usenetPass}`); if (!/^281/.test(pass)) throw new Error('Provider server rejected the password.');
    signal?.throwIfAborted();
    return client;
  } catch (error) { socket?.destroy(); throw error; }
  finally { detachAbort(); }
}
async function readOpeningYenc(client, id, limit = Infinity) {
  let decodedSize = 0, partBegin = 0, partEnd = 0, partSize = 0, length = 0;
  const chunks = [];
  await client.body(id, line => {
    if (line.startsWith('=ybegin')) decodedSize = Number(line.match(/\bsize=(\d+)/i)?.[1]) || 0;
    else if (line.startsWith('=ypart')) {
      partBegin = Number(line.match(/\bbegin=(\d+)/i)?.[1]) || 0;
      partEnd = Number(line.match(/\bend=(\d+)/i)?.[1]) || 0;
    } else if (line.startsWith('=yend')) partSize = Number(line.match(/\bsize=(\d+)/i)?.[1]) || 0;
    else if (!line.startsWith('=y')) {
      const chunk = decodeYenc(line);
      length += chunk.length;
      if (length > limit) throw new Error('Opening article exceeded its byte budget.');
      chunks.push(chunk);
    }
  });
  return { bytes: Buffer.concat(chunks, length), decodedSize, partBegin, partEnd, partSize };
}

async function takeOpeningArticle(file, index) {
  const batch = openingArticleBatches.get(file);
  if (!batch) return null;
  const pending = batch.articles[index];
  batch.articles[index] = null;
  const article = await pending;
  if (!article) return null;
  if (index === 0) {
    if (article.partBegin !== 1 || article.partEnd !== article.bytes.length || !playableMediaHeader(file.subject, article.bytes)
      || !Number.isSafeInteger(article.decodedSize) || Math.ceil(article.decodedSize / article.partEnd) !== file.segments.length) return null;
  } else {
    const layout = batch.layout ||= postedFileByteLayout(file);
    if (!layout || article.decodedSize !== layout.total || article.bytes.length !== file.segments[index].decodedBytes
      || article.partBegin !== layout.offsets[index] + 1 || article.partEnd !== layout.offsets[index + 1]) return null;
  }
  batch.reused++;
  return article;
}

export async function postedFileAvailable(file, settings, connect = connectNntp) {
  const client = await connect(settings);
  let clientClosed = false;
  try {
    const { bytes: first, decodedSize, partBegin, partEnd } =
      await takeOpeningArticle(file, 0) || await readOpeningYenc(client, file.segments[0].id);
    if (!playableMediaHeader(file.subject, first)) return null;
    if ((partBegin && partBegin !== 1) || !applyYencByteLayout(file, { decodedSize, partBegin, partEnd, firstBytes: first.length }) || file.segments[0].decodedBytes !== first.length) return null;
    resumeSegments.set(file, 0, first);
    if (settings.usenetHost) playbackPersistence.setSegment(file, 0, settings, first);
    settings.onOpeningArticle?.(first);
    // STAT only proves existence. Read real bodies at startup and across the file.
    const indexes = [...new Set([1, Math.floor(file.segments.length / 4), Math.floor(file.segments.length / 2), Math.floor(file.segments.length * 3 / 4), file.segments.length - 1])].filter(index => index > 0 && index < file.segments.length);
    let headerClient = client;
    const loader = createPostedSegmentLoader(file, settings, new Map([[0, first]]), async nextSettings => {
      if (headerClient) { const ready = headerClient; headerClient = null; return ready; }
      return connect(nextSettings);
    });
    clientClosed = true; // Ownership passes to the loader (or the unused-client cleanup).
    try {
      // Share in-flight reads as well as completed bytes with the live probe.
      const checks = await Promise.allSettled(indexes.map(index => resumeSegments.load(file, index, async () => {
        const bytes = (await takeOpeningArticle(file, index))?.bytes || await loader.load(file.segments[index], index);
        if (settings.usenetHost) playbackPersistence.setSegment(file, index, settings, bytes);
        return bytes;
      })));
      const failed = checks.find(check => check.status === 'rejected');
      if (failed) throw failed.reason;
    } finally { await loader.close(); headerClient?.close(); }
    return first;
  } finally { if (!clientClosed) client.close(); }
}

export async function archiveArticlesAvailable(archives, settings, connect = connectNntp) {
  const ordered = progressiveArchiveVolumes(archives);
  if (!ordered) return null;
  const last = ordered.at(-1);
  const ids = [...new Set([
    ordered[0].segments[0].id, ordered[Math.floor(ordered.length / 2)].segments[0].id,
    last.segments[0].id, last.segments.at(-1).id
  ])];
  const deadline = AbortSignal.timeout(1500);
  const signal = settings.signal ? AbortSignal.any([settings.signal, deadline]) : deadline;
  const client = await connect({ ...settings, signal });
  try {
    for (const id of ids) {
      signal.throwIfAborted();
      if (!await client.has(id)) throw Object.assign(new Error('Required archive articles are missing from the provider.'), { code: 'USENET_ARTICLE_MISSING' });
    }
    signal.throwIfAborted();
    return true;
  } finally { client.close(); }
}

// One bounded article read classifies packaging; it never starts extraction.
// Keep the validated body for foreground opening instead of downloading it twice.
export async function archiveHeaderReadiness(archives, settings, connect = connectNntp) {
  const first = progressiveArchiveVolumes(archives)?.[0];
  if (!first) return { kind: 'unknown' };
  const deadline = AbortSignal.timeout(1500);
  const signal = settings.signal ? AbortSignal.any([settings.signal, deadline]) : deadline;
  const client = await connect({ ...settings, signal }), chunks = [];
  let decodedSize = 0, partBegin = 0, partEnd = 0, declared = 0, length = 0;
  const number = (line, key) => Number(line.match(new RegExp(`\\b${key}=(\\d+)`))?.[1]) || 0;
  try {
    await client.body(first.segments[0].id, line => {
      signal.throwIfAborted();
      if (line.startsWith('=ybegin ')) decodedSize = number(line, 'size');
      else if (line.startsWith('=ypart ')) { partBegin = number(line, 'begin'); partEnd = number(line, 'end'); }
      else if (line.startsWith('=yend ')) declared = number(line, 'size');
      else {
        const chunk = decodeYenc(line);
        length += chunk.length;
        if (length > 8 * 1024 * 1024) throw new Error('Archive lookahead article exceeds its bounded read budget.');
        chunks.push(chunk);
      }
    });
    signal.throwIfAborted();
    const bytes = Buffer.concat(chunks);
    const file = { ...first, segments: first.segments.map(segment => ({ ...segment })) };
    if ((partBegin && partBegin !== 1) || (declared && declared !== bytes.length)
      || !applyYencByteLayout(file, { decodedSize, partBegin, partEnd, firstBytes: bytes.length })
      || file.segments[0].decodedBytes !== bytes.length) return { kind: 'unknown' };
    return { ...inspectArchiveHeader(bytes.subarray(0, 65536)), header: {
      file: first, scope: playbackScope(settings), bytes, decodedSize, partBegin, partEnd
    } };
  } finally { client.close(); }
}

function terminalArchiveCode(error) {
  const code = error?.unavailableCode || error?.code;
  return code === 'ARCHIVE_ENCRYPTED' || code === 'ARCHIVE_UNSUPPORTED' ? code : null;
}

export function applyYencByteLayout(posted, { decodedSize, partBegin = 0, partEnd = 0, firstBytes = 0 }) {
  const total = Number(decodedSize), partSize = partEnd >= partBegin && partBegin > 0 ? partEnd - partBegin + 1 : Number(firstBytes);
  if (!posted?.segments?.length || !Number.isSafeInteger(total) || total <= 0 || !Number.isSafeInteger(partSize) || partSize <= 0) return false;
  posted.segments.forEach((segment, index) => { segment.decodedBytes = Math.min(partSize, Math.max(0, total - index * partSize)); });
  return posted.segments.every(segment => segment.decodedBytes > 0) && posted.segments.reduce((sum, segment) => sum + segment.decodedBytes, 0) === total;
}
function nzbFiles(xml, openingOffsets) {
  return [...xml.matchAll(/<file\s+([^>]*)>([\s\S]*?)<\/file>/gi)].map(match => {
    const [tag, attrs, file] = match;
    const offsets = openingOffsets && [];
    const contentOffset = offsets && match.index + tag.length - file.length - '</file>'.length;
    const parsed = {
      subject: entityDecode((attrs.match(/\bsubject="([^"]*)"/i) || [, ''])[1]),
      segments: [...file.matchAll(/<segment\b([^>]*)>([\s\S]*?)<\/segment>/gi)].map(segment => {
        const [element, segmentAttrs, id] = segment;
        const number = Number((segmentAttrs.match(/\bnumber="(\d+)"/i) || [, ''])[1]);
        const bytes = Number((segmentAttrs.match(/\bbytes="(\d+)"/i) || [, ''])[1]);
        if (offsets && number >= 1 && number <= 12 && id.trim()) {
          offsets[number - 1] ??= contentOffset + segment.index + element.length;
        }
        return { number, ...(bytes > 0 ? { bytes } : {}), id: entityDecode(id.trim()) };
      }).filter(segment => segment.number > 0).sort((a, b) => a.number - b.number)
    };
    if (offsets) openingOffsets.set(parsed, offsets);
    return parsed;
  });
}
function videosFrom(files) { return files.filter(file => /\.(mkv|mp4|m4v|mov|webm)(?:\"|\s|$)/i.test(file.subject) && file.segments.length).sort((a, b) => b.segments.length - a.segments.length); }
export function videoFile(xml) { return videosFrom(nzbFiles(xml))[0]; }
function archivesFrom(files) { return files.filter(file => /(?:\.part\d+\.rar|\.rar|\.r\d\d|\.7z(?:\.\d{3})?|\.zip(?:\.\d{3})?|\.z\d\d)(?:\"|\s|$)/i.test(file.subject) && file.segments.length); }
export function archiveFiles(xml) { return archivesFrom(nzbFiles(xml)); }
export function decodeYenc(line) {
  const bytes = Buffer.allocUnsafe(line.length);
  let written = 0;
  for (let i = 0; i < line.length; i++) {
    let code = line.charCodeAt(i);
    if (code === 61 && i + 1 < line.length) code = line.charCodeAt(++i) - 64;
    bytes[written++] = (code - 42 + 256) & 255;
  }
  return bytes.subarray(0, written);
}
export function yencName(line) { return (line.match(/^=ybegin\s+.*\bname=(.+)$/i) || [])[1]; }
export function videoType(subject) { const ext = (subject.match(/\.(mkv|mp4|m4v|mov|webm)(?:\"|\s|$)/i) || [])[1]?.toLowerCase(); return ({ mp4: 'video/mp4', m4v: 'video/x-m4v', mov: 'video/mp4', webm: 'video/webm', mkv: 'video/x-matroska' })[ext] || 'application/octet-stream'; }
export function playableMediaHeader(subject, header) {
  const extension = (String(subject).match(/\.(mkv|mp4|m4v|mov|webm)(?:\"|\s|$)/i) || [])[1]?.toLowerCase();
  if (extension === 'mkv' || extension === 'webm') return header?.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) || false;
  if (['mp4', 'm4v', 'mov'].includes(extension)) { const marker = header?.indexOf(Buffer.from('ftyp')) ?? -1; return marker >= 4 && marker <= 32; }
  return false;
}
export async function orderedPrefetch(items, concurrency, load, consume) {
  const width = Math.max(1, Math.min(items.length || 1, Number(concurrency) || 1));
  const loadOnLane = (index, lane) => {
    const loading = Promise.resolve().then(() => load(items[index], index, lane));
    void loading.catch(() => {});
    return loading;
  };
  const pending = Array.from({ length: width }, (_, lane) => loadOnLane(lane, lane));
  for (let index = 0; index < items.length; index++) {
    const lane = index % width;
    const value = await pending[lane];
    const next = index + width;
    pending[lane] = next < items.length ? loadOnLane(next, lane) : null;
    await consume(value);
  }
}
export async function streamPostedFile(posted, settings, consume, connect = connectNntp, prefetchedSegments = new Map()) {
  const count = Math.min(Math.max(1, Number(settings.maxConnections) || 4), 12, posted.segments.length);
  const clients = [];
  try {
    const connections = await Promise.allSettled(Array.from({ length: count }, () => connect(settings)));
    for (const connection of connections) if (connection.status === 'fulfilled') clients.push(connection.value);
    const failed = connections.find(connection => connection.status === 'rejected');
    if (failed) throw failed.reason;
    await orderedPrefetch(posted.segments, count, async (segment, index, lane) => {
      if (prefetchedSegments.has(index)) return prefetchedSegments.get(index);
      for (let attempt = 0; attempt < 2; attempt++) {
        const chunks = [];
        try {
          await clients[lane].body(segment.id, line => { if (!line.startsWith('=y')) chunks.push(decodeYenc(line)); });
          return Buffer.concat(chunks);
        } catch (error) {
          clients[lane].close();
          if (attempt) throw error;
          clients[lane] = await connect(settings);
        }
      }
    }, consume);
  } finally { for (const client of clients) client.close(); }
}

export function postedFileByteLayout(posted) {
  if (!posted?.segments?.length || posted.segments.some(segment => !Number.isInteger(Number(segment.decodedBytes)) || Number(segment.decodedBytes) <= 0)) return null;
  const offsets = [0];
  for (const segment of posted.segments) offsets.push(offsets.at(-1) + Number(segment.decodedBytes));
  return { total: offsets.at(-1), offsets };
}

export async function writePostedFileRange(posted, start, end, load, consume, { shouldContinue = () => true, concurrency = 1 } = {}) {
  const layout = postedFileByteLayout(posted);
  if (!layout) throw new Error('This post does not include byte-range metadata.');
  const first = Math.max(0, Math.min(layout.total - 1, Number(start) || 0));
  const last = Math.max(first, Math.min(layout.total - 1, Number(end) || 0));
  const indexes = posted.segments.flatMap((segment, index) => layout.offsets[index] <= last && layout.offsets[index + 1] > first ? [index] : []);
  await orderedPrefetch(indexes, concurrency, async index => {
    if (!shouldContinue()) return null;
    return { index, chunk: await load(posted.segments[index], index) };
  }, async loaded => {
    if (!loaded || !shouldContinue()) return;
    const { index, chunk } = loaded;
    if (chunk.length !== posted.segments[index].decodedBytes) throw new Error('Usenet segment size did not match its yEnc byte metadata.');
    const from = Math.max(0, first - layout.offsets[index]);
    const to = Math.min(chunk.length, last - layout.offsets[index] + 1);
    if (to > from) await consume(chunk.subarray(from, to));
  });
}

export function createPlaybackPlanCache({ ttl = 30 * 60 * 1000, maximum = 50, now = Date.now } = {}) {
  const entries = new Map();
  const mediaKey = media => offlineMediaKey(media);
  const key = (media, variant = '') => {
    const id = mediaKey(media);
    return id ? `${id}\0${variant}` : '';
  };
  return {
    get(media, variant) {
      const id = key(media, variant), entry = entries.get(id);
      if (!id || !entry || entry.expires <= now()) { if (id) entries.delete(id); return null; }
      entries.delete(id); entries.set(id, entry);
      return entry.value;
    },
    set(media, value, variant) {
      const id = key(media, variant); if (!id) return;
      entries.delete(id); entries.set(id, { value, expires: now() + ttl });
      while (entries.size > maximum) entries.delete(entries.keys().next().value);
    },
    delete(media) {
      const prefix = `${mediaKey(media)}\0`;
      if (prefix.length > 1) for (const id of entries.keys()) if (id.startsWith(prefix)) entries.delete(id);
    }
  };
}
function filename(subject, fallback) { return (subject.match(/([^/\\\"]+\.(?:part\d+\.rar|rar|r\d\d|7z(?:\.\d{3})?|zip(?:\.\d{3})?|z\d\d|mkv|mp4|m4v|mov|webm))/i) || [, fallback])[1].replace(/[^a-z0-9._ -]/gi, '_'); }
export function archiveFilenames(archives) {
  const names = archives.map(archive => filename(archive.subject, 'archive.rar'));
  const first = names.find(name => /\.part0*1\.rar$/i.test(name)) || names.find(name => /\.rar$/i.test(name));
  if (!first) return names;
  if (names.some(name => /\.r\d\d$/i.test(name))) {
    const base = first.replace(/(?:\.part0*1)?\.rar$/i, '');
    return names.map(name => {
      const continuation = name.match(/\.r(\d\d)$/i);
      return continuation ? `${base}.r${continuation[1]}` : /\.rar$/i.test(name) ? `${base}.rar` : name;
    });
  }
  const base = first.replace(/\.part0*1\.rar$/i, '');
  return names.map(name => {
    const part = name.match(/\.part0*(\d+)\.rar$/i);
    return part ? `${base}.part${String(Number(part[1])).padStart(2, '0')}.rar` : name;
  });
}
async function run(command, args, cwd, job) {
  const controller = new AbortController();
  const removeQueuedCancel = job ? onDownloadCancel(job, () => controller.abort()) : () => {};
  let release = () => {};
  try {
    if (command === 'ffmpeg') release = await conversionAdmission.acquire({ foreground: !job?.backgroundConversion, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]) });
    removeQueuedCancel();
    return await new Promise((resolve, reject) => {
  throwIfDownloadCancelled(job);
  const child = spawn(command, args, { cwd }); let stderr = '', settled = false;
  const removeCancelHandler = job ? onDownloadCancel(job, () => child.kill('SIGTERM')) : () => {};
  const finish = callback => value => { if (settled) return; settled = true; removeCancelHandler(); callback(value); };
  child.stderr.on('data', data => stderr += data);
  child.on('error', finish(reject));
  child.on('close', finish(code => {
    try { throwIfDownloadCancelled(job); } catch (error) { reject(error); return; }
    code === 0 ? resolve() : reject(new Error(`${command} failed: ${stderr.trim() || `exited ${code}`}`));
  }));
});
  } finally { removeQueuedCancel(); release(); }
}
function runOutput(command, args, cwd, signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const child = spawn(command, args, { cwd });
    let stdout = '', stderr = '';
    const abort = () => child.kill('SIGKILL');
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    child.stdout.on('data', data => stdout += data);
    child.stderr.on('data', data => stderr += data);
    child.on('error', error => { signal?.removeEventListener('abort', abort); reject(error); });
    child.on('close', code => {
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) reject(signal.reason);
      else if (code === 0) resolve(stdout);
      else reject(new Error(`${command} failed: ${stderr.trim() || `exited ${code}`}`));
    });
  });
}
function withPlaybackSignal(pending, signal) {
  if (!signal) return pending;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(pending).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort();
  });
}
async function runPlaybackProbe(job, settings, args) {
  settings.signal?.throwIfAborted();
  if (!settings.preflight || !job.torrentSource) return runOutput('ffprobe', args, undefined, settings.signal);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(Object.assign(new Error('Torrent source inspection timed out.'), { code: 'PLAYBACK_PROBE_TIMEOUT' })), 20000);
  const signal = settings.signal ? AbortSignal.any([settings.signal, controller.signal]) : controller.signal;
  try { return await runOutput('ffprobe', args, undefined, signal); }
  finally { clearTimeout(timeout); }
}
// Prefer unprivileged render nodes, but some appliance distributions expose
// only the primary DRM card. The entrypoint grants the app either device's
// host group before dropping privileges.
const VAAPI_DEVICES = [
  ...Array.from({ length: 8 }, (_, index) => `/dev/dri/renderD${128 + index}`),
  ...Array.from({ length: 8 }, (_, index) => `/dev/dri/card${index}`)
];
let videoAccelerationDetection;
export async function detectVideoAcceleration({ devices = VAAPI_DEVICES, exists = existsSync, execute = runOutput, probeTimeoutMs = 5000 } = {}) {
  if (exists('/dev/nvidia0')) {
    const controller = new AbortController();
    let timeout;
    try {
      const probe = Promise.resolve(execute('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=size=320x240:rate=1', '-frames:v', '1', '-c:v', 'h264_nvenc', '-f', 'null', '-'], undefined, controller.signal));
      void probe.catch(() => {});
      await Promise.race([probe, new Promise((_, reject) => {
        timeout = setTimeout(() => { controller.abort(); reject(new Error('NVENC probe timed out')); }, probeTimeoutMs);
      })]);
      return { kind: 'nvenc' };
    } catch {}
    finally { clearTimeout(timeout); }
  }
  for (const device of devices) {
    if (!exists(device)) continue;
    const controller = new AbortController();
    let timeout;
    try {
      const probe = Promise.resolve(execute('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-vaapi_device', device, '-f', 'lavfi', '-i', 'color=size=128x128:rate=1', '-frames:v', '1', '-vf', 'format=nv12,hwupload', '-c:v', 'h264_vaapi', '-f', 'null', '-'], undefined, controller.signal));
      void probe.catch(() => {});
      await Promise.race([probe, new Promise((_, reject) => {
        timeout = setTimeout(() => { controller.abort(); reject(new Error(`VAAPI probe timed out for ${device}`)); }, probeTimeoutMs);
      })]);
      return { kind: 'vaapi', device };
    } catch {}
    finally { clearTimeout(timeout); }
  }
  return null;
}
function availableVideoAcceleration() {
  videoAccelerationDetection ||= detectVideoAcceleration();
  return videoAccelerationDetection;
}
export async function writeStreamToResponse(stream, res, { end = true } = {}) {
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (res.write(chunk) === false && res.waitForDrain) await res.waitForDrain();
  }
  if (end) res.end();
  return bytes;
}
export function conversionSucceeded(code, stderr = '', bytes = 1, { httpReconnect = false } = {}) {
  let recoveredRead = false;
  const errors = String(stderr).split('\n').filter(line => {
    if (httpReconnect && /^\[http @ 0x[\da-f]+\] Stream ends prematurely at \d+, should be \d+\s*$/i.test(line)) {
      recoveredRead = true;
      return false;
    }
    if (recoveredRead && /^\s*Last message repeated \d+ times?\s*$/.test(line)) return false;
    recoveredRead = false;
    return line.trim();
  });
  // With HTTP reconnect enabled, the disconnect itself is recoverable. Exhausted
  // retries still emit a demuxer read/I/O error, which must fail the conversion.
  return code === 0 && errors.length === 0 && bytes > 0;
}
async function extractedVideo(directory) { const names = await readdir(directory, { recursive: true }); return names.find(name => /\.(mkv|mp4|m4v|mov|webm)$/i.test(name)); }
export function seekPlaybackStrategy(strategy, start = 0) {
  return start > 0 ? 'transcode' : strategy;
}
export function playbackAccelerationLabel(strategy, toneMap = false, acceleration = null) {
  if (['raw', 'remux'].includes(strategy)) return 'Not needed · video stream copy';
  if (acceleration?.kind === 'nvenc') return toneMap ? 'GPU · NVENC encode + CPU HDR tone mapping' : 'GPU · NVENC encode';
  if (acceleration?.kind === 'vaapi') return toneMap ? 'GPU encode · CPU HDR tone mapping' : 'GPU · VAAPI decode + encode';
  return toneMap ? 'CPU · HDR tone mapping' : 'CPU · software transcode';
}
export function playbackNeedsToneMapping(job) {
  // Prepared browser copies already went through tone mapping when downloaded.
  const source = job.sourcePath || job.path || '';
  return releaseDynamicRange(job.release) !== 'sdr' && !source.endsWith('.browser.mp4');
}
async function configurePlaybackAcceleration(job, strategy, toneMap = false, interpolate = false) {
  const acceleration = interpolate || ['raw', 'remux'].includes(strategy) ? null : await availableVideoAcceleration();
  const label = interpolate ? 'CPU · 60 FPS motion interpolation' : playbackAccelerationLabel(strategy, toneMap, acceleration);
  if (job.videoAcceleration !== label) {
    job.videoAcceleration = label;
    jobEvent(job, 'acceleration', label);
  }
  return acceleration;
}
export function ffmpegArgs(strategy, input, output, fragmented = false, start = 0, untaggedAudioTrack = 2, seekableInput = false, toneMap = false, acceleration = null, repairVideoFrameRate = null, frameInterpolation = false) {
  const fallbackIndex = Math.min(7, Math.max(0, (Number(untaggedAudioTrack) || 2) - 1));
  const englishMetadataMaps = [
    '0:a:m:language:eng:?', '0:a:m:language:en:?', '0:a:m:language:en-US:?', '0:a:m:language:en-GB:?',
    '0:a:m:title:English:?', '0:a:m:title:english:?', '0:a:m:title:ENG:?',
    '0:a:m:handler_name:English:?', '0:a:m:handler_name:english:?', '0:a:m:handler_name:ENG:?'
  ];
  const audioMaps = [...englishMetadataMaps, ...(fallbackIndex ? [`0:a:${fallbackIndex}?`] : []), '0:a:0?'];
  const seek = start > 0 ? ['-ss', String(start)] : [];
  // Resume an interrupted range response before the demuxer sees a short packet.
  // Without this, a transient source disconnect can corrupt otherwise valid HLS.
  const reconnect = /^https?:\/\//i.test(input)
    ? ['-reconnect', '1', '-reconnect_delay_max', '2', '-rw_timeout', '15000000'] : [];
  const repairRate = Number(repairVideoFrameRate);
  const repairTimeline = Number.isFinite(repairRate) && repairRate > 0;
  const transcodeVideo = strategy !== 'remux' || toneMap || repairTimeline || frameInterpolation;
  const vaapi = transcodeVideo && !frameInterpolation && acceleration?.kind === 'vaapi';
  const nvenc = transcodeVideo && !frameInterpolation && acceleration?.kind === 'nvenc';
  const nvdec = nvenc && acceleration.decoder && !repairTimeline;
  const cudaFrames = nvdec && acceleration.cudaFrames;
  const hardwareInputArgs = vaapi ? toneMap ? ['-vaapi_device', acceleration.device] : ['-hwaccel', 'vaapi', '-hwaccel_device', acceleration.device, '-hwaccel_output_format', 'vaapi']
    : nvdec ? ['-c:v:0', acceleration.decoder, ...(cudaFrames ? ['-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda'] : [])] : [];
  const filters = [
    ...(repairTimeline ? [`fps=${repairRate}:round=near`] : []),
    ...(toneMap ? [`zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=${vaapi ? 'nv12,hwupload' : 'yuv420p'}`] : vaapi ? ['scale_vaapi=format=nv12'] : []),
    ...(frameInterpolation ? ['minterpolate=fps=60:mi_mode=mci'] : [])
  ];
  const filter = filters.join(',');
  const filterArgs = filter ? ['-vf', filter] : [];
  const colorArgs = toneMap ? ['-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709'] : [];
  const videoCodecArgs = !transcodeVideo
    ? ['-c:v', 'copy']
    : vaapi
      ? ['-c:v', 'h264_vaapi', '-rc_mode', 'CQP', '-qp', '22']
      : nvenc
        ? ['-c:v', 'h264_nvenc', '-preset', 'p4', '-tune', 'hq', '-rc', 'vbr', '-cq', '22', '-b:v', '0', '-pix_fmt', cudaFrames ? 'cuda' : 'yuv420p']
        : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p'];
  return ['-y', '-loglevel', 'error', ...hardwareInputArgs, ...reconnect, ...(seekableInput ? seek : []), '-i', input, ...(!seekableInput ? seek : []), '-map', '0:v:0', ...audioMaps.flatMap(map => ['-map', map]), ...filterArgs, ...colorArgs, ...videoCodecArgs, '-c:a', 'aac', '-b:a', '192k', '-disposition:a', '0', '-disposition:a:0', 'default', '-movflags', fragmented ? 'frag_keyframe+empty_moov+default_base_moof' : '+faststart', ...(fragmented ? ['-f', 'mp4'] : []), output];
}
export function audioAwarePlaybackStrategy(suggested, streams = []) {
  return suggested === 'raw' && streams.filter(stream => stream.codec_type === 'audio').length > 1 ? 'remux' : suggested;
}
function describeVideoHandling(strategy, forceTranscode = false) {
  return !forceTranscode && ['raw', 'remux'].includes(strategy)
    ? 'Video preserved · no video re-encode'
    : 'Video re-encoded to H.264 · standard conversion';
}
async function cachedPlaybackStrategy(path, release) {
  const suggested = playbackStrategy(path, release);
  try {
    const probe = JSON.parse(await runOutput('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,pix_fmt:stream_tags=language', '-of', 'json', path]));
    const video = probe.streams?.find(stream => stream.codec_type === 'video');
    if (video?.codec_name !== 'h264' || video?.pix_fmt !== 'yuv420p') return 'transcode';
    return audioAwarePlaybackStrategy(suggested, probe.streams);
  } catch { return suggested; }
}
export function assertCompleteEpisodeDuration(actualDuration, expectedDuration) {
  if (Number.isFinite(expectedDuration) && expectedDuration > 0
    && Number.isFinite(actualDuration) && actualDuration > 0
    && actualDuration < expectedDuration * 0.5) {
    throw Object.assign(new Error('This video is much shorter than the expected episode runtime. Trying another release.'), { code: 'INVALID_MEDIA_DURATION' });
  }
}
async function validatePreparedEpisode(job, path) {
  if (job.media?.type !== 'tv' || !(job.media.durationHint > 0)) return;
  const probe = JSON.parse(await runOutput('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'json', path]));
  assertCompleteEpisodeDuration(Number(probe.format?.duration), Number(job.media.durationHint));
}
export async function optimizeCachedVideo(job, path, settings = {}) {
  await validatePreparedEpisode(job, path);
  const inspection = await inspectPlaybackSource(path, job.untaggedAudioTrack, { fullTimeline: true, repairVideoTimeline: Boolean(settings.repairVideoTimeline) });
  if (job.requireEnglishTrack && !hasEnglishAudioTrack(inspection.tracks)) {
    throw Object.assign(new Error('This release has no identified English audio track. Trying another release.'), { code: 'NO_ENGLISH_AUDIO' });
  }
  const repairVideoFrameRate = inspection.repairVideoFrameRate || null;
  if (repairVideoFrameRate) jobEvent(job, 'timeline-repair', 'A video timestamp hole was found. Rebuilding the missing interval against the audio clock.');
  const strategy = repairVideoFrameRate ? 'transcode' : await cachedPlaybackStrategy(path, job.release);
  const toneMap = releaseDynamicRange(job.release) !== 'sdr';
  // Timeline interpolation is a software filter; keep hardware frames out of
  // this rare repair path so it behaves consistently on every host.
  const acceleration = repairVideoFrameRate ? null : await configurePlaybackAcceleration(job, strategy, toneMap);
  // The encoder probe cannot establish support for decoding this source codec.
  const selectedAcceleration = acceleration?.kind === 'vaapi' && !['h264', 'hevc'].includes(inspection.videoCodec)
    ? null : acceleration;
  if (selectedAcceleration !== acceleration) {
    job.videoAcceleration = playbackAccelerationLabel(strategy, toneMap, null);
    jobEvent(job, 'acceleration', job.videoAcceleration);
  }
  if (repairVideoFrameRate) job.videoAcceleration = playbackAccelerationLabel(strategy, toneMap, null);
  job.videoHandling = describeVideoHandling(strategy, toneMap);
  if (strategy === 'raw') return { path, mime: videoType(path), videoAcceleration: job.videoAcceleration, timelineValidated: true, decodeValidated: true };
  if (repairVideoFrameRate || job.offlineDownload) {
    const browserPath = `${path}.browser.mp4`;
    await run('ffmpeg', ffmpegArgs(strategy, path, browserPath, false, 0, job.untaggedAudioTrack, false, toneMap, selectedAcceleration, repairVideoFrameRate), job.directory || ROOT, job);
    await validatePreparedEpisode(job, browserPath);
    await inspectPlaybackSource(browserPath, job.untaggedAudioTrack, { fullTimeline: true });
    return { path: browserPath, mime: 'video/mp4', strategy: 'raw', videoAcceleration: job.videoAcceleration, timelineValidated: true, decodeValidated: true, timelineRepaired: Boolean(repairVideoFrameRate) };
  }
  return { sourcePath: path, mime: 'video/mp4', mode: 'cached-convert', strategy, videoAcceleration: job.videoAcceleration, timelineValidated: true, decodeValidated: true };
}
export async function audioSafeOfflineRecord(record, inspectStrategy = cachedPlaybackStrategy) {
  if (record.mode !== 'cached' || !record.path) return record;
  if (record.strategy === 'raw' && record.mime === 'video/mp4') return record;
  const strategy = await inspectStrategy(record.path, record.release);
  return strategy === 'raw' ? record : { ...record, mode: 'cached-convert', sourcePath: record.path, mime: 'video/mp4', strategy };
}

export function createPostedSegmentLoader(posted, settings, prefetchedSegments = new Map(), connect = connectNntp, maximumCacheBytes = 16 * 1024 * 1024) {
  const layout = postedFileByteLayout(posted);
  const maxArticleAttempts = 6;
  const width = Math.min(Math.max(1, Number(settings.maxConnections) || 4), 24, posted.segments.length);
  const lanes = Array.from({ length: width }, () => ({ client: null, tail: Promise.resolve(), pending: 0 }));
  const prefetched = new Map(prefetchedSegments);
  let cachedBytes = [...prefetched.values()].reduce((total, bytes) => total + bytes.length, 0);
  const remember = (index, bytes) => {
    if (bytes.length > maximumCacheBytes) return;
    prefetched.set(index, bytes); cachedBytes += bytes.length;
    while (cachedBytes > maximumCacheBytes && prefetched.size) {
      const oldest = prefetched.keys().next().value;
      cachedBytes -= prefetched.get(oldest).length; prefetched.delete(oldest);
    }
  };
  const inflight = new Map();
  let nextLane = 0;
  const load = (segment, index) => {
    if (prefetched.has(index)) return Promise.resolve(prefetched.get(index));
    if (inflight.has(index)) return inflight.get(index);
    // A seek may arrive while one connection is still draining a slow article.
    // Prefer idle/shorter queues rather than pinning it to that connection.
    let selected = nextLane;
    for (let offset = 1; offset < lanes.length; offset++) {
      const candidate = (nextLane + offset) % lanes.length;
      if (lanes[candidate].pending < lanes[selected].pending) selected = candidate;
    }
    nextLane = (selected + 1) % lanes.length;
    const lane = lanes[selected];
    lane.pending++;
    const pending = lane.tail.then(async () => {
      clearTimeout(lane.idleTimer);
      for (let attempt = 0; attempt < maxArticleAttempts; attempt++) {
        const chunks = [];
        try {
          lane.client ||= await connect(settings);
          let fileSize = null, partBegin = null, partEnd = null, partSize = null;
          const number = (line, key) => Number(line.match(new RegExp(`\\b${key}=(\\d+)`))?.[1]);
          await lane.client.body(segment.id, line => {
            if (line.startsWith('=ybegin ')) fileSize = number(line, 'size');
            else if (line.startsWith('=ypart ')) { partBegin = number(line, 'begin'); partEnd = number(line, 'end'); }
            else if (line.startsWith('=yend ')) partSize = number(line, 'size');
            else chunks.push(decodeYenc(line));
          });
          const decoded = Buffer.concat(chunks);
          // A successful BODY response can still contain the wrong article.
          // Validate inside the retry boundary, before any bytes reach FFmpeg.
          if ((segment.decodedBytes != null && decoded.length !== segment.decodedBytes)
            || (partSize !== null && partSize !== decoded.length)
            || (layout && ((fileSize !== null && fileSize !== layout.total)
              || (partBegin !== null && partBegin !== layout.offsets[index] + 1)
              || (partEnd !== null && partEnd !== layout.offsets[index + 1])))) {
            throw Object.assign(new Error('Usenet segment did not match its yEnc byte metadata.'), { code: 'INVALID_USENET_ARTICLE' });
          }
          remember(index, decoded);
          try { settings.onProviderArticleLoaded?.(decoded.length); } catch { /* diagnostics cannot invalidate a good article */ }
          lane.idleTimer = setTimeout(() => { lane.client?.close(); lane.client = null; }, 1000);
          lane.idleTimer.unref();
          return decoded;
        } catch (error) {
          lane.client?.discard?.(); lane.client?.close(); lane.client = null;
          // Invalid bodies can recur across fresh connections. Keep retries
          // bounded without extending the existing connection-error budget.
          if (attempt === maxArticleAttempts - 1 || (error.code !== 'INVALID_USENET_ARTICLE' && attempt >= 1)) throw error;
        }
      }
    });
    lane.tail = pending.then(() => { lane.pending--; }, () => { lane.pending--; });
    inflight.set(index, pending);
    void pending.finally(() => { if (inflight.get(index) === pending) inflight.delete(index); }).catch(() => {});
    return pending;
  };
  return {
    load,
    concurrency: width,
    async close() {
      await Promise.all(lanes.map(lane => lane.tail));
      for (const lane of lanes) { clearTimeout(lane.idleTimer); lane.client?.close(); }
    }
  };
}

export function progressiveArchiveVolumes(archives) {
  const names = archiveFilenames(archives);
  if (names.length === 1 && /\.(7z|zip|rar)$/i.test(names[0])) return archives;
  const volumes = names.map((name, index) => {
    let match = /^(.*\.7z)\.(\d{3,})$/i.exec(name);
    if (!match) match = /^(.*)\.part(\d+)\.rar$/i.exec(name);
    if (match) return { base: match[1], number: Number(match[2]), file: archives[index] };
    match = /^(.*)\.(rar|r\d{2})$/i.exec(name);
    return match ? { base: match[1], number: match[2].toLowerCase() === 'rar' ? 1 : Number(match[2].slice(1)) + 2, file: archives[index] } : null;
  });
  if (!volumes.length || volumes.some(volume => !volume || volume.base !== volumes[0].base)) return null;
  volumes.sort((a, b) => a.number - b.number);
  return volumes.every((volume, index) => volume.number === index + 1) ? volumes.map(volume => volume.file) : null;
}

export async function openArchiveByteInput(archives, settings, connect = connectNntp, onSourceError = () => {}, prefetchedHeader = null) {
  const ordered = progressiveArchiveVolumes(archives);
  if (!ordered) throw new Error('This archive layout requires full download and extraction.');
  const controller = new AbortController();
  const signal = settings.signal ? AbortSignal.any([settings.signal, controller.signal]) : controller.signal;
  const nextSettings = { ...settings, signal };
  const files = ordered.map(file => ({ ...file, segments: file.segments.map(segment => ({ ...segment })) }));
  const loaders = new Map();
  let closing;
  async function inspect(file) {
    if (file === files[0] && prefetchedHeader?.file === ordered[0] && prefetchedHeader.scope === playbackScope(settings)) {
      const { bytes, decodedSize, partBegin, partEnd } = prefetchedHeader;
      if (applyYencByteLayout(file, { decodedSize, partBegin, partEnd, firstBytes: bytes.length })
        && file.segments[0].decodedBytes === bytes.length) return bytes;
    }
    const client = await connect(nextSettings), chunks = [];
    let decodedSize = 0, partBegin = 0, partEnd = 0, declared = 0;
    const number = (line, key) => Number(line.match(new RegExp(`\\b${key}=(\\d+)`))?.[1]) || 0;
    try {
      await client.body(file.segments[0].id, line => {
        if (line.startsWith('=ybegin ')) decodedSize = number(line, 'size');
        else if (line.startsWith('=ypart ')) { partBegin = number(line, 'begin'); partEnd = number(line, 'end'); }
        else if (line.startsWith('=yend ')) declared = number(line, 'size');
        else chunks.push(decodeYenc(line));
      });
      const first = Buffer.concat(chunks);
      if ((partBegin && partBegin !== 1) || (declared && declared !== first.length) || !applyYencByteLayout(file, { decodedSize, partBegin, partEnd, firstBytes: first.length }) || file.segments[0].decodedBytes !== first.length) throw new Error('Archive byte layout is not usable for progressive playback.');
      return first;
    } finally { client.close(); }
  }
  async function close() {
    if (!closing) { controller.abort(); closing = Promise.all([...loaders.values()].map(loader => loader.close())).then(() => {}); }
    return closing;
  }
  try {
    // Independent endpoint articles can open together. Abort the other request
    // on failure, then settle both so no header client escapes failed opening.
    let openingError;
    const endpoints = files.length > 1 ? [files[0], files.at(-1)] : [files[0]];
    const inspected = await Promise.allSettled(endpoints.map(file => inspect(file).catch(error => {
      openingError ||= error;
      controller.abort(error);
      throw error;
    })));
    if (openingError) throw openingError;
    const first = inspected[0].value, last = inspected.at(-1).value;
    const volumeSize = postedFileByteLayout(files[0]).total;
    for (let index = 1; index < files.length - 1; index++) {
      // Supported split sets use equal-sized volumes except the last. Each article
      // is checked against these offsets by the normal validated segment loader.
      if (!applyYencByteLayout(files[index], { decodedSize: volumeSize, firstBytes: first.length })) throw new Error('Archive volume sizes require full download.');
    }
    const offsets = [0];
    for (const file of files) offsets.push(offsets.at(-1) + postedFileByteLayout(file).total);
    if (!Number.isSafeInteger(offsets.at(-1))) throw new Error('Archive size exceeds the supported range.');
    const headers = new Map([[0, first], [files.length - 1, last]]);
    for (const [index, bytes] of headers) resumeSegments.set(files[index], 0, bytes);
    const getLoader = async index => {
      if (loaders.has(index)) { const loader = loaders.get(index); loaders.delete(index); loaders.set(index, loader); return loader; }
      while (loaders.size >= 3) { const oldest = loaders.keys().next().value; await loaders.get(oldest).close(); loaders.delete(oldest); }
      const loader = createPostedSegmentLoader(files[index], nextSettings, headers.has(index) ? new Map([[0, headers.get(index)]]) : new Map(), connect, 8 * 1024 * 1024);
      loaders.set(index, loader); return loader;
    };
    // The extractor makes one range request at a time. Serialize defensively so
    // cache eviction cannot close a loader while another request still uses it.
    let reads = Promise.resolve();
    // Cached reads do not touch loaders, so they need not queue behind a
    // cancelled probe's still-draining provider request.
    function cachedRange(start, end) {
      const chunks = [];
      for (let index = 0; index < files.length && offsets[index] <= end; index++) {
        if (offsets[index + 1] <= start) continue;
        const layout = postedFileByteLayout(files[index]);
        const first = Math.max(0, start - offsets[index]), last = Math.min(end, offsets[index + 1] - 1) - offsets[index];
        for (let part = 0; part < files[index].segments.length && layout.offsets[part] <= last; part++) {
          if (layout.offsets[part + 1] <= first) continue;
          const bytes = resumeSegments.get(files[index], part);
          if (!bytes) return null;
          chunks.push(bytes.subarray(Math.max(0, first - layout.offsets[part]), Math.min(bytes.length, last - layout.offsets[part] + 1)));
        }
      }
      return Buffer.concat(chunks);
    }
    const width = Math.max(1, Math.floor(Number(settings.maxConnections) || 4));
    const available = Math.max(1, width - (width >= 8 ? 2 : width >= 3 ? 1 : 0));
    return {
      size: offsets.at(-1), volumeOffsets: offsets, close,
      headerConcurrency: Math.min(8, available),
      readAheadBytes: Math.max(65536, Math.min(8 * 1024 * 1024, first.length * Math.min(12, available))),
      // Header inspection has independent clients and never evicts a range
      // loader that an extractor or video request may still be using.
      async readVolumeHeader(index, headerBytes) {
        let first;
        try {
          signal.throwIfAborted();
          first = headers.get(index) || await inspect(files[index]);
          signal.throwIfAborted();
          if (postedFileByteLayout(files[index]).total !== offsets[index + 1] - offsets[index]) throw new Error('Archive volume size differs from its inferred byte layout.');
        } catch (error) {
          // A failed header makes this byte input unusable. Stop its other
          // requests now, preserving the original failure through cancellation.
          error = signal.aborted ? signal.reason : error;
          controller.abort(error);
          onSourceError(error); throw error;
        }
        const length = Math.min(headerBytes, offsets[index + 1] - offsets[index]);
        return first.length >= length ? first.subarray(0, length)
          : this.read(offsets[index], offsets[index] + length - 1);
      },
      async read(start, end, requestSignal) {
        signal.throwIfAborted(); requestSignal?.throwIfAborted();
        const cached = cachedRange(start, end);
        if (cached) return cached;
        const result = reads.then(async () => {
          signal.throwIfAborted(); requestSignal?.throwIfAborted();
          const chunks = [];
          for (let index = 0; index < files.length && offsets[index] <= end; index++) {
            if (offsets[index + 1] <= start) continue;
            const loader = await getLoader(index);
            const load = (segment, part) => resumeSegments.load(files[index], part, () => loader.load(segment, part));
            await writePostedFileRange(files[index], Math.max(0, start - offsets[index]), Math.min(end, offsets[index + 1] - 1) - offsets[index], load,
              chunk => { chunks.push(chunk); }, { concurrency: loader.concurrency, shouldContinue: () => !signal.aborted && !requestSignal?.aborted });
          }
          signal.throwIfAborted(); requestSignal?.throwIfAborted();
          return Buffer.concat(chunks);
        });
        reads = result.catch(() => {});
        return result.catch(error => { onSourceError(error); throw error; });
      }
    };
  } catch (error) { await close(); throw error; }
}

async function progressiveSource(job, settings) {
  if (job.archiveSource && !job.archiveSource.closed && !job.archiveSource.failure) return job.archiveSource;
  if (job.archiveSourcePromise) return job.archiveSourcePromise;
  job.archiveSourcePromise = (async () => {
    await job.archiveSource?.close();
    const release = job.release, releaseKey = job.releaseKey || release;
    const input = await openArchiveByteInput(job.archives, settings, connectNntp,
      error => rejectPlaybackSource(job, settings, release, releaseKey, error), job.archiveHeader);
    delete job.archiveHeader;
    try {
      await mkdir(PLAYBACK_CACHE_ROOT, { recursive: true });
      const layout = await playbackPersistence.getArchiveLayout(job.archives, settings).catch(() => null);
      let source = await tryCreateStoredRarSource(input, { layout, overlapInspection: true, verify: async signal => {
        // Keep the archive's full-file CRC check, but run it after the first
        // playable segment instead of making a deep resume wait for its prefix.
        const checkSettings = { ...settings, signal };
        const checkInput = await openArchiveByteInput(job.archives, checkSettings, connectNntp,
          error => rejectPlaybackSource(job, checkSettings, release, releaseKey, error));
        let check;
        try {
          check = await createProgressiveArchiveSource(checkInput, { root: PLAYBACK_CACHE_ROOT, startupTimeoutMs: 120000 });
          const lease = check.retain();
          try { await check.completion; }
          finally { lease.close(); }
        } finally { if (check) await check.close(); else await checkInput.close(); }
      } });
      if (source) {
        // Metadata can use verified endpoints while the remaining headers load.
        // Persist only the complete mapping; playback has its own completion gate.
        void source.completion.then(async () => {
          if (source.closed || source.failure) return;
          if (!source.layoutReused) await playbackPersistence.setArchiveLayout(job.archives, settings, source.layout, job.media).catch(() => {});
          jobEvent(job, source.layoutReused ? 'archive-layout-reused' : 'archive-layout-validated',
            source.layoutReused ? 'Reused a validated archive layout after checking its endpoint headers.' : 'Validated the stored archive layout.', {
              volumes: source.layout.parts.length, headerConcurrency: input.headerConcurrency, readAheadBytes: input.readAheadBytes
            });
        }, async () => { await playbackPersistence.deleteArchiveLayout(job.archives, settings).catch(() => {}); });
      } else if (layout) await playbackPersistence.deleteArchiveLayout(job.archives, settings).catch(() => {});
      source ||= await createProgressiveArchiveSource(input, { root: PLAYBACK_CACHE_ROOT, startupTimeoutMs: 120000 });
      job.archiveSource = source;
      return source;
    } catch (error) {
      await playbackPersistence.deleteArchiveLayout(job.archives, settings).catch(() => {});
      await input.close(); throw error;
    }
  })();
  try { return await job.archiveSourcePromise; }
  finally { delete job.archiveSourcePromise; }
}

export async function openPostedRangeServer(job, settings, connect = connectNntp, options = {}) {
  if (job.torrentSource) return torrentStreaming.open(job.torrentSource, { signal: settings.signal, connect: true, media: job.media });
  if (job.progressiveArchive) return (await progressiveSource(job, settings)).retain(options);
  const posted = job.file, release = job.release, releaseKey = job.releaseKey || release;
  const layout = postedFileByteLayout(posted);
  if (!layout) return null;
  let deliveredArticles = 0, deliveredBytes = 0, speedSamples = 0, rangeWaitMs = 0, rangeBytes = 0;
  let measureProbeRange = options.measureProbeRange && job.diagnosticsEnabled;
  const meter = job.diagnosticsEnabled ? createArticleDeliveryMeter(sample => {
    speedSamples++;
    jobEvent(job, 'article-delivery', `Live Usenet articles: ${(sample.bytesPerSecond / 1_000_000).toFixed(1)} MB/s across ${sample.articles} articles over ${(sample.elapsedMs / 1000).toFixed(1)}s.`, { ...sample, release });
  }) : null;
  const observedSettings = meter ? { ...settings, onProviderArticleLoaded: bytes => {
    settings.onProviderArticleLoaded?.(bytes);
    deliveredArticles++; deliveredBytes += bytes; meter.record(bytes);
  } } : settings;
  const loader = createPostedSegmentLoader(posted, observedSettings, job.prefetchedSegments, connect);
  const load = (segment, index) => resumeSegments.load(posted, index, async () => {
    if (settings.usenetHost) {
      const cached = await playbackPersistence.getSegment(posted, index, settings).catch(() => null);
      if (cached) return cached;
    }
    const bytes = (await takeOpeningArticle(posted, index))?.bytes || await loader.load(segment, index);
    if (settings.usenetHost) playbackPersistence.setSegment(posted, index, settings, bytes);
    return bytes;
  });
  const server = createServer((req, res) => {
    void (async () => {
      if (!['GET', 'HEAD'].includes(req.method)) { res.writeHead(405, { allow: 'GET, HEAD' }); return res.end(); }
      const range = req.headers.range?.match(/^bytes=(\d*)-(\d*)$/);
      let start = range?.[1] ? Number(range[1]) : 0;
      let end = range?.[2] ? Number(range[2]) : layout.total - 1;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= layout.total || end < start) {
        res.writeHead(416, { 'content-range': `bytes */${layout.total}` }); return res.end();
      }
      end = Math.min(end, layout.total - 1);
      const partial = Boolean(range);
      res.writeHead(partial ? 206 : 200, {
        'content-type': videoType(job.file.subject),
        'content-length': end - start + 1,
        'accept-ranges': 'bytes',
        ...(partial ? { 'content-range': `bytes ${start}-${end}/${layout.total}` } : {})
      });
      if (req.method === 'HEAD') return res.end();
      let aborted = false; res.on('close', () => { aborted = true; });
      // A deeper queue than the real lane count delays new seeks behind reads
      // that FFprobe has already abandoned.
      let waitingSince = measureProbeRange && performance.now();
      await writePostedFileRange(posted, start, end, load, async chunk => {
        if (measureProbeRange) {
          rangeWaitMs += performance.now() - waitingSince;
          rangeBytes += chunk.length;
        }
        if (!res.write(chunk)) await waitForDrain(res);
        if (measureProbeRange) waitingSince = performance.now();
      }, { shouldContinue: () => !aborted, concurrency: loader.concurrency });
      if (!aborted) res.end();
    })().catch(error => {
      if (job.file === posted) rejectPlaybackSource(job, settings, release, releaseKey, error);
      if (res.headersSent) res.destroy(error); else { res.writeHead(500); res.end(); }
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}/video`,
    probeRangeStats: measureProbeRange ? () => {
      measureProbeRange = false;
      return { probeRangeWaitMs: Math.round(rangeWaitMs), probeRangeBytes: rangeBytes };
    } : undefined,
    async close() {
      try {
        await new Promise(resolve => server.close(resolve));
        await loader.close();
      } finally {
        try {
          meter?.flush();
          if (meter && !speedSamples) jobEvent(job, 'article-delivery', `Live source ended after ${deliveredArticles} fresh Usenet article${deliveredArticles === 1 ? '' : 's'}; too little continuous delivery to report a rate.`, { release, articles: deliveredArticles, bytes: deliveredBytes });
        } catch { /* diagnostics cannot fail session cleanup */ }
      }
    }
  };
}

function rejectPlaybackSource(job, settings, release, releaseKey, error) {
  if (!['INVALID_USENET_ARTICLE', 'USENET_ARTICLE_MISSING', 'INVALID_MEDIA_TIMELINE'].includes(error.code) ||
      (job.releaseKey || job.release) !== releaseKey) return;
  job.rejectedReleases ||= new Set();
  if (job.rejectedReleases.has(releaseKey)) return;
  job.rejectedReleases.add(releaseKey);
  if (settings.usenetHost) void releaseHealth.reject(settings, job.media, releaseKey).catch(() => {});
  playbackPlans.delete(job.media);
  torrentPlans.delete(job.media);
  archiveResumePlans.delete(job.media);
  void playbackPersistence.deletePlan(job.media).catch(() => {});
  if (job.archives?.length) void playbackPersistence.deleteArchiveLayout(job.archives, settings).catch(() => {});
  jobEvent(job, 'source-rejected', error.code === 'INVALID_MEDIA_TIMELINE'
    ? error.message : 'The provider could not supply a valid video article. Trying another release on recovery.', { release });
}

export async function recoverPlaybackSource(job, settings, prepare = preparePlayback) {
  // A downloaded copy has already passed local validation. Its old live
  // source may still be rejected, but that must not block HLS setup.
  if (job.mode === 'cached' || job.mode === 'cached-convert') return;
  if (job.sourceRecovery) return job.sourceRecovery;
  const unavailable = message => Object.assign(new Error(message), { code: 'SOURCE_UNAVAILABLE' });
  if (job.sourceRecoveryError) throw unavailable(job.sourceRecoveryError);
  if (!job.rejectedReleases?.has(job.releaseKey || job.release)) return;
  if (job.manualRelease || job.rejectedReleases.size >= 3) throw unavailable('This source is invalid. Try downloading another release.');
  job.sourceRecovery = (async () => {
    await prepare(job, settings);
    if (job.status !== 'ready' || job.mode !== 'direct' || job.rejectedReleases.has(job.releaseKey || job.release)) {
      throw unavailable('This release has missing or invalid video data, and no replacement streaming source is available. Try downloading another release.');
    }
  })();
  try { await job.sourceRecovery; }
  catch (error) { job.sourceRecoveryError = error.message; throw unavailable(error.message); }
  finally { delete job.sourceRecovery; }
}

const audioProbes = new WeakMap();
export async function cachedAudioProbe(source, audioPolicy, inspect) {
  let variants = audioProbes.get(source);
  if (!variants) { variants = new Map(); audioProbes.set(source, variants); }
  if (!variants.has(audioPolicy)) {
    const pending = Promise.resolve().then(inspect);
    variants.set(audioPolicy, pending);
    void pending.catch(() => { if (variants.get(audioPolicy) === pending) variants.delete(audioPolicy); });
  }
  return variants.get(audioPolicy);
}

export function preferredAudioStream(streams, untaggedAudioTrack = 2) {
  const audio = streams.filter(stream => stream.codec_type === 'audio');
  const english = audio.find(stream => /^(eng|en|en-us|en-gb)$/i.test(stream.tags?.language || ''))
    || audio.find(stream => /\b(english|eng)\b/i.test(`${stream.tags?.title || ''} ${stream.tags?.handler_name || ''}`));
  return (english || audio[Math.min(7, Math.max(0, (Number(untaggedAudioTrack) || 2) - 1))] || audio[0])?.index ?? null;
}

export function playbackTimelineIssue(packets, videoIndex, audioIndex) {
  const timestamps = index => packets
    .filter(packet => packet.stream_index === index)
    .map(packet => Number(packet.dts_time))
    .filter(Number.isFinite);
  const gaps = (times, minimum) => {
    const result = [];
    let end;
    for (const time of times) {
      if (end !== undefined && time - end > minimum) result.push({ start: end, end: time });
      // Demuxers can stretch a frame's reported duration across the hole.
      // Measure arrival of new frames, not that inferred duration.
      end = Math.max(end ?? time, time);
    }
    return result;
  };
  const videoTimes = timestamps(videoIndex);
  const audioTimes = timestamps(audioIndex);
  const videoGaps = gaps(videoTimes, 1);
  // Audio continuing through a missing run of video makes FFmpeg manufacture
  // repeated frames while speech advances. Reject it even when the hole is
  // shorter than the shared-discontinuity threshold.
  const videoOnly = videoGaps.find(video => audioTimes.some(time => time > video.start + 0.1 && time < video.end - 0.1));
  if (videoOnly) return { type: 'video-only', ...videoOnly };
  // A shared hole is a discontinuity, not an audio lead-in or reordered video.
  // HLS/MSE cannot reliably bridge it: audio may advance while video stalls.
  const audioGaps = gaps(audioTimes, 3);
  const shared = videoGaps.find(video => audioGaps.some(audio => Math.min(video.end, audio.end) - Math.max(video.start, audio.start) > 3));
  return shared ? { type: 'shared', ...shared } : null;
}

export function playbackTimelineHasGap(packets, videoIndex, audioIndex) {
  return Boolean(playbackTimelineIssue(packets, videoIndex, audioIndex));
}

function frameRate(stream) {
  for (const value of [stream?.r_frame_rate, stream?.avg_frame_rate]) {
    const [numerator, denominator] = String(value || '').split('/').map(Number);
    const rate = denominator ? numerator / denominator : Number(value);
    if (Number.isFinite(rate) && rate > 0 && rate <= 240) return rate;
  }
  return 0;
}

export async function inspectPlaybackSource(input, untaggedAudioTrack = 2, { fullTimeline = false, repairVideoTimeline = false, audioIndex: selectedAudioIndex } = {}) {
  const interval = fullTimeline ? [] : ['-read_intervals', '0%+20'];
  const probe = JSON.parse(await runOutput('ffprobe', ['-v', 'error', '-rw_timeout', '15000000', ...interval, '-show_packets', '-show_entries', 'packet=stream_index,dts_time:format=duration:stream=index,codec_type,codec_name,r_frame_rate,avg_frame_rate:stream_tags=language,title,handler_name', '-of', 'json', input]));
  const audioIndex = selectedAudioIndex ?? preferredAudioStream(probe.streams || [], untaggedAudioTrack);
  const video = probe.streams?.find(stream => stream.codec_type === 'video');
  const issue = playbackTimelineIssue(probe.packets || [], video?.index, audioIndex);
  if (issue && !(issue.type === 'video-only' && repairVideoTimeline && frameRate(video))) {
    throw Object.assign(new Error('This release has a gap in its audio and video timeline. Trying another release.'), { code: 'INVALID_MEDIA_TIMELINE' });
  }
  if (fullTimeline) await validateOpeningVideoDecode(input);
  const duration = Number(probe.format?.duration);
  return {
    audioIndex,
    tracks: playbackTracks(probe.streams || []),
    videoCodec: video?.codec_name || null,
    duration: Number.isFinite(duration) && duration > 0 ? duration : 0,
    ...(issue?.type === 'video-only' ? { repairVideoFrameRate: frameRate(video), timelineIssue: issue } : {})
  };
}

export async function validateOfflinePlaybackRecord(record, settings = {}, inspect = inspectPlaybackSource) {
  if (record.timelineValidated && record.decodeValidated) return record;
  const metadata = await inspect(record.sourcePath || record.path, Number(settings.untaggedAudioTrack) || 2, {
    fullTimeline: true,
    ...(settings.repairVideoTimeline ? { repairVideoTimeline: true } : {})
  });
  if (metadata?.repairVideoFrameRate) return { ...record, timelineRepairRequired: true, repairVideoFrameRate: metadata.repairVideoFrameRate };
  return { ...record, timelineValidated: true, decodeValidated: true };
}

function torrentMatroskaInput(job, input) {
  return Boolean(job.torrentSource) && videoType(job.file?.subject || input) === 'video/x-matroska';
}

const playbackInspections = createValidatedPreparationCache();
const SHORT_OPENING_SECONDS = 4;
function playbackInspection(job, settings, input, shortOpening = false, probeRangeStats) {
  settings.signal?.throwIfAborted();
  const source = ['cached-convert', 'cached'].includes(job.mode) ? job : job.torrentSource || job.file;
  const scope = playbackScope(settings);
  return playbackInspections.get(source, shortOpening ? `${scope}:short-opening` : scope, async publish => {
      const persistent = job.mode !== 'cached-convert' && !job.progressiveArchive && !job.torrentSource && settings.usenetHost;
      const saved = persistent && await playbackPersistence.getProbe(source, settings).catch(() => null);
      if (saved && Array.isArray(saved.tracks) && (saved.audioIndex === null || Number.isInteger(saved.audioIndex) && saved.audioIndex >= 0) && Number.isFinite(saved.duration) && saved.duration >= 0) { publish(saved); return saved; }
      const archiveSource = job.progressiveArchive ? job.archiveSource : null;
      // Match layout persistence/invalidation's manifest identity; the verified
      // layout itself records the actual ordered volume-to-member mapping.
      const archives = archiveSource && job.archives;
      const storedHealthy = () => settings.usenetHost && archives?.length && archiveSource?.randomAccess
        && archiveSource.complete && !archiveSource.closed && !archiveSource.failure;
      const stored = storedHealthy() ? await playbackPersistence.getArchiveProbe(archives, settings, archiveSource.layout).catch(() => null) : null;
      settings.signal?.throwIfAborted();
      if (settings.preflight && job.torrentSource) setJob(job, 'selecting', 'Opening torrent metadata…', 45);
      const started = performance.now();
      jobEvent(job, 'metadata-start', 'Reading source audio and duration metadata.');
      const inputOptions = torrentMatroskaInput(job, input) || job.progressiveArchive && !job.archiveSource?.complete && !job.archiveSource?.randomAccess ? ['-seekable', '0'] : [];
      const readTimeout = settings.preflight && job.torrentSource ? '20000000' : '15000000';
      // These paths already wait for timeline validation before encoding. Read
      // metadata and opening packets together instead of reopening the source.
      // Other paths retain early metadata publication for speculative encoding.
      const combined = settings.repairVideoTimeline || settings.preflight && job.torrentSource;
      const inspect = (combined, openingSeconds, headerOnly) => probePlaybackSource({
        input, execute: args => runPlaybackProbe(job, settings, args), signal: settings.signal,
        readTimeout, inputOptions, combined, scope, openingSeconds, headerOnly,
        source: !job.progressiveArchive && !job.torrentSource ? job.file : undefined,
        archives: job.progressiveArchive ? progressiveArchiveVolumes(job.archives || []) : undefined,
        archiveSource: job.progressiveArchive ? job.archiveSource : undefined
      });
      let probe, shortened = false, headerOnly = false;
      if (shortOpening) {
        try {
          const header = await inspect(false, undefined, true);
          const video = header.streams?.filter(stream => stream.codec_type === 'video');
          const av = header.streams?.filter(stream => stream.codec_type === 'video' || stream.codec_type === 'audio');
          headerOnly = header.format?.format_name === 'matroska,webm'
            && Number.isFinite(Number(header.format.duration)) && Number(header.format.duration) >= 20
            && video?.length === 1 && video[0].codec_name === 'h264' && video[0].width > 0 && video[0].height > 0 && frameRate(video[0]) > 0
            && av.length > 1 && av.every(stream => Number.isInteger(stream.index) && stream.index >= 0 && stream.codec_name
              && (stream.codec_type !== 'audio' || stream.channels > 0))
            && new Set(av.map(stream => stream.index)).size === av.length;
          if (headerOnly) probe = header;
        } catch { settings.signal?.throwIfAborted(); }
      }
      if (shortOpening && !headerOnly) {
        try {
          probe = await inspect(true, SHORT_OPENING_SECONDS);
          const video = probe.streams?.find(stream => stream.codec_type === 'video');
          const audio = preferredAudioStream(probe.streams || [], settings.untaggedAudioTrack);
          const coversOpening = index => index != null
            && probe.packets?.some(packet => packet.stream_index === index && Number(packet.dts_time) <= 1)
            && probe.packets.some(packet => packet.stream_index === index && Number(packet.dts_time) >= SHORT_OPENING_SECONDS - 1);
          shortened = video?.codec_name === 'h264' && Number(probe.format?.duration) >= 20
            && coversOpening(video.index) && coversOpening(audio) && !playbackTimelineIssue(probe.packets, video.index, audio);
        } catch { settings.signal?.throwIfAborted(); }
      }
      if (!stored && !shortened && !headerOnly) probe = await inspect(combined);
      const video = probe?.streams?.find(stream => stream.codec_type === 'video');
      const videoIndex = stored ? stored.videoIndex : video?.index;
      const metadata = stored ? { ...stored } : { tracks: playbackTracks(probe.streams), audioIndex: preferredAudioStream(probe.streams || [], settings.untaggedAudioTrack), duration: Number.isFinite(Number(probe.format?.duration)) ? Math.max(0, Number(probe.format.duration)) : 0, videoFrameRate: frameRate(video), videoCodec: video?.codec_name || null, videoPixelFormat: video?.pix_fmt || null, videoIndex };
      // A metadata hit never stands in for a fresh packet/timeline check.
      delete metadata.repairVideoFrameRate;
      if (stored) jobEvent(job, 'archive-probe-reused', 'Reused verified audio and duration metadata; checking fresh opening packets.');
      if (shortened || headerOnly) metadata.shortOpening = true;
      if (headerOnly) metadata.headerOnly = true;
      publish(metadata);
      jobEvent(job, 'metadata-ready', 'Source audio and duration identified.', { elapsedMs: Math.round(performance.now() - started),
        combined: Boolean(combined && !stored && !headerOnly),
        ...(headerOnly ? { probeMethod: 'matroska-headers' } : shortened ? { openingSeconds: SHORT_OPENING_SECONDS } : {}),
        // Only take the snapshot before this endpoint is shared with FFmpeg.
        ...(shortOpening ? probeRangeStats?.() : undefined) });
      if (shortened || headerOnly) return metadata;
      if (settings.preflight && job.torrentSource) setJob(job, 'selecting', 'Checking torrent audio and video timeline…', 48);
      const timeline = combined && !stored ? probe : await inspect(true);
      const issue = playbackTimelineIssue(timeline.packets || [], videoIndex, metadata.audioIndex);
      if (issue && !(issue.type === 'video-only' && settings.repairVideoTimeline && metadata.videoFrameRate)) {
        throw Object.assign(new Error('This release has a gap in its opening audio and video timeline. Trying another release.'), { code: 'INVALID_MEDIA_TIMELINE' });
      }
      if (issue?.type === 'video-only') metadata.repairVideoFrameRate = metadata.videoFrameRate;
      jobEvent(job, 'timeline-validated', 'Opening audio and video timeline validated.');
      if (persistent) await playbackPersistence.setProbe(source, settings, metadata).catch(() => {});
      if (archiveSource?.randomAccess && archives?.length) {
        void archiveSource.completion.then(async () => {
          if (storedHealthy() && !settings.signal?.aborted) await playbackPersistence.setArchiveProbe(archives, settings, archiveSource.layout, metadata, job.media);
        }).catch(() => {});
      }
      return metadata;
  }, settings.signal);
}

export async function startHlsConversion(job, settings, start, directory, onProgress = () => {}, getPacing = hlsPacing, getInspection = playbackInspection, { audioTrack, softwareDecode = false } = {}) {
  const cached = ['cached-convert', 'cached'].includes(job.mode);
  let rangeSource;
  const requestedStrategy = seekPlaybackStrategy(job.strategy === 'raw' ? 'remux' : job.strategy, start);
  const toneMap = playbackNeedsToneMapping(job);
  let producer, nvdec;
  try {
    const growing = job.progressiveArchive && !job.archiveSource?.complete && !job.archiveSource?.randomAccess;
    const forwardSeek = growing && start > 0 && videoType(job.file.subject) === 'video/x-matroska';
    const shortOpening = settings.preflight && settings.repairVideoTimeline && !settings.frameInterpolation && !cached
      && !job.torrentSource && !job.progressiveArchive && !job.nextPreparation && start === 0 && audioTrack === undefined
      && job.media?.type === 'movie' && requestedStrategy === 'remux' && videoType(job.file?.subject || '') === 'video/x-matroska';
    rangeSource = !cached ? await openPostedRangeServer(job, settings, undefined, { forwardSeek, measureProbeRange: shortOpening }) : null;
    if (!cached && !rangeSource) throw new Error('This release lacks the byte layout required for segmented playback. Try preparing a downloaded copy.');
    const input = cached ? job.sourcePath || job.path : rangeSource.url;
    const inspection = getInspection(job, settings, input, shortOpening, rangeSource?.probeRangeStats);
    const [metadata, pacing] = await withPlaybackSignal(Promise.all([inspection.metadata, getPacing(growing && !forwardSeek ? start : 0)]), settings.signal);
    // Torrent preflight completes both bounded probes before segment startup.
    // Ordinary playback retains speculative conversion unless repair needs the timeline.
    if (settings.repairVideoTimeline || settings.preflight && job.torrentSource) await withPlaybackSignal(inspection.validated, settings.signal);
    settings.signal?.throwIfAborted();
    let repairVideoFrameRate = settings.repairVideoTimeline ? metadata.repairVideoFrameRate || null : null;
    if (job.media?.type === 'tv') assertCompleteEpisodeDuration(metadata.duration, Number(job.media.durationHint));
    let { audioIndex } = metadata;
    job.playbackTracks = metadata.tracks || [];
    job.selectedAudioTrack = audioIndex;
    if (job.requireEnglishTrack && !hasEnglishAudioTrack(job.playbackTracks)) {
      throw Object.assign(new Error('This release has no identified English audio track. Trying another release.'), { code: 'NO_ENGLISH_AUDIO' });
    }
    if (audioTrack !== undefined && audioTrack !== null) {
      if (!Number.isInteger(audioTrack) || !job.playbackTracks.some(track => track.type === 'audio' && track.index === audioTrack)) throw Object.assign(new Error('The selected audio track is unavailable.'), { code: 'INVALID_AUDIO_TRACK' });
      // A newly selected language needs the same opening timeline checks as the default track.
      const selectedInspection = await inspectPlaybackSource(input, settings.untaggedAudioTrack, { audioIndex: audioTrack, repairVideoTimeline: settings.repairVideoTimeline });
      if (settings.repairVideoTimeline) repairVideoFrameRate = selectedInspection.repairVideoFrameRate || null;
      audioIndex = audioTrack; job.selectedAudioTrack = audioIndex;
    }
    if (settings.preflight && job.torrentSource) setJob(job, 'selecting', 'Starting torrent playback segments…', 50);
    const interpolate = Boolean(settings.frameInterpolation) && (!metadata.videoFrameRate || metadata.videoFrameRate < 60);
    const strategy = repairVideoFrameRate || interpolate ? 'transcode' : requestedStrategy;
    const detectedAcceleration = repairVideoFrameRate ? null : await withPlaybackSignal(configurePlaybackAcceleration(job, strategy, toneMap, interpolate), settings.signal);
    const compatibleCodec = ['h264', 'hevc'].includes(metadata.videoCodec);
    nvdec = !softwareDecode && compatibleCodec && detectedAcceleration?.kind === 'nvenc'
      ? { kind: 'nvenc', decoder: `${metadata.videoCodec}_cuvid`, cudaFrames: !toneMap && ['yuv420p', 'nv12'].includes(metadata.videoPixelFormat) }
      : null;
    const acceleration = nvdec || (detectedAcceleration?.kind === 'vaapi' && !compatibleCodec ? null : detectedAcceleration);
    if (!nvdec && acceleration !== detectedAcceleration) {
      job.videoAcceleration = playbackAccelerationLabel(strategy, toneMap, null);
      jobEvent(job, 'acceleration', job.videoAcceleration);
    }
    if (repairVideoFrameRate) {
      job.videoAcceleration = playbackAccelerationLabel(strategy, toneMap, null);
      jobEvent(job, 'timeline-repair', 'A video timestamp gap was detected. Repeating frames to preserve audio timing.');
    }
    job.sourceDuration = metadata.duration;
    job.videoHandling = describeVideoHandling(strategy, toneMap);
    const mapped = ffmpegArgs(strategy, input, 'pipe:1', true, start, settings.untaggedAudioTrack, !growing || forwardSeek, toneMap, acceleration, repairVideoFrameRate, interpolate);
    if (interpolate) jobEvent(job, 'frame-interpolation', 'Generating motion-compensated intermediate frames at 60 FPS.');
    // Opening MKV headers contain the tracks and duration; tail seeks reconnect
    // a torrent swarm just to read its index, then reconnect again to come back.
    if (start === 0 && torrentMatroskaInput(job, input)) mapped.splice(mapped.indexOf('-i'), 0, '-seekable', '0');
    if (growing) {
      // Matroska can build a seek index from available clusters. Ignore its
      // tail index so accurate input seeking never waits for full extraction.
      mapped.splice(mapped.indexOf('-i'), 0, ...(forwardSeek ? ['-fflags', '+ignidx'] : ['-seekable', '0']));
      // This local endpoint waits for extraction by design. A network read
      // timeout would turn ordinary buffering into a fatal demuxer error.
      // Session readiness/idle deadlines and source cancellation bound it.
      const timeout = mapped.indexOf('-rw_timeout');
      if (timeout >= 0) mapped[timeout + 1] = '0';
    }
    // HLS exposes one audio track per rendition. Optional maps can select the
    // same English track repeatedly, which browsers reject in an MSE buffer.
    for (let i = mapped.length - 2; i >= 0; i--) {
      if (mapped[i] === '-map' && mapped[i + 1] !== '0:v:0') mapped.splice(i, 2);
    }
    if (audioIndex !== null) mapped.splice(mapped.indexOf('-movflags'), 0, '-map', `0:${audioIndex}`);
    // Browser MSE rejects AAC program-config-element layouts emitted for some surround sources.
    mapped.splice(mapped.indexOf('-movflags'), 0, '-ac', '2');
    const segmentSeconds = strategy === 'remux' ? 4 : 2;
    const args = hlsOutputArgs(mapped, directory, segmentSeconds);
    // Skip discarded input and fill two segments promptly, then pace at 1.5x.
    args.splice(args.indexOf('-i'), 0, ...pacing);
    args.splice(args.indexOf('-f'), 0, ...hlsKeyframeArgs(strategy, acceleration, segmentSeconds));
    const release = job.release, releaseKey = job.releaseKey || release;
    settings.signal?.throwIfAborted();
    producer = await startHlsProducer(args, rangeSource, Math.max(0, metadata.duration - start), settings.signal, {
      foreground: !job.nextPreparation,
      ...(job.progressiveArchive || metadata.shortOpening ? { frameRate: metadata.videoFrameRate, start,
        onTimelineGap: error => rejectPlaybackSource(job, settings, release, releaseKey, error) } : {})
    });
    producer.interpolated = interpolate;
    if (metadata.shortOpening) producer.verifyOpening = async signal => {
      const reviewSettings = { ...settings, signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]) };
      // Use another local range endpoint, but reuse the same article cache.
      // The producer can finish or close its own endpoint during this check.
      let source;
      try {
        reviewSettings.signal.throwIfAborted();
        source = await openPostedRangeServer(job, reviewSettings);
        const full = await withPlaybackSignal(getInspection(job, reviewSettings, source.url).validated, reviewSettings.signal);
        if (full.repairVideoFrameRate) throw Object.assign(new Error('The source needs timeline repair. Trying another release.'), { code: 'INVALID_MEDIA_TIMELINE' });
        if (metadata.headerOnly && full.audioIndex !== audioIndex) {
          throw Object.assign(new Error('The opening audio selection did not match the full source. Trying another release.'), { code: 'INVALID_MEDIA_TIMELINE' });
        }
      } catch (error) {
        if (!signal.aborted) rejectPlaybackSource(job, settings, release, releaseKey, error);
        throw error;
      } finally { await source?.close(); }
    };
    jobEvent(job, 'encoding-start', 'Preparing the first playback segments.', { start, admissionMs: producer.admissionMs });
    onProgress(1);
    // Encoding may run while we check the timeline. No playlist/session is
    // returned until the full existing validation has passed.
    const validated = Promise.all([inspection.validated, job.progressiveArchive && job.archiveSource?.randomAccess ? job.archiveSource.completion : undefined]);
    const ready = nvdec ? Promise.all([validated, producer.firstVideoFrame]) : validated;
    await withPlaybackSignal(Promise.race([ready, producer.completion.then(() => ready)]), settings.signal);
    if (nvdec) {
      job.videoAcceleration = `GPU · NVDEC decode + NVENC encode${toneMap ? ' + CPU HDR tone mapping' : ''}`;
      jobEvent(job, 'acceleration', job.videoAcceleration);
    }
    if (job.progressiveArchive && !job.manualRelease && !settings.manualReleaseSelection) {
      const { archiveSource, archives, file, release, releaseKey, strategy } = job;
      archiveResumePlans.set(job.media, playbackScope(settings), { archiveSource, archives, file, release, releaseKey, strategy, progressiveArchive: true });
    }
    return producer;
  } catch (error) {
    // The local HTTP reader may have the actual provider/layout error while
    // FFprobe reports only EOF. Preserve it before cleanup or fallback.
    error = job.progressiveArchive && job.archiveSource?.failure || error;
    await producer?.stop();
    await rangeSource?.close();
    if (nvdec && error.code === 'VIDEO_CONVERTER_STARTUP' && !settings.signal?.aborted) {
      jobEvent(job, 'decode-fallback', 'NVIDIA decoding could not start. Retrying with CPU decoding and NVENC encoding.', { start });
      for (const name of await readdir(directory)) if (/^(index\.m3u8|init\.mp4|segment-\d+\.m4s)(\.tmp)?$/.test(name)) await rm(join(directory, name), { force: true });
      return startHlsConversion(job, settings, start, directory, onProgress, getPacing, getInspection, { audioTrack, softwareDecode: true });
    }
    if (job.progressiveArchive && job.archives && !settings.preflight && !['USENET_ARTICLE_MISSING', 'INVALID_MEDIA_TIMELINE', 'INVALID_MEDIA_DURATION', 'INVALID_AUDIO_TRACK'].includes(error.code) && !settings.signal?.aborted) {
      job.progressiveArchiveDisabled = true;
      await prepareArchive(job, settings, job.archives);
      if (job.status !== 'ready') throw new Error(job.message || 'Archive fallback failed.');
      for (const name of await readdir(directory)) if (/^(index\.m3u8|init\.mp4|segment-\d+\.m4s)(\.tmp)?$/.test(name)) await rm(join(directory, name), { force: true });
      return startHlsConversion(job, settings, start, directory, onProgress, getPacing, getInspection, { audioTrack });
    }
    if (['INVALID_MEDIA_TIMELINE', 'INVALID_MEDIA_DURATION'].includes(error.code) && !cached && !(settings.preflight && job.torrentSource)) {
      job.rejectedReleases ||= new Set();
      job.rejectedReleases.add(job.releaseKey || job.release);
      await releaseHealth.reject(settings, job.media, job.releaseKey || job.release);
      playbackPlans.delete(job.media);
      torrentPlans.delete(job.media);
      await playbackPersistence.deletePlan(job.media).catch(() => {});
      jobEvent(job, 'source-rejected', error.message, { release: job.release });
      await recoverPlaybackSource(job, settings);
      // Remove speculative assets before a replacement writes its playlist.
      for (const name of await readdir(directory)) if (/^(index\.m3u8|init\.mp4|segment-\d+\.m4s)(\.tmp)?$/.test(name)) await rm(join(directory, name), { force: true });
      return startHlsConversion(job, settings, start, directory, onProgress, getPacing, getInspection, { audioTrack });
    }
    throw error;
  }
}

// Exercise the same article reader, decoder and segmenter the viewer will use.
// Keep a successful session so the test also supplies the initial playback buffer.
export function assertPlayableHlsOpening(streams = []) {
  // An empty FFprobe result can occur while the first fMP4 segment is still
  // becoming readable. It is not evidence of a hole in the source timeline.
  if (!streams.length) throw Object.assign(new Error('The first playback segment could not be inspected yet.'), { code: 'PLAYBACK_SEGMENT_PROBE_FAILED' });
  const video = streams.find(stream => stream.codec_type === 'video');
  const audio = streams.find(stream => stream.codec_type === 'audio');
  const videoStart = video?.start_time == null ? NaN : Number(video.start_time);
  const audioStart = audio?.start_time == null ? NaN : Number(audio.start_time);
  // FFprobe 5.1 can list the audio stream before its first packet has arrived,
  // leaving start_time unset on an otherwise healthy growing HLS playlist.
  if (audio && !Number.isFinite(audioStart)) throw Object.assign(new Error('The first playback segment has no audio timestamp yet.'), { code: 'PLAYBACK_SEGMENT_PROBE_FAILED' });
  // HLS may preserve a shared source timestamp offset. Only the separation
  // between audio and video signals a missing opening track in that case.
  const invalidVideo = !video || !Number.isFinite(videoStart) || videoStart < -0.5;
  const invalidAudio = audio
    ? !Number.isFinite(audioStart) || Math.abs(videoStart - audioStart) > 2
    : videoStart > 3;
  if (invalidVideo || invalidAudio) {
    const showStart = value => Number.isFinite(value) ? `${value.toFixed(1)}s` : 'unknown';
    const starts = `video ${showStart(videoStart)}, audio ${audio ? showStart(audioStart) : 'absent'}`;
    throw Object.assign(new Error(`The first playback segment has a gap in its video or audio timeline (${starts}).`), { code: 'INVALID_MEDIA_TIMELINE', videoStart, audioStart: audio ? audioStart : null });
  }
}

export async function preflightLiveCandidate(job, settings, start = 0, { sessionFactory = createHlsSession, convert = startHlsConversion, inspect = async (directory, signal) => JSON.parse(await runOutput('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,start_time', '-of', 'json', join(directory, 'index.m3u8')], undefined, AbortSignal.any([signal, AbortSignal.timeout(5000)]) )).streams, wait = (ms, signal) => delay(ms, undefined, { signal }), now = () => performance.now(), firstSegmentMs = 8000, timeoutMs = 45000, availability } = {}) {
  const retained = availability ? null : await takeRetainedHlsSession(job, settings, start);
  if (retained) return retained;
  if (sessionFactory === createHlsSession && !job.nextPreparation) await makeHlsRoom();
  const id = randomUUID();
  const entry = hlsSessionEntry(id, job, settings, start);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(Object.assign(new Error('Playback startup check timed out.'), { code: 'PLAYBACK_PREFLIGHT_TIMEOUT' })), timeoutMs);
  const removeCancelHandler = onDownloadCancel(job, () => controller.abort(new Error('Playback check cancelled.')));
  const signal = settings.signal ? AbortSignal.any([settings.signal, controller.signal]) : controller.signal;
  let session;
  try {
    void availability?.catch(error => controller.abort(error));
    signal.throwIfAborted();
    const opening = sessionFactory({ root: PLAYBACK_CACHE_ROOT, signal, produce: directory => convert(job, { ...settings, signal, preflight: true }, start, directory),
      ...(job.nextPreparation ? { idleMs: NEXT_PREPARATION_MS } : {}),
      onClose: () => {
        hlsSessions.delete(entry.id);
        if (entry.job.preparedSession?.sessionUrl === entry.result?.sessionUrl) delete entry.job.preparedSession;
      }, onMonitor: playbackOutputMonitor(job) });
    session = await withPlaybackSignal(Promise.resolve(opening).then(async opened => {
      if (signal.aborted) { await opened.close(); signal.throwIfAborted(); }
      return opened;
    }), signal);
    const started = now(), extendedDeadline = started + Math.max(firstSegmentMs, 20000);
    let deadline = started + firstSegmentMs;
    let firstSegmentReady = false;
    while (true) {
      signal.throwIfAborted();
      try { if ((await withPlaybackSignal(session.read('index.m3u8'), signal)).includes('#EXTINF:')) { firstSegmentReady = true; break; } }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      const state = session.health?.();
      if (state?.failed || state?.closed) throw new Error('The playback converter stopped before its first segment.');
      if (now() >= deadline) {
        if (deadline < extendedDeadline && Number(state?.position) >= 6) {
          deadline = extendedDeadline;
          jobEvent(job, 'playback-startup', 'Video is advancing; waiting for the first segment boundary.', { position: state.position });
        } else break;
      }
      await withPlaybackSignal(wait(200, signal), signal);
    }
    if (!firstSegmentReady) {
      const reportedPosition = session.health?.()?.position;
      const position = Number.isFinite(reportedPosition) ? reportedPosition : 0;
      const waitBudgetMs = deadline - started;
      jobEvent(job, 'playback-startup', `No first segment after ${(waitBudgetMs / 1000).toFixed(0)}s; converter reached ${position.toFixed(1)}s of video.`, { position, firstSegmentMs: waitBudgetMs });
      throw Object.assign(new Error('No playable segment arrived during the playback startup check.'), { code: 'NO_PLAYABLE_SEGMENT' });
    }
    jobEvent(job, 'first-segment-ready', 'First playback segment was produced.', { position: session.health?.()?.position });
    // A growing playlist can expose video before FFprobe sees an audio packet.
    await withPlaybackSignal((async () => {
      for (let attempt = 0; ; attempt++) {
        signal.throwIfAborted();
        const streams = await inspect(session.directory, signal) || [];
        try {
          if (job.selectedAudioTrack != null && !streams.some(stream => stream.codec_type === 'audio')) {
            throw Object.assign(new Error('The first playback segment does not contain the selected audio.'), { code: 'PLAYBACK_SEGMENT_PROBE_FAILED' });
          }
          assertPlayableHlsOpening(streams);
          break;
        }
        catch (error) {
          if (error.code !== 'PLAYBACK_SEGMENT_PROBE_FAILED' || attempt >= 15) throw error;
          const state = session.health?.();
          if (state?.failed || state?.closed) throw new Error('The playback converter stopped while checking its opening segment.');
          await wait(500, signal);
        }
      }
      jobEvent(job, 'opening-segment-probed', 'Opening video and audio timestamps validated.');
    })(), signal);
    let health = session.health?.();
    if (health?.failed || health?.closed) throw new Error('The playback converter stopped during its opening check.');
    if (job.torrentSource && !health?.completed) {
      setJob(job, 'selecting', 'Measuring sustained torrent playback speed…', 55);
      // Discard the startup burst before timing steady output. Usenet skips
      // this benchmark entirely; a completed conversion needs no further data.
      await withPlaybackSignal(wait(5000, signal), signal);
      signal.throwIfAborted();
      health = session.health();
      if (health.failed || health.closed) throw new Error('The playback converter stopped during its speed check.');
      if (!health.completed) {
        const first = health.position, sampleStarted = now();
        await withPlaybackSignal(wait(5000, signal), signal);
        signal.throwIfAborted();
        health = session.health();
        if (health.failed || health.closed) throw new Error('The playback converter stopped during its speed check.');
        const observedSeconds = Math.max(5, (now() - sampleStarted) / 1000);
        const producedSeconds = Number.isFinite(health.position - first) ? Math.max(0, health.position - first) : 0;
        jobEvent(job, 'playback-speed', `Torrent output: ${producedSeconds.toFixed(1)}s of video in ${observedSeconds.toFixed(1)}s (${(producedSeconds / observedSeconds).toFixed(1)}× viewing speed).`, { producedSeconds, observedSeconds });
        if (!health.completed && producedSeconds < observedSeconds * 1.25) {
          throw Object.assign(new Error('This torrent cannot produce playback segments faster than viewing speed.'), { code: 'PLAYBACK_TOO_SLOW' });
        }
      }
    }
    if (availability) await withPlaybackSignal(availability, signal);
    signal.throwIfAborted();
    clearTimeout(timeout);
    Object.assign(entry, { session, validated: true,
      result: { playlistUrl: `/api/play/${job.id}/hls/${id}/index.m3u8`, sessionUrl: `/api/play/${job.id}/hls/${id}`, duration: job.sourceDuration || 0, tracks: job.playbackTracks || [], selectedAudioTrack: job.selectedAudioTrack, captionsAvailable: false, start, offset: start, position: 0 } });
    hlsSessions.set(id, entry);
    return entry.result;
  } catch (error) {
    controller.abort(error);
    await session?.close();
    throw error;
  } finally { clearTimeout(timeout); removeCancelHandler(); }
}
async function startHlsProducer(args, rangeSource, expectedDuration = 0, signal, { frameRate, start = 0, onTimelineGap, foreground = true } = {}) {
  const queued = performance.now();
  const release = await conversionAdmission.acquire({ foreground, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000) });
  const admissionMs = Math.round(performance.now() - queued);
  const child = spawn('ffmpeg', ['-progress', 'pipe:3', ...args], { stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
  let stderr = '', closed = false, paused = false, outputPosition = 0, progress = '', reportedFrame = null, reportedPosition = null, timelineError = null;
  let resolveFirstVideoFrame, started = false;
  const firstFrame = new Promise(resolve => { resolveFirstVideoFrame = resolve; });
  const timelineGuard = onTimelineGap ? createVideoTimelineGuard({ frameRate, start }) : null;
  child.stdio[3].on('data', chunk => {
    progress += chunk;
    let newline;
    while ((newline = progress.indexOf('\n')) >= 0) {
      const line = progress.slice(0, newline); progress = progress.slice(newline + 1);
      if (line.startsWith('frame=')) {
        reportedFrame = Number(line.slice(6));
        if (!started && reportedFrame > 0) {
          started = true;
          resolveFirstVideoFrame();
        }
      }
      if (line.startsWith('out_time_us=')) {
        reportedPosition = Number(line.slice(12)) / 1000000;
        if (Number.isFinite(reportedPosition)) outputPosition = Math.max(outputPosition, reportedPosition);
      }
      if (line.startsWith('progress=') && timelineGuard && !timelineError) {
        const gap = timelineGuard.record(reportedFrame, reportedPosition);
        if (gap) {
          timelineError = Object.assign(new Error(`Playback timeline skipped ${gap.elapsedSeconds.toFixed(1)}s after only ${gap.frames} video frames. Trying another release.`), { code: 'INVALID_MEDIA_TIMELINE' });
          try { onTimelineGap(timelineError); } catch { /* Preserve the conversion failure if rejection bookkeeping fails. */ }
          child.kill('SIGTERM');
        }
        reportedFrame = reportedPosition = null;
      }
    }
    progress = progress.slice(-1024);
  });
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-8000); });
  child.stdin.on('error', () => {});
  const exited = once(child, 'close'); void exited.catch(() => {});
  const completion = (async () => {
    try {
      const [code] = await exited;
      if (timelineError) throw timelineError;
      if (!closed && !conversionSucceeded(code, stderr, 1, { httpReconnect: Boolean(rangeSource) })) {
        throw Object.assign(new Error(`Video conversion failed: ${stderr.trim() || `ffmpeg exited ${code}`}`),
          started ? {} : { code: 'VIDEO_CONVERTER_STARTUP' });
      }
    } finally { release(); stopConversion(child); await rangeSource?.close(); }
  })();
  void completion.catch(() => {});
  const firstVideoFrame = Promise.race([firstFrame, completion.then(() => {
    if (!started && !closed) throw Object.assign(new Error('Video conversion produced no video frames.'), { code: 'VIDEO_CONVERTER_STARTUP' });
  })]);
  void firstVideoFrame.catch(() => {});
  return { completion, firstVideoFrame, expectedDuration, admissionMs, position: () => outputPosition, setPaused(value) {
    if (closed || process.platform === 'win32' || paused === value || child.exitCode !== null) return;
    if (child.kill(value ? 'SIGSTOP' : 'SIGCONT')) paused = value;
  }, async stop() { closed = true; if (paused) child.kill('SIGCONT'); stopConversion(child); await completion.catch(() => {}); } };
}

async function streamConverted(req, res, job, settings, start = 0, strategyOverride = '') {
  if (job.progressiveArchive && job.archiveSource?.randomAccess) await withPlaybackSignal(job.archiveSource.completion, settings.signal);
  const rangeSource = start > 0 || job.progressiveArchive || job.torrentSource ? await openPostedRangeServer(job, settings) : null;
  const strategy = settings.frameInterpolation ? 'transcode' : seekPlaybackStrategy(strategyOverride || playbackStrategy(job.file.subject, job.release), start);
  const toneMap = playbackNeedsToneMapping(job);
  const acceleration = await configurePlaybackAcceleration(job, strategy, toneMap, Boolean(settings.frameInterpolation));
  const growing = job.progressiveArchive && !job.archiveSource?.complete && !job.archiveSource?.randomAccess;
  job.videoHandling = describeVideoHandling(strategy, toneMap);
  const args = ffmpegArgs(strategy, rangeSource?.url || 'pipe:0', 'pipe:1', true, start, settings.untaggedAudioTrack, Boolean(rangeSource) && !growing, toneMap, acceleration, null, Boolean(settings.frameInterpolation));
  if (growing || start === 0 && torrentMatroskaInput(job, rangeSource?.url || '')) args.splice(args.indexOf('-i'), 0, '-seekable', '0');
  const child = spawn('ffmpeg', args); let stderr = '';
  const exited = once(child, 'close'); void exited.catch(() => {});
  let closed = false;
  child.stderr.on('data', chunk => stderr += chunk); child.stdin.on('error', () => {}); res.writeHead(200, { 'content-type': 'video/mp4', 'cache-control': 'no-store' }); const output = writeStreamToResponse(child.stdout, res, { end: false }); void output.catch(() => {}); req.on('close', () => { closed = true; stopConversion(child); });
  try {
    if (!rangeSource) {
      await streamPostedFile(job.file, settings, async chunk => { if (closed) throw new Error('Playback connection closed.'); if (!child.stdin.write(chunk)) await waitForDrain(child.stdin); }, connectNntp, job.prefetchedSegments);
      child.stdin.end();
    }
    const [code] = await exited; const bytes = await output; if (!closed && !conversionSucceeded(code, stderr, bytes, { httpReconnect: Boolean(rangeSource) })) throw new Error(`Video conversion failed: ${stderr.trim() || (bytes ? `ffmpeg exited ${code}` : 'ffmpeg produced no video')}`); if (!closed) res.end();
  }
  catch (error) { stopConversion(child); await output.catch(() => {}); if (!closed) throw error; }
  finally { await rangeSource?.close(); }
}
async function streamCachedConversion(req, res, job, settings, start = 0) {
  const toneMap = playbackNeedsToneMapping(job);
  const acceleration = await configurePlaybackAcceleration(job, settings.frameInterpolation ? 'transcode' : job.strategy, toneMap, Boolean(settings.frameInterpolation));
  job.videoHandling = describeVideoHandling(job.strategy, toneMap || Boolean(settings.frameInterpolation));
  const child = spawn('ffmpeg', ffmpegArgs(job.strategy, job.sourcePath || job.path, 'pipe:1', true, start, settings.untaggedAudioTrack, true, toneMap, acceleration, null, Boolean(settings.frameInterpolation))); let stderr = '';
  const exited = once(child, 'close'); void exited.catch(() => {});
  let closed = false;
  child.stderr.on('data', chunk => stderr += chunk); res.writeHead(200, { 'content-type': 'video/mp4', 'cache-control': 'no-store' }); const output = writeStreamToResponse(child.stdout, res, { end: false }); void output.catch(() => {});
  req.on('close', () => { closed = true; stopConversion(child); });
  const [code] = await exited;
  const bytes = await output;
  if (closed) return;
  if (!conversionSucceeded(code, stderr, bytes)) throw new Error(`Video conversion failed: ${stderr.trim() || (bytes ? `ffmpeg exited ${code}` : 'ffmpeg produced no video')}`);
  res.end();
}
function firstArchive(archives) { return archives.find(item => /\.part0*1\.rar/i.test(item.subject)) || archives.find(item => /\.rar/i.test(item.subject)) || archives.find(item => /\.(?:7z|zip)\.0*1/i.test(item.subject)) || archives.find(item => /\.(?:7z|zip)/i.test(item.subject)); }
async function extractPostedArchive(directory, archives, names = archiveFilenames(archives), job) { const first = firstArchive(archives); if (!first) throw new Error('No supported archive entry point was found.'); const name = names[archives.indexOf(first)]; if (/\.(?:rar|r\d\d)$/i.test(name)) await run('unrar', ['x', '-o+', '-idq', '-p-', name], directory, job); else await run('7z', ['x', '-y', '-p-', name, `-o${directory}`], directory, job); }

async function tmdbRequest(settings, path, params = {}) {
  if (!settings.tmdbToken) throw new Error('Add a TMDB read access token in settings before browsing.');
  const endpoint = new URL(path, 'https://api.themoviedb.org/3/'); for (const [key, value] of Object.entries(params)) endpoint.searchParams.set(key, value);
  const reply = await fetch(endpoint, { headers: { Authorization: `Bearer ${settings.tmdbToken}`, accept: 'application/json' }, signal: AbortSignal.timeout(12000) });
  if (!reply.ok) {
    const payload = await reply.json().catch(() => ({}));
    if (reply.status === 429) {
      const retryAfter = reply.headers.get('retry-after');
      const message = `TMDB's short-term rate limit was reached.${retryAfter ? ` Try again in ${retryAfter} seconds.` : ' Try again shortly.'}`;
      throw Object.assign(new Error(message), { status: 429 });
    }
    throw new Error(payload.status_message || payload.message || `TMDB returned HTTP ${reply.status}.`);
  }
  return reply.json();
}
async function catalogueSearch(settings, query) {
  return mapTmdbTitles(await tmdbRequest(settings, 'search/multi', { query, include_adult: false, language: 'en-GB' }));
}
async function catalogueDiscovery(settings) {
  const day = new Date().toISOString().slice(0, 10);
  const midnight = Date.parse(`${day}T00:00:00Z`) + 86400000;
  if (discoveryCache?.day === day && discoveryCache.expires > Date.now()) return discoveryCache.value;
  const stored = await readFile(DISCOVERY_CACHE_PATH, 'utf8').then(JSON.parse).catch(() => null);
  if (stored?.day === day && stored?.value?.length && stored.expires > Date.now()) { discoveryCache = stored; return stored.value; }
  try {
    const value = await fetchDiscoveryShelves((path, params) => tmdbRequest(settings, path, params));
    discoveryCache = { day, value, expires: Math.min(midnight, Date.now() + DISCOVERY_CACHE_MS) };
    await mkdir(PLAYBACK_CACHE_ROOT, { recursive: true });
    await writeFile(DISCOVERY_CACHE_PATH, JSON.stringify(discoveryCache), { mode: 0o600 });
    return value;
  } catch (error) {
    if (stored?.day === day && stored?.value?.length) { discoveryCache = { day, value: stored.value, expires: Math.min(midnight, Date.now() + 6 * 60 * 60 * 1000) }; return stored.value; }
    throw error;
  }
}
async function catalogueSeasons(settings, titleId) {
  return mapTmdbSeasons(await tmdbRequest(settings, `tv/${titleId}`, { language: 'en-GB' }));
}
async function catalogueEpisodes(settings, titleId, season) {
  return mapTmdbEpisodes(await tmdbRequest(settings, `tv/${titleId}/season/${season}`, { language: 'en-GB' }));
}
async function catalogueMovieRuntime(settings, titleId) {
  if (!runtimeCache) runtimeCache = await readFile(RUNTIME_CACHE_PATH, 'utf8').then(JSON.parse).catch(() => ({}));
  const cached = runtimeCache[titleId];
  if (cached?.expires > Date.now()) return cached.duration;
  const duration = mapTmdbRuntime(await tmdbRequest(settings, `movie/${titleId}`, { language: 'en-GB' }));
  runtimeCache[titleId] = { duration, expires: Date.now() + 7 * 24 * 60 * 60 * 1000 };
  await mkdir(PLAYBACK_CACHE_ROOT, { recursive: true });
  await writeFile(RUNTIME_CACHE_PATH, JSON.stringify(runtimeCache), { mode: 0o600 });
  return duration;
}
async function catalogueTitleDetails(settings, type, titleId) {
  return mapTmdbTitleDetails(await tmdbRequest(settings, `${type}/${titleId}`, { language: 'en-GB' }), type);
}
export async function catalogueAlternativeTitles(settings, media, { request = tmdbRequest } = {}) {
  if (!settings.tmdbToken || !Number.isInteger(Number(media.id)) || Number(media.id) <= 0 || !['movie', 'tv'].includes(media.type)) return [];
  const payload = await request(settings, `${media.type}/${media.id}/alternative_titles`);
  const entries = media.type === 'movie' ? payload.titles : payload.results;
  if (!Array.isArray(entries)) return [];
  const priority = { GB: 0, US: 1, CA: 2, AU: 3, NZ: 4, IE: 5 };
  return [...entries]
    .sort((a, b) => (priority[a.iso_3166_1] ?? 6) - (priority[b.iso_3166_1] ?? 6))
    .map(entry => String(entry.title || '').trim())
    .filter(title => title.length >= 4 && /[a-z]/i.test(title))
    .filter((title, index, titles) => titles.findIndex(other => other.toLowerCase() === title.toLowerCase()) === index)
    .slice(0, 8);
}
export async function findReleases(settings, media, includeYear = true, { request = fetch, alternativeTitles = catalogueAlternativeTitles, allowUnverifiedAnimeAudio = false, knownArchive } = {}) {
  const episodic = media.type === 'tv' && media.season && media.episode;
  // Some indexers return an incomplete set when the movie year is in the query.
  const queryYears = media.type === 'movie' && includeYear && media.year ? [media.year, ''] : [''];
  const searchTitle = async (title, mode, year) => {
    const endpoint = indexerEndpoint(settings.indexerUrl);
    endpoint.searchParams.set('t', mode);
    endpoint.searchParams.set('q', episodic && (mode === 'search' || !includeYear) ? `${title} ${episodeTag(media)}` : year ? `${title} ${year}` : title);
    if (episodic && mode === 'tvsearch' && includeYear) { endpoint.searchParams.set('season', media.season); endpoint.searchParams.set('ep', media.episode); }
    endpoint.searchParams.set('apikey', settings.indexerKey); endpoint.searchParams.set('limit', '100');
    const releases = new Map();
    // Fetch search metadata only; NZB/article inspection still uses the bounded
    // lookahead below. Stop if an indexer ignores offsets or advertises a huge set.
    for (let offset = 0; offset < 500;) {
      settings.signal?.throwIfAborted();
      endpoint.searchParams.set('offset', String(offset));
      let xml;
      try {
        const reply = await request(new URL(endpoint), { signal: settings.signal ? AbortSignal.any([settings.signal, AbortSignal.timeout(12000)]) : AbortSignal.timeout(12000) });
        if (!reply.ok) throw new Error(`Indexer returned HTTP ${reply.status}.`);
        xml = await reply.text();
      } catch (error) {
        settings.signal?.throwIfAborted();
        if (!releases.size) throw error;
        break; // A failed later page must not discard earlier usable results.
      }
      const page = searchResults(xml), before = releases.size;
      for (const release of page) releases.set(release.nzbUrl || release.title, release);
      if (!page.length || releases.size === before) break;
      offset += page.length;
      const total = Number(xml.match(/<(?:\w+:)?response\b[^>]*\btotal=["'](\d+)["']/i)?.[1]);
      if (Number.isFinite(total) ? offset >= total : page.length < 100) break;
    }
    return [...releases.values()];
  };
  const search = async (titles, mode) => {
    const attempts = await Promise.allSettled(titles.flatMap(title => queryYears.map(year => searchTitle(title, mode, year))));
    const successful = attempts.filter(attempt => attempt.status === 'fulfilled');
    if (!successful.length) throw attempts[0].reason;
    return successful.flatMap(attempt => attempt.value);
  };
  const fallbackSearch = async (titles, mode) => search(titles, mode).catch(() => { settings.signal?.throwIfAborted(); return []; });
  const mode = episodic && !includeYear ? 'search' : media.type === 'movie' ? 'movie' : 'tvsearch';
  const primaryTitles = titleVariants(media.title);
  const primary = await search(primaryTitles, mode);
  const unique = releases => [...new Map(releases.map(release => [release.nzbUrl || release.title, release])).values()];
  const preferences = { manualReleaseSelection: settings.manualReleaseSelection, allowUnverifiedAnimeAudio, knownArchive };
  const rank = (releases, selection = media) => rankReleases(unique(releases), selection, preferences);
  let candidates = primary;
  let ranked = rank(candidates);
  if (ranked.length <= 1 && media.type === 'movie') {
    candidates = [...candidates, ...await fallbackSearch(primaryTitles, 'search')];
    ranked = rank(candidates);
  }
  if (episodic && includeYear && ranked.length <= 1) {
    candidates = [...candidates, ...await fallbackSearch(primaryTitles, 'search')];
    ranked = rank(candidates);
  }
  if (ranked.length > 1 || !settings.tmdbToken || !media.id || media.type === 'movie' && ranked.length) return ranked;
  const aliases = await alternativeTitles(settings, media).catch(() => { settings.signal?.throwIfAborted(); return []; });
  settings.signal?.throwIfAborted();
  const extraTitles = [...new Set(aliases.flatMap(titleVariants))].filter(title => !primaryTitles.includes(title)).slice(0, 8);
  const selection = { ...media, alternativeTitles: aliases };
  if (!extraTitles.length) return rank(candidates, selection);
  candidates = [...candidates, ...await fallbackSearch(extraTitles, mode)];
  ranked = rank(candidates, selection);
  if (!ranked.length && media.type === 'movie') ranked = rank([...candidates, ...await fallbackSearch(extraTitles, 'search')], selection);
  if (episodic && includeYear && ranked.length <= 1) ranked = rank([...candidates, ...await fallbackSearch(extraTitles, 'search')], selection);
  return ranked;
}
// Only inspect a bounded XML prefix. The complete parser still decides which
// file to use; nothing fetched here becomes visible before that confirmation.
function nzbOpeningPrefix(xml, release) {
  const root = /<nzb[\s>]/i.exec(xml);
  if (!root) return null;
  const files = /<file\s+([^>]*)>([^]*?)(?=<\/file>|$)/gi;
  files.lastIndex = root.index;
  for (const [, attrs, content] of xml.matchAll(files)) {
    const subject = entityDecode(attrs.match(/\bsubject="([^"]*)"/i)?.[1]);
    if (/\bsample\b/i.test(subject) || videoType(subject) !== 'video/x-matroska' || playbackStrategy(subject, release.title) !== 'remux') continue;
    const ids = Array(OPENING_ARTICLE_COUNT).fill(null);
    for (const [, attrs, text] of content.matchAll(/<segment\b([^>]*)>([^<]*)<\/segment>/gi)) {
      const number = Number(attrs.match(/\bnumber="(\d+)"/i)?.[1]);
      if (number < 1 || number > ids.length || !number) continue;
      const id = entityDecode(text.trim());
      if (!/^[^\s<>\x00-\x1f\x7f]+@[^\s<>\x00-\x1f\x7f]+$/.test(id) || ids[number - 1]) return null;
      ids[number - 1] = id;
    }
    if (ids.every(Boolean) && new Set(ids).size === ids.length) return { subject, ids };
    return null;
  }
  return null;
}

function startOpeningArticleBatch(prefix, settings, signal) {
  const controller = new AbortController();
  const deadline = AbortSignal.any([controller.signal, signal, AbortSignal.timeout(2500)]);
  const width = Math.min(4, Math.floor(Number(settings.maxConnections) || 4));
  const articles = [];
  for (const [index, id] of prefix.ids.entries()) {
    articles.push((async () => {
      if (index >= width) await articles[index - width];
      if (deadline.aborted) return null;
      const client = await connectNntp({ ...settings, signal: deadline });
      try {
        const article = await readOpeningYenc(client, id, MAX_OPENING_ARTICLE_BYTES);
        return article.partBegin && article.partEnd >= article.partBegin && article.partSize === article.bytes.length ? article : null;
      } finally { client.close(); }
    })().catch(() => null));
  }
  return { ...prefix, articles, cancel: () => controller.abort(), reused: 0 };
}

async function loadNzb(release, settings, signal, onTiming) {
  const target = new URL(release.nzbUrl); if (!target.searchParams.has('apikey')) target.searchParams.set('apikey', settings.indexerKey);
  const started = onTiming ? performance.now() : 0;
  const reply = await fetch(target, { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20000)]) : AbortSignal.timeout(20000) });
  const headersAt = onTiming ? performance.now() : 0;
  if (!reply.ok) throw new Error(`Indexer returned HTTP ${reply.status} while loading an NZB.`);
  let nzb;
  if ((onTiming || settings.onNzbOpeningPrefix) && reply.body) {
    const decoder = new TextDecoder(), chunks = [], checkpoints = onTiming && [];
    let length = 0, prefix = settings.onNzbOpeningPrefix ? '' : null;
    const append = text => {
      if (!text) return;
      chunks.push(text);
      length += text.length;
      if (checkpoints) checkpoints.push({ length, ms: Math.round(performance.now() - headersAt) });
      if (prefix !== null) {
        const limit = 512 * 1024;
        prefix += text.slice(0, limit - prefix.length);
        const opening = nzbOpeningPrefix(prefix, release);
        if (opening) settings.onNzbOpeningPrefix(opening);
        if (opening || prefix.length === limit) prefix = null;
      }
    };
    for await (const chunk of reply.body) append(decoder.decode(chunk, { stream: true }));
    append(decoder.decode());
    nzb = chunks.join('');
    onTiming?.({ headersMs: Math.round(headersAt - started), bodyMs: Math.round(performance.now() - headersAt), checkpoints });
  } else {
    nzb = await reply.text();
    onTiming?.({ headersMs: Math.round(headersAt - started), bodyMs: Math.round(performance.now() - headersAt) });
  }
  if (!/<nzb[\s>]/i.test(nzb)) throw new Error(indexerError(nzb));
  return nzb;
}
// Measure the eventual winner's contiguous prefix, not the first XML file
// or the first individual ID. Segment numbers may arrive out of order.
function nzbOpeningTiming(offsets, checkpoints, directVideoFiles) {
  const timing = { directVideoFiles };
  let lastOffset = 0, index = 0;
  for (const [count, field] of [[1, 'openingArticle1Ms'], [4, 'openingArticles4Ms'], [12, 'openingArticles12Ms']]) {
    for (; index < count; index++) {
      if (offsets[index] == null) return timing;
      lastOffset = Math.max(lastOffset, offsets[index]);
    }
    timing[field] = checkpoints.find(point => point.length >= lastOffset)?.ms;
  }
  return timing;
}

async function probeObfuscatedNzb(nzb, settings) {
  const files = nzbFiles(nzb).filter(file => file.segments.length), resolved = new Map(), client = await connectNntp(settings);
  const probe = async file => { let detected; await client.body(file.segments[0].id, line => { if (!detected) detected = yencName(line); }); const next = detected ? { ...file, subject: detected } : file; resolved.set(file, next); return next; };
  try {
    const likely = [...files].sort((a, b) => b.segments.length - a.segments.length).slice(0, 3); const firstPass = []; for (const file of likely) firstPass.push(await probe(file)); const direct = videosFrom(firstPass)[0]; if (direct) { client.close(); return { direct, archives: [] }; }
    if (archivesFrom(firstPass).length) { for (const file of files) if (!resolved.has(file)) await probe(file); const archives = archivesFrom([...resolved.values()]); client.close(); return { direct: undefined, archives }; }
    client.close(); return { direct: undefined, archives: [] };
  } catch (error) { client.close(); throw error; }
}
async function saveUsenetPlaybackPlan(job, settings, persistence, plan) {
  const started = performance.now();
  try {
    await persistence.setPlan(job.media, settings, plan);
    logPlaybackEvent(job, 'usenet-plan-saved', 'Saved source for future playback.', { elapsedMs: Math.round(performance.now() - started) });
  } catch {
    logPlaybackEvent(job, 'usenet-plan-save-failed', 'Could not save source for future playback.', { elapsedMs: Math.round(performance.now() - started) });
  }
}

function jobEvent(job, activity, message, details = {}) {
  notifyPlayback(job);
  recordJobEvent(job, activity, message, details);
}

function recordJobEvent(job, activity, message, details) {
  logPlaybackEvent(job, activity, message, details);
  job.events ||= [];
  job.events.push({ at: Date.now(), activity, message, ...details });
  if (job.events.length > 80) job.events.splice(0, job.events.length - 80);
}
function startReleaseSelection(job, releases, blocked) {
  job.releaseSelection = {
    start: Math.max(0, Number(job.selectionStart) || 0),
    source: job.manualRelease ? 'manual' : 'search',
    candidates: releases.slice(0, 80).map((release, index) => ({
      number: index + 1, title: release.title, resolution: releaseResolution(release), size: Number(release.size) || 0,
      quality: releaseQuality(release, job.media),
      status: blocked[index] ? 'skipped' : 'queued', reason: blocked[index] || ''
    }))
  };
  notifyPlayback(job);
}
function markReleaseSelection(job, index, status, reason = '') {
  const candidate = job.releaseSelection?.candidates?.[index];
  if (status === 'checking') { delete job.videoHandling; delete job.quality; }
  if (!candidate) return;
  candidate.status = status;
  candidate.reason = reason;
  notifyPlayback(job);
}
function finishReleaseSelection(job, selectedIndex) {
  const candidates = job.releaseSelection?.candidates;
  if (!candidates) return;
  for (let index = 0; index < candidates.length; index++) {
    if (index === selectedIndex) {
      const videoHandling = job.videoHandling || (job.mode === 'cached' ? 'Playing prepared file · original conversion details unavailable' : describeVideoHandling(job.strategy));
      Object.assign(candidates[index], { status: 'selected', reason: 'Playback source selected.', videoHandling });
      job.quality = { ...candidates[index].quality, videoHandling };
    }
    else if (candidates[index].status === 'queued') Object.assign(candidates[index], {
      status: 'not-tried', reason: 'Selection stopped after finding a playable source.'
    });
  }
  notifyPlayback(job);
}
function stopReleaseSelection(job, reason) {
  const candidates = job.releaseSelection?.candidates;
  if (!candidates) return;
  for (let index = 0; index < candidates.length; index++) {
    if (candidates[index].status === 'checking') Object.assign(candidates[index], { status: 'rejected', reason });
    else if (candidates[index].status === 'queued') Object.assign(candidates[index], {
      status: 'not-tried', reason: 'Selection stopped before this release was checked.'
    });
  }
  notifyPlayback(job);
}
function reusedReleaseSelection(job, release, reason) {
  startReleaseSelection(job, [{ title: release }], ['']);
  job.releaseSelection.source = 'saved source';
  finishReleaseSelection(job, 0);
  job.releaseSelection.candidates[0].reason = reason;
}
function playbackOutputMonitor(job) {
  if (!job.diagnosticsEnabled) return undefined;
  const meter = createVideoOutputMeter(sample => jobEvent(job, 'video-output-rate', `Live video output: ${sample.viewingSpeed.toFixed(1)}× viewing speed over ${(sample.elapsedMs / 1000).toFixed(0)}s.`, sample));
  return ({ position, paused }) => meter.record(position, paused);
}
function setJob(job, status, message, progress = job.progress) {
  const changed = job.status !== status || job.message !== message;
  Object.assign(job, { status, message, progress });
  if (changed) jobEvent(job, status, message, { progress });
}
const downloadNotifications = new WeakMap();
function updateDownload(job, state, maximum = 85) {
  const elapsed = Math.max((Date.now() - state.started) / 1000, 0.1);
  const speed = state.bytes / elapsed;
  const remainingSeconds = state.completed ? Math.round(elapsed / state.completed * (state.total - state.completed)) : null;
  Object.assign(job, {
    progress: Math.min(maximum, Math.round(state.completed / state.total * maximum)),
    download: { completedSegments: state.completed, totalSegments: state.total, bytes: state.bytes, bytesPerSecond: speed, remainingSeconds },
    message: `Downloading · ${state.completed}/${state.total} segments${remainingSeconds ? ` · about ${remainingSeconds}s remaining` : ''}`
  });
  // Wake watch-page status requests without sending a response per article.
  const now = Date.now(), last = downloadNotifications.get(state);
  if (last === undefined || now - last >= 1000 || state.completed >= state.total) {
    downloadNotifications.set(state, now);
    notifyPlayback(job);
  }
}
async function writePostedFile(posted, path, settings, job, state, maximum) {
  return writePostedFiles([{ posted, path }], settings, job, state, maximum);
}
async function cacheDirect(job, settings) {
  setJob(job, 'downloading', job.offlineDownload ? 'Downloading a copy for offline playback…' : 'Direct playback was unavailable. Downloading the video first…', 0);
  await mkdir(PLAYBACK_CACHE_ROOT, { recursive: true });
  const directory = job.directory || await mkdtemp(join(PLAYBACK_CACHE_ROOT, 'playback-'));
  job.directory = directory;
  const path = join(directory, filename(job.file.subject, 'video'));
  const state = { completed: 0, total: job.file.segments.length, bytes: 0, started: Date.now() };
  await writePostedFile(job.file, path, settings, job, state, 90);
  throwIfDownloadCancelled(job);
  setJob(job, 'optimizing', 'Download complete. Checking browser compatibility…', 95);
  const optimized = await optimizeCachedVideo(job, path, settings);
  throwIfDownloadCancelled(job);
  Object.assign(job, { status: 'ready', message: optimized.mode === 'cached-convert' ? 'Video prepared. Opening the browser stream…' : 'Video prepared. Opening playback…', progress: 100, mode: 'cached', ...optimized });
  jobEvent(job, 'ready', job.message, { release: job.release || null, strategy: job.strategy || null, mode: job.mode });
}
export async function writePostedFiles(files, settings, job, state, maximum = 85, connect = connectNntp) {
  if (job.offlineDownload) settings = { ...settings, backgroundJob: job };
  return downloadPostedFiles(files, settings, job, state, { connect, decode: decodeYenc, progress: () => updateDownload(job, state, maximum) });
}
async function tryProgressiveArchive(job, settings, archives) {
  if (!job.progressiveArchiveDisabled && !job.offlineDownload && !job.downloadReplacement && progressiveArchiveVolumes(archives)) {
    setJob(job, 'selecting', 'Opening the archive for progressive playback…', 45);
    try {
      job.archives = archives;
      const source = await progressiveSource(job, settings);
      const suggested = playbackStrategy(source.metadata.name, job.release);
      // Status subscribers can run before our caller resumes. Opening the
      // archive must not expose it as playable while preflight is still pending.
      Object.assign(job, { progressiveArchive: true, file: { subject: source.metadata.name }, strategy: suggested === 'raw' ? 'remux' : suggested, mode: 'direct', status: 'selecting', progress: 45, message: 'Archive video opened for progressive playback.' });
      jobEvent(job, 'archive-progressive-opened', job.message, source.randomAccess
        ? { randomAccess: true, totalBytes: source.metadata.size }
        : { extractedBytes: source.available, totalBytes: source.metadata.size });
      return true;
    } catch (error) {
      // Full downloading cannot restore a missing required article or unlock an
      // encrypted archive: this app has no archive password or repair support.
      if (error.code === 'USENET_ARTICLE_MISSING' || terminalArchiveCode(error) || /encrypt/i.test(error.message)) {
        const unavailableCode = error.code === 'USENET_ARTICLE_MISSING' ? error.code : terminalArchiveCode(error) || 'ARCHIVE_ENCRYPTED';
        throw Object.assign(new Error(unavailableCode === 'USENET_ARTICLE_MISSING'
          ? 'Required archive articles are missing from the provider.'
          : unavailableCode === 'ARCHIVE_ENCRYPTED' ? 'This archive is encrypted and no archive password is available.'
          : 'This archive uses an unsupported packing method.'), { code: 'ARCHIVE_UNAVAILABLE', unavailableCode });
      }
      jobEvent(job, 'archive-progressive-fallback', 'Progressive extraction is unavailable. Preparing the full archive.', { reason: error.message });
    }
  }
  return false;
}
async function prepareArchive(job, settings, archives) {
  if (await tryProgressiveArchive(job, settings, archives)) {
    setJob(job, 'ready', 'Archive video is ready for progressive playback.', 100);
    return;
  }
  await job.archiveSource?.close(); delete job.archiveSource; if (job.progressiveArchive) delete job.file; delete job.progressiveArchive;
  setJob(job, 'downloading', 'This release cannot stream directly. Downloading the archive first…', 0); const previousDirectory = job.directory; const root = job.offlineDownload && previousDirectory ? previousDirectory : PLAYBACK_CACHE_ROOT; await mkdir(root, { recursive: true }); const directory = await mkdtemp(join(root, job.offlineDownload ? 'candidate-' : 'playback-')); job.directory = directory; const names = archiveFilenames(archives); const total = archives.reduce((sum, file) => sum + file.segments.length, 0), state = { completed: 0, total, bytes: 0, started: Date.now() };
  try {
    await writePostedFiles(archives.map((posted, index) => ({ posted, path: join(directory, names[index]) })), settings, job, state, 85);
    throwIfDownloadCancelled(job);
    setJob(job, 'extracting', 'Download complete. Extracting the video…', 90);
    await extractPostedArchive(directory, archives, names, job);
    throwIfDownloadCancelled(job);
    const extracted = await extractedVideo(directory);
    if (!extracted) throw new Error('The archive did not contain a supported video file.');
    setJob(job, 'optimizing', 'Video extracted. Checking browser compatibility…', 95);
    const optimized = await optimizeCachedVideo(job, join(directory, extracted), settings);
    throwIfDownloadCancelled(job);
    Object.assign(job, { status: 'ready', message: optimized.mode === 'cached-convert' ? 'Video prepared. Opening the browser stream…' : 'Video prepared. Opening playback…', progress: 100, mode: 'cached', ...optimized });
    jobEvent(job, 'ready', job.message, { release: job.release || null, strategy: job.strategy || null, mode: job.mode });
  } catch (error) { await rm(directory, { recursive: true, force: true }); job.directory = previousDirectory; throw error; }
}
async function savedPlanAvailable(plan, settings, timing) {
  let started = timing && performance.now();
  const client = await connectNntp(settings);
  if (timing) timing.connectionMs = Math.round(performance.now() - started);
  async function check(segment, metric) {
    if (!timing) return client.has(segment.id);
    started = performance.now();
    try { return await client.has(segment.id); }
    finally { timing[metric] = Math.round(performance.now() - started); }
  }
  try { return await check(plan.file.segments[0], 'firstArticleMs') && await check(plan.file.segments.at(-1), 'tailArticleMs'); }
  catch { return false; }
  finally { client.close(); }
}
export async function preparePlayback(job, settings, { search = findReleases, load = loadNzb, check = postedFileAvailable, archive = prepareArchive, cache = cacheDirect, progressive = archive === prepareArchive ? tryProgressiveArchive : null, health = releaseHealth, plans = playbackPlans, archivePlans = archiveResumePlans, persistence = plans === playbackPlans ? playbackPersistence : null, verify = savedPlanAvailable, connectAhead = search === findReleases && load === loadNzb && check === postedFileAvailable ? settings => nntpPool.warm(settings) : null, preflight = check === postedFileAvailable ? preflightLiveCandidate : null, torrentOnly = false, archiveCheck = search === findReleases && load === loadNzb && check === postedFileAvailable ? archiveArticlesAvailable : null, archiveHeader = search === findReleases && load === loadNzb && check === postedFileAvailable ? archiveHeaderReadiness : null, hints = search === findReleases && load === loadNzb && check === postedFileAvailable ? releaseHints : null } = {}) {
  let torrentAttempted = false;
  const prepareTorrent = async () => {
    if (torrentAttempted) return false;
    torrentAttempted = true;
    return prepareTorrentPlayback(job, settings, persistence, preflight || preflightLiveCandidate);
  };
  job.frameInterpolation = Boolean(settings.frameInterpolation);
  const automaticForeground = !job.manualRelease && !settings.manualReleaseSelection && !job.offlineDownload;
  if (automaticForeground && job.selectionStart > 0) {
    const retained = await takeRetainedHlsSession(job, settings, job.selectionStart);
    if (retained) {
      job.preparedSession = retained;
      setJob(job, 'ready', 'Resuming prepared playback.', 100);
      return;
    }
  }
  const providerHints = hints?.forProvider(settings);
  let releaseArchives, savedArchivePlan;
  const knownArchive = release => {
    if (!releaseArchives?.size && !savedArchivePlan) return;
    const key = releaseIdentity(release);
    if (releaseArchives?.has(key)) return releaseArchives.get(key);
    if (savedArchivePlan && (savedArchivePlan.releaseKey ? savedArchivePlan.releaseKey === key : savedArchivePlan.release === release.title)) return 'archive';
  };
  const preferences = { manualReleaseSelection: settings.manualReleaseSelection, allowUnverifiedAnimeAudio: true, knownArchive };
  const equivalentPreference = release => releasePreferenceKey(release, job.media, preferences);
  const reuseSource = release => !automaticForeground || job.selectionStart > 0 || !releaseUpscaled(release);
  const rememberArchive = (release, progressiveVolumes) => {
    void persistence?.setReleaseArchive?.(job.media, settings, releaseIdentity(release), progressiveVolumes ? 'archive' : 'download').catch(() => {});
  };
  const recoveringSource = Boolean(job.rejectedReleases?.size);
  let failedPlanRelease = null;
  let savedDownloadChoice = null;
  let archivePlaybackError = null;
  const checkArchivePlayback = async () => {
    archivePlaybackError = null;
    const readyMessage = job.message === 'Archive video opened for progressive playback.' ? 'Archive video is ready for progressive playback.' : job.message;
    if (!preflight || !settings.usenetHost || job.offlineDownload) {
      setJob(job, 'ready', readyMessage, 100);
      return true;
    }
    setJob(job, 'selecting', 'Checking archive playback opening…', 45);
    try {
      // Validate a first playable segment, including when reusing an archive.
      job.preparedSession = await preflight(job, settings, job.selectionStart || 0, { firstSegmentMs: 20000 });
      setJob(job, 'ready', readyMessage, 100);
      if (persistence && !job.manualRelease && !settings.manualReleaseSelection
        && job.archiveSource?.randomAccess && job.archiveSource.complete && !job.archiveSource.failure
        && !job.archiveSource.closed) {
        void saveUsenetPlaybackPlan(job, settings, persistence, {
          archives: job.archives, release: job.release, releaseKey: job.releaseKey, strategy: job.strategy
        });
      }
      return true;
    } catch (error) {
      if (isDownloadCancelled(job, error) || error.code === 'PLAYBACK_BUSY') throw error;
      archivePlaybackError = error;
      const releaseKey = job.releaseKey || job.release;
      job.rejectedReleases ||= new Set();
      job.rejectedReleases.add(releaseKey);
      if (['USENET_ARTICLE_MISSING', 'INVALID_MEDIA_TIMELINE', 'INVALID_MEDIA_DURATION'].includes(error.code)) await health.reject(settings, job.media, releaseKey);
      archivePlans.delete?.(job.media);
      if (job.archives?.length) await persistence?.deleteArchiveLayout?.(job.archives, settings).catch(() => {});
      jobEvent(job, 'release-rejected', `Archive playback check failed: ${error.message}`, { release: job.release });
      await job.archiveSource?.close?.();
      delete job.archiveSource; delete job.progressiveArchive; delete job.archiveResume;
      // Keep the archive volumes so an explicit retry can prepare a full copy
      // when this was the only release. The failed live source is discarded.
      delete job.file; delete job.preparedSession;
      return false;
    }
  };
  try {
    if (torrentOnly) {
      throwIfDownloadCancelled(job);
      if (!await prepareTorrent()) throw new Error('No alternative torrent passed the playback startup check.');
      return;
    }
    let savedPlan = null;
    if (!job.manualRelease && persistence) {
      const started = job.diagnosticsEnabled && performance.now();
      savedPlan = await persistence.getPlan(job.media, settings).catch(() => null);
      if (job.diagnosticsEnabled) recordJobEvent(job, 'saved-plan-lookup', 'Looked up the saved playback source.', {
        elapsedMs: Math.round(performance.now() - started),
        sourceKind: savedPlan?.file ? 'standalone' : savedPlan?.archives ? 'archive' : savedPlan?.torrentSource ? 'torrent' : 'none'
      });
    }
    if (!job.offlineDownload && savedPlan?.torrentSource) torrentPlans.set(job.media, savedPlan.torrentSource, playbackScope(settings));
    if (!job.offlineDownload && !job.manualRelease && torrentPlans.get(job.media, playbackScope(settings))) {
      if (await prepareTorrent()) return;
    }
    delete job.torrentSource;
    if (search === findReleases && (!settings.usenetHost || !settings.indexerKey || !settings.indexerUrl)) {
      if (await prepareTorrent()) return;
      throw new Error('No configured source has a suitable streamable release.');
    }
    if (job.progressiveArchive && job.rejectedReleases?.has(job.releaseKey || job.release)) {
      await job.archiveSource?.close(); delete job.archiveSource; delete job.progressiveArchive; delete job.file;
    }
    throwIfDownloadCancelled(job);
    settings.signal?.throwIfAborted();
    if (!job.manualRelease) {
      let plan = plans.get(job.media, playbackScope(settings));
      if (plan && releaseDynamicRange(plan.release) !== 'sdr') {
        plans.delete(job.media);
        plan = null;
      }
      if (!plan && persistence) {
        const saved = savedPlan;
        if (saved?.file?.segments?.length && reuseSource(saved.release) && postedFileByteLayout(saved.file)
          && releaseDynamicRange(saved.release) === 'sdr'
          && !job.rejectedReleases?.has(saved.releaseKey || saved.release) && !await health.has(settings, job.media, saved.releaseKey || saved.release)) {
          // A restored plan keeps its original validation, with a cheap live
          // first/tail availability check before reuse after a restart.
          const timing = job.diagnosticsEnabled ? {} : undefined;
          const started = timing && performance.now();
          let available;
          try { available = await verify(saved, settings, timing); }
          finally {
            if (timing) recordJobEvent(job, 'saved-plan-availability', 'Checked live availability of the saved Usenet source.', {
              ...timing, elapsedMs: Math.round(performance.now() - started), outcome: available == null ? 'error' : available ? 'available' : 'unavailable'
            });
          }
          if (available) {
            plan = { ...saved, prefetchedSegments: new Map() };
            plans.set(job.media, plan, playbackScope(settings));
            jobEvent(job, 'persistent-plan-hit', 'Reusing the validated source saved on disk.');
          }
        }
      }
      if (plan && reuseSource(plan.release) && !job.rejectedReleases?.has(plan.releaseKey || plan.release) && !await health.has(settings, job.media, plan.releaseKey || plan.release)) {
        Object.assign(job, { ...plan, prefetchedSegments: new Map(plan.prefetchedSegments) });
        try {
          if (preflight && !job.offlineDownload && plan.strategy !== 'raw') {
            job.preparedSession = await preflight(job, settings, job.selectionStart || 0);
          }
          if (job.offlineDownload) {
            await cache(job, settings);
            return;
          }
          Object.assign(job, { status: 'ready', message: plan.strategy === 'raw' ? 'Reusing the direct stream selected earlier.' : 'Reusing the browser-compatible stream selected earlier.', progress: 100, mode: 'direct' });
          reusedReleaseSelection(job, plan.release, 'Saved source passed its live playback check; search was skipped.');
          jobEvent(job, 'plan-cache-hit', job.message, { release: plan.release, strategy: plan.strategy, mode: 'direct' });
          return;
        } catch (error) {
          if (isDownloadCancelled(job, error) || error.code === 'PLAYBACK_BUSY') throw error;
          failedPlanRelease = plan.releaseKey || plan.release;
          if (!['INVALID_MEDIA_TIMELINE', 'INVALID_MEDIA_DURATION'].includes(error.code)) savedDownloadChoice = { ...plan, firstSegment: plan.prefetchedSegments?.get(0) };
          jobEvent(job, 'release-rejected', `Saved stream failed its playback check: ${error.message}`, { release: plan.release });
          plans.delete(job.media);
          if (persistence) await persistence.deletePlan(job.media).catch(() => {});
        }
      }
    }
    if (connectAhead && settings.usenetHost && !job.offlineDownload && !job.nextPreparation) {
      void connectAhead(settings).then(() => jobEvent(job, 'provider-connected', 'Provider connection ready for source checks.')).catch(() => {});
    }
    if (!job.manualRelease && !job.offlineDownload && !job.downloadReplacement && !job.progressiveArchiveDisabled) {
      const saved = archivePlans.get(job.media, playbackScope(settings));
      if (saved && releaseDynamicRange(saved.release) !== 'sdr') archivePlans.delete?.(job.media);
      if (saved && reuseSource(saved.release) && releaseDynamicRange(saved.release) === 'sdr'
        && !job.rejectedReleases?.has(saved.releaseKey || saved.release)
        && !await health.has(settings, job.media, saved.releaseKey || saved.release)) {
        Object.assign(job, saved, { archiveResume: true, status: 'selecting', mode: 'direct', progress: 45, message: 'Reusing the archive video prepared earlier.' });
        if (await checkArchivePlayback()) {
          reusedReleaseSelection(job, saved.release, 'Previously prepared archive passed its live playback check; search was skipped.');
          jobEvent(job, 'archive-resume-hit', job.message, saved.archiveSource.randomAccess
            ? { randomAccess: true, totalBytes: saved.archiveSource.metadata.size }
            : { extractedBytes: saved.archiveSource.available, totalBytes: saved.archiveSource.metadata.size });
          return;
        }
      }
    }
    if (progressive && savedPlan?.archives?.length && reuseSource(savedPlan.release) && !job.manualRelease && !settings.manualReleaseSelection
      && !job.offlineDownload && !job.downloadReplacement && !job.progressiveArchiveDisabled
      && releaseDynamicRange(savedPlan.release) === 'sdr'
      && !job.rejectedReleases?.has(savedPlan.releaseKey || savedPlan.release)
      && !await health.has(settings, job.media, savedPlan.releaseKey || savedPlan.release)) {
      const releaseKey = savedPlan.releaseKey || savedPlan.release;
      Object.assign(job, { archives: savedPlan.archives, release: savedPlan.release, releaseKey });
      try {
        if (await progressive(job, settings, savedPlan.archives) && await checkArchivePlayback()) {
          reusedReleaseSelection(job, savedPlan.release, 'Saved archive passed fresh playback validation; search was skipped.');
          jobEvent(job, 'persistent-archive-plan-hit', 'Reopened the successful archive source saved on disk.');
          return;
        }
      } catch (error) {
        if (isDownloadCancelled(job, error) || error.code === 'PLAYBACK_BUSY') throw error;
        if (error.code === 'USENET_ARTICLE_MISSING' || error.unavailableCode === 'USENET_ARTICLE_MISSING') await health.reject(settings, job.media, releaseKey);
        const terminal = terminalArchiveCode(error);
        if (terminal) await health.reject(settings, job.media, releaseKey, terminal);
        jobEvent(job, 'release-rejected', `Saved archive failed its live check: ${error.message}`, { release: savedPlan.release });
      }
      failedPlanRelease = releaseKey;
      archivePlans.delete?.(job.media);
      await job.archiveSource?.close?.().catch(() => {});
      delete job.archiveSource; delete job.progressiveArchive; delete job.archiveResume;
      delete job.archives; delete job.file; delete job.preparedSession;
      await persistence.deletePlan(job.media).catch(() => {});
    }
    const searchCandidates = async () => {
      if (automaticForeground) {
        if (savedPlan?.archives?.length) savedArchivePlan = savedPlan;
        releaseArchives = await persistence?.getReleaseArchives?.(job.media, settings).catch(() => null);
      }
      return search(settings, job.media, true, { allowUnverifiedAnimeAudio: true, knownArchive });
    };
    setJob(job, 'selecting', 'Finding the best available release…', 5); let releases = job.manualRelease ? [job.manualRelease] : await searchCandidates();
    releases = releases.filter(release => releaseDynamicRange(release) === 'sdr');
    if (automaticForeground && providerHints) releases = providerHints.order(releases, equivalentPreference);
    if (!releases.length) {
      startReleaseSelection(job, [], []);
      throw new Error('No compatible SDR release was found for this title.');
    }
    jobEvent(job, 'search', `Found ${releases.length} SDR candidate${releases.length === 1 ? '' : 's'}.`); const archiveChoices = [];
    let obfuscatedProbes = 0;
    const missingArchiveProbes = new Map();
    const missingArchive = resolution => {
      const failures = (missingArchiveProbes.get(resolution) || 0) + 1;
      missingArchiveProbes.set(resolution, failures);
      if (failures === 4) jobEvent(job, 'archive-resolution-deferred',
        `Deferring ${resolution || 'unknown'}p candidates behind other resolutions after four missing-article failures.`);
    };
    const rejected = await Promise.all(releases.map(release => health.get
      ? health.get(settings, job.media, releaseIdentity(release)) : health.has(settings, job.media, releaseIdentity(release))));
    const blocked = releases.map((release, index) => rejected[index]
      ? rejected[index].reason === 'ARCHIVE_ENCRYPTED' ? 'Confirmed encrypted archive is on a temporary cooldown.'
        : rejected[index].reason === 'ARCHIVE_UNSUPPORTED' ? 'Confirmed unsupported archive is on a temporary cooldown.'
        : 'Previously rejected source is on a temporary cooldown.'
      : releaseIdentity(release) === failedPlanRelease ? 'Saved source failed its live playback check.'
      : job.rejectedReleases?.has(releaseIdentity(release)) ? 'Already rejected during this playback attempt.' : '');
    startReleaseSelection(job, releases, blocked);
    const candidateIndices = [];
    releases = releases.filter((_, index) => {
      if (blocked[index]) return false;
      candidateIndices.push(index);
      return true;
    });
    // Keep three HTTP requests and two BODY checks active independently, with
    // six-candidate lookahead restricted to the current audio and playback tier.
    const descriptionLimit = concurrencyLimit(3);
    const checkLimit = concurrencyLimit(Number(settings.maxConnections) === 1 ? 1 : 2);
    // One lightweight archive sequence shares the provider pool with playback.
    const archiveCheckLimit = concurrencyLimit(1);
    const articleChecks = new Map();
    const assertArticleSetAvailable = async identity => {
      const rejection = identity && (health.get ? await health.get(settings, job.media, identity) : await health.has(settings, job.media, identity));
      if (rejection) {
        const code = terminalArchiveCode({ code: rejection.reason });
        throw Object.assign(new Error(code ? 'These archive articles were already confirmed encrypted or unsupported.'
          : 'These articles were already confirmed missing from this provider.'), { code: code || 'DUPLICATE_MISSING_ARTICLES' });
      }
    };
    const rememberMissingArticles = async (identity, error) => {
      if (identity && error?.code === 'USENET_ARTICLE_MISSING') await health.reject(settings, job.media, identity);
    };
    const rememberTerminalArchive = async (identity, error) => {
      const code = terminalArchiveCode(error);
      if (identity && code) await health.reject(settings, job.media, identity, code);
    };
    const checkDirect = (direct, identity, signal, onOpeningArticle) => {
      const queued = performance.now();
      const previous = articleChecks.get(identity);
      const checking = (async () => {
        await previous;
        signal?.throwIfAborted();
        await assertArticleSetAvailable(identity);
        try {
          return await checkLimit(async () => {
            signal?.throwIfAborted();
            const started = performance.now();
            const result = await check(direct, { ...settings, signal, onOpeningArticle: onOpeningArticle
              && (first => onOpeningArticle(first, Math.round(performance.now() - started))) });
            if (onOpeningArticle) jobEvent(job, 'release-articles-checked', 'Direct-media article checks completed.', {
              queueMs: Math.round(started - queued), elapsedMs: Math.round(performance.now() - started)
            });
            return result;
          });
        } catch (error) { await rememberMissingArticles(identity, error); throw error; }
      })();
      const settled = checking.then(() => {}, () => {});
      articleChecks.set(identity, settled);
      void settled.then(() => { if (articleChecks.get(identity) === settled) articleChecks.delete(identity); });
      return checking;
    };
    const directNzbs = new Map();
    const describe = async (release, signal, directCandidate, overlapOpening = false) => {
      const combined = settings.signal ? AbortSignal.any([signal, settings.signal]) : signal;
      const measure = directCandidate && settings.playbackDiagnostics;
      let batch;
      const { nzb, elapsedMs, transfer } = directNzbs.get(release) || await descriptionLimit(async () => {
        combined.throwIfAborted();
        let transfer;
        const started = performance.now();
        const loadSettings = overlapOpening ? { ...settings, onNzbOpeningPrefix: prefix => {
          batch = startOpeningArticleBatch(prefix, settings, combined);
          if (measure) jobEvent(job, 'opening-articles-started', 'Started opening article reads during the NZB transfer.', {
            candidate: directCandidate, articleCount: prefix.ids.length, elapsedMs: Math.round(performance.now() - started)
          });
        } } : settings;
        try {
          const result = await load(release, loadSettings, combined, measure ? timing => { transfer = timing; } : undefined);
          combined.throwIfAborted();
          const elapsedMs = Math.round(performance.now() - started);
          providerHints?.record(releaseIdentity(release), { elapsedMs });
          return { nzb: result, elapsedMs, transfer };
        } catch (error) { batch?.cancel(); throw error; }
      });
      const { checkpoints, ...transferTiming } = transfer || {};
      const offsets = checkpoints && new Map();
      const files = nzbFiles(nzb, offsets), videos = videosFrom(files), [direct] = videos, archives = archivesFrom(files);
      if (batch) {
        if (direct?.subject === batch.subject && batch.ids.every((id, index) => direct.segments[index]?.number === index + 1 && direct.segments[index].id === id)) {
          openingArticleBatches.set(direct, batch);
          setTimeout(() => openingArticleBatches.delete(direct), 5000).unref();
        } else batch.cancel();
      }
      const progressiveVolumes = !direct && archives.length ? progressiveArchiveVolumes(archives) : null;
      if (!direct && archives.length) rememberArchive(release, progressiveVolumes);
      const articleSet = articleSetIdentity(direct ? [direct] : archives);
      if (directCandidate) {
        const strategy = direct && playbackStrategy(direct.subject, release.title);
        const standalone = strategy === 'raw' || strategy === 'remux';
        if (measure) jobEvent(job, 'release-nzb-ready', 'Shortlisted NZB fetched and inspected.', {
          candidate: directCandidate, release: release.title, elapsedMs, ...transferTiming, standalone,
          ...(direct && offsets ? nzbOpeningTiming(offsets.get(direct), checkpoints, videos.length) : {})
        });
        if (!standalone) {
          directNzbs.set(release, { nzb, elapsedMs });
          return null;
        }
        return { nzb, direct, archives, articleSet, elapsedMs };
      }
      const firstSegment = direct ? await checkDirect(direct, articleSet, combined) : null;
      if (firstSegment) providerHints?.record(releaseIdentity(release), { available: true });
      let archiveKind = 'unknown', prefetchedArchiveHeader = null;
      if (progressiveVolumes && (archiveHeader || archiveCheck) && automaticForeground
        && Number(settings.maxConnections) !== 1) {
        try {
          await archiveCheckLimit(async () => {
            try {
              combined.throwIfAborted();
              await assertArticleSetAvailable(articleSet);
              // The deadline starts on admission and covers header plus STAT work.
              const probeSignal = AbortSignal.any([combined, AbortSignal.timeout(1500)]);
              if (archiveHeader && (Number(settings.maxConnections) || 4) > 2) {
                try {
                  const result = await archiveHeader(archives, { ...settings, signal: probeSignal });
                  archiveKind = result.kind; prefetchedArchiveHeader = result.header;
                } catch (error) {
                  combined.throwIfAborted();
                  if (terminalArchiveCode(error) || error.code === 'USENET_ARTICLE_MISSING') throw error;
                  // Unknown or incomplete headers leave ordinary opening available.
                }
              }
              if (!archiveCheck || providerHints?.get(articleSet)?.available === true) return;
              const available = await archiveCheck(archives, { ...settings, signal: probeSignal });
              if (available !== null) {
                providerHints?.record(articleSet, { available: true });
                providerHints?.record(releaseIdentity(release), { available: true });
              }
            } catch (error) {
              combined.throwIfAborted();
              // Publish the fingerprint rejection before admitting another upload.
              await rememberTerminalArchive(articleSet, error);
              await rememberMissingArticles(articleSet, error);
              throw error;
            }
          });
        } catch (error) {
          combined.throwIfAborted();
          if (terminalArchiveCode(error) || error.code === 'USENET_ARTICLE_MISSING') {
            if (error.code === 'USENET_ARTICLE_MISSING') providerHints?.record(releaseIdentity(release), { available: false });
            error.archivePrecheck = true; error.articleSet = articleSet;
            throw error;
          }
          if (error.code === 'DUPLICATE_MISSING_ARTICLES') throw error;
          // Provider errors/timeouts are inconclusive; foreground BODY checks decide.
        }
      }
      return { nzb, direct, archives, firstSegment, articleSet, archiveHeader: prefetchedArchiveHeader,
        streamingReadiness: direct && firstSegment ? 0 : archiveKind === 'stored' ? 1 : archiveKind === 'extract' ? 2 : 3 };
    };
    // Keep the unfiltered ranking as fallback without asking the indexer again.
    const directIndices = [];
    if (releases.length && automaticForeground && !settings.frameInterpolation && !job.nextPreparation && !job.downloadReplacement) {
      const resolution = releaseResolution(releases[0]);
      for (let i = 0; i < releases.length && directIndices.length < 3; i++) {
        if (releaseResolution(releases[i]) === resolution && likelyDirectRelease(releases[i], job.media, knownArchive(releases[i]))) directIndices.push(i);
      }
    }
    async function* candidates() {
      const tried = new Set();
      if (directIndices.length) {
        const originalDirect = index => candidateIndices[directIndices[index]];
        for await (const result of prefetchReleaseDescriptions(directIndices,
          (index, signal) => describe(releases[index], signal, candidateIndices[index] + 1,
            index === 0 && load === loadNzb && settings.usenetHost && Number(settings.maxConnections) !== 1 && !job.selectionStart), 3, undefined, undefined, {
            deferSlow: true,
            readinessKey: index => equivalentPreference(releases[index]),
            isReady: Boolean,
            onDeferred: (preferred, replacement) => {
              markReleaseSelection(job, originalDirect(preferred), 'deferred', 'NZB exceeded its 1.5-second grace; trying a ready equivalent first.');
              jobEvent(job, 'release-nzb-deferred', 'Trying a ready standalone NZB while the preferred fetch remains available as fallback.', {
                candidate: originalDirect(preferred) + 1, replacement: originalDirect(replacement) + 1
              });
            }
          })) {
          if (!result.value && !result.error) continue;
          const index = directIndices[result.index];
          tried.add(index);
          yield { ...result, index, directFirst: true };
        }
      }
      const fallback = releases.flatMap((_, index) => tried.has(index) ? [] : [index]);
      const original = index => candidateIndices[fallback[index]];
      for await (const result of prefetchReleaseDescriptions(fallback.map(i => releases[i]), describe, 6,
      release => `${englishAudioRelease(release) ? 'english' : 'unverified'}:${Number(automaticForeground && releaseUpscaled(release.title))}:${releasePlaybackTier(release, knownArchive(release))}`,
      release => !job.manualRelease && !settings.manualReleaseSelection && (missingArchiveProbes.get(releaseResolution(release)) || 0) >= 4, {
        deferSlow: automaticForeground,
        readinessKey: equivalentPreference,
        preparedPriority: automaticForeground ? value => value.streamingReadiness : undefined,
        canPreferReady: (current, alternative, archive, standalone) =>
          !current.direct && current.archives.length > 0 && !knownArchive(archive)
          && alternative.firstSegment && playbackStrategy(alternative.direct.subject, standalone.title) === 'remux'
          && comparableStandalone(archive, standalone, job.media),
        onReadinessPreferred: (preferred, replacement) => {
          markReleaseSelection(job, original(preferred), 'deferred', 'An already checked source needs less playback preparation.');
          jobEvent(job, 'release-readiness-preferred', 'Trying an already checked source with less startup work.', {
            candidate: original(preferred) + 1, replacement: original(replacement) + 1
          });
        },
        onDeferred: (preferred, replacement) => {
          markReleaseSelection(job, original(preferred), 'deferred', 'Source description exceeded its 1.5-second grace; trying a ready equivalent first.');
          jobEvent(job, 'release-description-deferred', 'Trying a prepared equivalent while a slow source description remains available as fallback.', {
            candidate: original(preferred) + 1, replacement: original(replacement) + 1
          });
        }
      })) yield { ...result, index: fallback[result.index] };
    }
    // Exhaust the bounded search results before paying for a full archive download.
    let downloadChoice = savedDownloadChoice;
    for await (const description of candidates()) {
      const i = description.index;
      throwIfDownloadCancelled(job);
      settings.signal?.throwIfAborted();
      const release = releases[i];
      const needsEnglishTrack = !job.manualRelease && unverifiedAnimeAudioRelease(release);
      job.requireEnglishTrack = needsEnglishTrack;
      job.playbackTracks = [];
      const candidateIndex = candidateIndices[i];
      setJob(job, 'selecting', `Checking release ${i + 1} of ${releases.length}…`, 5 + Math.floor(i / releases.length * 36));
      markReleaseSelection(job, candidateIndex, 'checking', 'Inspecting NZB and provider availability.');
      jobEvent(job, 'release-check', release.title, { candidate: candidateIndex + 1,
        ...(description.directFirst ? { directFirst: true, nzbMs: description.value?.elapsedMs } : {}) });
      let articleSet = description.value?.articleSet || description.error?.articleSet;
      try {
        if (description.error) throw description.error;
        const { nzb, direct: checkedDirect, archives: checkedArchives, firstSegment: checkedFirst } = description.value; throwIfDownloadCancelled(job);
        let direct = checkedDirect, archives = checkedArchives;
        if (!direct && !archives.length && obfuscatedProbes < 2) {
          obfuscatedProbes++;
          setJob(job, 'selecting', 'Inspecting an obfuscated release…', 12 + i * 4);
          ({ direct, archives } = await probeObfuscatedNzb(nzb, settings));
          if (!direct && archives.length && persistence?.setReleaseArchive) rememberArchive(release, progressiveArchiveVolumes(archives));
          articleSet = articleSetIdentity(direct ? [direct] : archives);
        }
        if (direct) {
          setJob(job, 'selecting', 'Checking media availability…', 45);
          const strategy = playbackStrategy(direct.subject, release.title);
          const useSource = first => Object.assign(job, { file: direct, release: release.title, releaseKey: releaseIdentity(release), strategy, prefetchedSegments: new Map([[0, first]]) });
          let opening;
          let firstSegment = checkedFirst;
          if (description.directFirst) {
            const availability = checkDirect(direct, articleSet, settings.signal, (first, elapsedMs) => {
              jobEvent(job, 'release-opening-article', 'Validated the first Usenet article.', { elapsedMs });
              if (!preflight || strategy !== 'remux') return;
              useSource(first);
              opening = configurePlaybackAcceleration(job, strategy, false)
                .then(() => preflight(job, settings, job.selectionStart || 0, { availability }));
              void opening.catch(() => {});
            });
            try { firstSegment = await availability; }
            catch (error) {
              await opening?.catch(() => {});
              throw error;
            }
            if (firstSegment) providerHints?.record(releaseIdentity(release), { available: true });
          } else if (direct !== checkedDirect) {
            firstSegment = await checkDirect(direct, articleSet, settings.signal);
          }
          if (!firstSegment) {
            markReleaseSelection(job, candidateIndex, 'rejected', 'Required articles are unavailable or the video data is invalid.');
            jobEvent(job, 'release-rejected', 'Required articles are unavailable or the video data is invalid.', { release: release.title });
            continue;
          }
          if (!opening) {
            useSource(firstSegment);
            await configurePlaybackAcceleration(job, strategy, releaseDynamicRange(release) !== 'sdr');
          }
          if (!needsEnglishTrack && (job.offlineDownload || job.downloadReplacement)) {
            markReleaseSelection(job, candidateIndex, 'checking', 'Downloading a playable copy.');
            await cache(job, settings);
            finishReleaseSelection(job, candidateIndex);
            return;
          }
          const liveCheck = preflight && (strategy !== 'raw' || needsEnglishTrack);
          if (liveCheck) {
            try { job.preparedSession = await (opening || preflight(job, settings, job.selectionStart || 0)); }
            catch (error) {
              if (isDownloadCancelled(job, error) || error.code === 'PLAYBACK_BUSY') throw error;
              if (error.code === 'INVALID_MEDIA_TIMELINE' || error.code === 'INVALID_MEDIA_DURATION') {
                await health.reject(settings, job.media, releaseIdentity(release));
                markReleaseSelection(job, candidateIndex, 'rejected', `Playback startup check failed: ${error.message}`);
              } else if (needsEnglishTrack) {
                markReleaseSelection(job, candidateIndex, 'rejected', `Audio check failed: ${error.message}`);
              } else {
                downloadChoice ||= { file: direct, release: release.title, releaseKey: releaseIdentity(release), strategy, firstSegment, candidateIndex };
                markReleaseSelection(job, candidateIndex, 'deferred', `Live playback failed: ${error.message} May use a downloaded copy.`);
              }
              jobEvent(job, 'release-rejected', `Playback startup check failed: ${error.message}`, { release: release.title });
              continue;
            }
          }
          if (needsEnglishTrack && (!liveCheck || !hasEnglishAudioTrack(job.playbackTracks))) {
            markReleaseSelection(job, candidateIndex, 'rejected', 'English audio could not be verified from this source.');
            continue;
          }
          throwIfDownloadCancelled(job);
          Object.assign(job, { status: 'ready', message: strategy === 'raw' ? 'Direct stream selected.' : strategy === 'remux' ? 'Live browser-compatible stream selected.' : 'Live converted stream selected.', progress: 100, mode: 'direct' });
          finishReleaseSelection(job, candidateIndex);
          const openingBatch = openingArticleBatches.get(direct);
          jobEvent(job, 'ready', job.message, { release: release.title, strategy, mode: 'direct',
            ...(job.diagnosticsEnabled && openingBatch ? { openingArticlesReused: openingBatch.reused } : {}) });
          if (!job.manualRelease && !settings.manualReleaseSelection) {
            plans.set(job.media, { file: direct, release: release.title, releaseKey: releaseIdentity(release), strategy, videoAcceleration: job.videoAcceleration, prefetchedSegments: new Map([[0, firstSegment]]) }, playbackScope(settings));
            if (persistence) void saveUsenetPlaybackPlan(job, settings, persistence, { file: direct, release: release.title, releaseKey: releaseIdentity(release), strategy });
          }
          return;
        }
        if (archives.length && (!job.rejectedReleases?.size || job.downloadReplacement || progressive)) {
          if (needsEnglishTrack && (!progressive || job.offlineDownload)) {
            markReleaseSelection(job, candidateIndex, 'rejected', 'English audio cannot be checked before downloading this archive.');
            continue;
          }
          await assertArticleSetAvailable(articleSet);
          const choice = { archives, release: release.title, releaseKey: releaseIdentity(release), needsEnglishTrack, candidateIndex, articleSet,
            archiveHeader: description.value.archiveHeader };
          archiveChoices.push(choice);
          markReleaseSelection(job, candidateIndex, 'deferred', 'Archive needs progressive extraction or a full download.');
          jobEvent(job, 'archive-candidate', 'Release requires download and extraction.', { release: release.title });
          const resolution = releaseResolution(release);
          // Progressive extraction only reads enough of the ranked archive to
          // start playback. Try it now instead of inspecting every lower-ranked
          // NZB first; a failed attempt still leaves the original full-download
          // fallback ordered after all streamable candidates have been checked.
          if (progressive) {
            job.release = choice.release; job.releaseKey = choice.releaseKey; job.archives = choice.archives; job.archiveHeader = choice.archiveHeader;
            markReleaseSelection(job, candidateIndex, 'checking', 'Opening archive for progressive playback.');
            try {
              if (await progressive(job, settings, choice.archives)) {
                if (await checkArchivePlayback()) { finishReleaseSelection(job, candidateIndex); return; }
                if (archivePlaybackError?.code === 'USENET_ARTICLE_MISSING') {
                  await rememberMissingArticles(articleSet, archivePlaybackError);
                  choice.unavailable = archivePlaybackError;
                  markReleaseSelection(job, candidateIndex, 'rejected', archivePlaybackError.message);
                  missingArchive(resolution);
                } else if (!recoveringSource) {
                  markReleaseSelection(job, candidateIndex, 'deferred', 'Live archive opening failed; preparing the downloaded copy.');
                } else {
                  choice.unavailable = new Error('Archive could not start playback.');
                  markReleaseSelection(job, candidateIndex, 'rejected', choice.unavailable.message);
                }
              } else {
                if (needsEnglishTrack && recoveringSource) choice.unavailable = new Error('English audio could not be verified from this archive.');
                markReleaseSelection(job, candidateIndex, choice.unavailable ? 'rejected' : 'deferred', choice.unavailable?.message || 'Progressive opening was unavailable; full download may be tried.');
              }
            }
            catch (error) {
              if (error.code !== 'ARCHIVE_UNAVAILABLE') throw error;
              choice.unavailable = error;
              markReleaseSelection(job, candidateIndex, 'rejected', error.message);
              if (error.unavailableCode === 'USENET_ARTICLE_MISSING') {
                missingArchive(resolution);
                await rememberMissingArticles(articleSet, { code: error.unavailableCode });
                await health.reject(settings, job.media, choice.releaseKey);
              }
              await rememberTerminalArchive(articleSet, error);
              await rememberTerminalArchive(choice.releaseKey, error);
              jobEvent(job, 'release-rejected', error.message, { release: choice.release });
            }
          }
        } else {
          markReleaseSelection(job, candidateIndex, 'rejected', 'No supported video or archive was found.');
          jobEvent(job, 'release-rejected', 'No supported video or archive was found.', { release: release.title });
        }
      } catch (error) {
        if (isDownloadCancelled(job, error) || error.code === 'PLAYBACK_BUSY') throw error;
        if (!error.archivePrecheck) await rememberMissingArticles(articleSet, error);
        if (error.archivePrecheck && error.code === 'USENET_ARTICLE_MISSING') missingArchive(releaseResolution(release));
        if (['INVALID_USENET_ARTICLE', 'USENET_ARTICLE_MISSING', 'INVALID_MEDIA_DURATION', 'INVALID_MEDIA_TIMELINE', 'INVALID_MEDIA_DECODE'].includes(error.code)) await health.reject(settings, job.media, releaseIdentity(release));
        await rememberTerminalArchive(articleSet, error);
        await rememberTerminalArchive(releaseIdentity(release), error);
        if (error.code === 'DUPLICATE_MISSING_ARTICLES') jobEvent(job, 'duplicate-articles-skipped', error.message, { release: release.title });
        markReleaseSelection(job, candidateIndex, 'rejected', error.message || 'Release inspection failed.');
        jobEvent(job, 'release-rejected', error.message || 'Release inspection failed.', { release: release.title });
      }
    }
    if (settings.torrentIndexerUrl && await prepareTorrent()) return;
    if (downloadChoice && !job.rejectedReleases?.size) {
      const { candidateIndex: fallbackIndex, ...sourceChoice } = downloadChoice;
      Object.assign(job, { ...sourceChoice, prefetchedSegments: downloadChoice.firstSegment ? new Map([[0, downloadChoice.firstSegment]]) : new Map() });
      job.requireEnglishTrack = false;
      if (fallbackIndex !== undefined) markReleaseSelection(job, fallbackIndex, 'checking', 'Downloading a playable copy.');
      jobEvent(job, 'download-fallback', 'No candidate passed the playback startup check. Preparing the best direct release before playback.');
      await cache(job, settings);
      finishReleaseSelection(job, fallbackIndex);
      if (fallbackIndex === undefined && job.releaseSelection) job.releaseSelection.candidates.push({
        number: job.releaseSelection.candidates.length + 1, title: downloadChoice.release,
        resolution: releaseResolution({ title: downloadChoice.release }), size: 0,
        status: 'selected', reason: 'Previously saved source was prepared as a downloaded copy.'
      });
      return;
    }
    if (!archiveChoices.length) throw new Error('No compatible video release was found.');
    if (progressive) job.progressiveArchiveDisabled = true;
    if (job.rejectedReleases?.size && !job.downloadReplacement && recoveringSource) throw new Error('No replacement streaming archive is available. Try preparing a downloaded copy.');
    let lastError;
    for (const choice of archiveChoices) {
      if (choice.unavailable) { lastError = choice.unavailable; continue; }
      try {
        throwIfDownloadCancelled(job);
        await assertArticleSetAvailable(choice.articleSet);
        job.release = choice.release; job.releaseKey = choice.releaseKey; job.archives = choice.archives; job.archiveHeader = choice.archiveHeader; job.requireEnglishTrack = choice.needsEnglishTrack;
        markReleaseSelection(job, choice.candidateIndex, 'checking', 'Downloading and extracting archive.');
        await archive(job, settings, choice.archives);
        finishReleaseSelection(job, choice.candidateIndex);
        return;
      } catch (error) {
        if (isDownloadCancelled(job, error) || error.code === 'PLAYBACK_BUSY') throw error;
        lastError = error;
        await rememberMissingArticles(choice.articleSet, error);
        if (['INVALID_USENET_ARTICLE', 'USENET_ARTICLE_MISSING', 'INVALID_MEDIA_DURATION', 'INVALID_MEDIA_TIMELINE', 'INVALID_MEDIA_DECODE'].includes(error.code)) await health.reject(settings, job.media, choice.releaseKey);
        await rememberTerminalArchive(choice.articleSet, error);
        await rememberTerminalArchive(choice.releaseKey, error);
        markReleaseSelection(job, choice.candidateIndex, 'rejected', error.message || 'Archive preparation failed.');
        jobEvent(job, 'release-rejected', error.message || 'Archive preparation failed.', { release: choice.release });
        setJob(job, 'selecting', 'That release failed. Trying another…', 5);
      }
    }
    throw lastError || new Error('No release could be prepared.');
  } catch (error) {
    if (isDownloadCancelled(job, error) || settings.signal?.aborted) { stopReleaseSelection(job, 'Playback preparation cancelled.'); job.status = 'cancelled'; job.message = 'Preparation cancelled.'; return; }
    if (error.code !== 'PLAYBACK_BUSY') {
      try { if (await prepareTorrent()) return; }
      catch (torrentError) { error = isDownloadCancelled(job, torrentError) || settings.signal?.aborted ? torrentError : new Error(`${error.message} Torrent fallback: ${torrentError.message}`); }
    }
    if (isDownloadCancelled(job, error) || settings.signal?.aborted) { stopReleaseSelection(job, 'Playback preparation cancelled.'); job.status = 'cancelled'; job.message = 'Preparation cancelled.'; return; }
    stopReleaseSelection(job, error.message || 'Playback preparation failed.'); setJob(job, 'error', error.message || 'Playback preparation failed.', 0);
  }
}
async function startOfflineMediaDownload(media, settings) {
  const key = offlineMediaKey(media), records = await readOfflineRecords();
  if (!key || (media.type === 'tv' && (!Number.isInteger(Number(media.season)) || !Number.isInteger(Number(media.episode))))) throw new Error('Choose an individual episode or the whole series.');
  if (records.get(key)?.status === 'ready') return null;
  const existing = [...offlineJobs.values()].find(job => job.offlineKey === key && job.status !== 'error');
  if (existing) return existing;
  for (const [jobId, previous] of offlineJobs) if (previous.offlineKey === key && previous.status === 'error') offlineJobs.delete(jobId);
  const id = randomUUID(), directory = join(OFFLINE_ROOT, id);
  const job = { id, offlineKey: key, offlineDownload: true, directory, rootDirectory: directory, media: { ...media }, status: 'selecting', message: 'Queued for offline download…', progress: 0, created: Date.now(), diagnosticsEnabled: Boolean(settings.playbackDiagnostics), untaggedAudioTrack: Number(settings.untaggedAudioTrack) || 2, events: [] };
  offlineJobs.set(id, job);
  job.completion = (async () => {
    try {
      await preparePlayback(job, settings);
      if (job.status === 'ready' && !job.cancelled) {
        records.set(key, { key, media: job.media, status: 'ready', mode: job.mode, path: job.path, sourcePath: job.sourcePath, directory: job.directory, mime: job.mime, strategy: job.strategy, release: job.release || '', timelineValidated: Boolean(job.timelineValidated), decodeValidated: Boolean(job.decodeValidated), timelineRepaired: Boolean(job.timelineRepaired), downloadedAt: Date.now() });
        await writeOfflineRecords();
      }
      return job;
    } finally {
      if (job.cancelled) {
        job.status = 'cancelled'; job.message = 'Download cancelled.';
        await rm(job.rootDirectory, { recursive: true, force: true });
        offlineJobs.delete(job.id);
      }
    }
  })();
  return job;
}
async function startSeriesDownload(media, settings) {
  const requestedSeason = Number.isInteger(Number(media.season)) ? Number(media.season) : null;
  const batchKey = requestedSeason ? `tv:${media.id}:s${requestedSeason}` : `tv:${media.id}`;
  const existing = [...offlineSeriesJobs.values()].find(job => job.offlineKey === batchKey && !['ready', 'error'].includes(job.status));
  if (existing) return existing;
  for (const [jobId, previous] of offlineSeriesJobs) if (previous.offlineKey === batchKey && previous.status === 'error') offlineSeriesJobs.delete(jobId);
  const job = { id: randomUUID(), offlineKey: batchKey, media: { ...media, ...(requestedSeason ? { season: requestedSeason } : {}) }, status: 'selecting', message: requestedSeason ? `Loading season ${requestedSeason} episodes…` : 'Loading series episodes…', progress: 0, created: Date.now(), completed: 0, total: 0 };
  offlineSeriesJobs.set(job.id, job);
  job.completion = (async () => {
    try {
      throwIfDownloadCancelled(job);
      const items = [];
      const today = new Date().toISOString().slice(0, 10);
      const seasons = await catalogueSeasons(settings, media.id);
      for (const season of seasons.filter(item => requestedSeason === null || item.number === requestedSeason)) {
        throwIfDownloadCancelled(job);
        for (const episode of await catalogueEpisodes(settings, media.id, season.number)) if (!episode.airDate || episode.airDate <= today) items.push({ ...media, season: season.number, episode: episode.number, episodeTitle: episode.name, ...(episode.runtime ? { durationHint: episode.runtime * 60 } : {}) });
      }
      job.total = items.length;
      if (!items.length) throw new Error('No episodes were found for this series.');
      let failures = 0, lastFailure = '';
      for (const item of items) {
        throwIfDownloadCancelled(job);
        job.currentMedia = item;
        job.status = 'downloading'; job.message = `Downloading S${String(item.season).padStart(2, '0')}E${String(item.episode).padStart(2, '0')} · ${job.completed + 1}/${job.total}`;
        const child = await startOfflineMediaDownload(item, settings);
        job.currentJobId = child?.id || null;
        if (child) { await child.completion; throwIfDownloadCancelled(job); if (child.status === 'error') { failures++; lastFailure = `${item.episodeTitle || `Episode ${item.episode}`}: ${child.message}`; } }
        job.currentJobId = null;
        job.completed++; job.progress = Math.round(job.completed / job.total * 100);
      }
      job.currentMedia = null;
      job.status = failures ? 'error' : 'ready'; job.message = failures ? `${job.total - failures} episodes downloaded; ${failures} failed. ${lastFailure}` : `${job.total} episodes available offline.`;
    } catch (error) {
      if (isDownloadCancelled(job, error)) { job.status = 'cancelled'; job.message = 'Series download cancelled.'; }
      else { job.status = 'error'; job.message = error.message || 'Series download failed.'; }
    } finally {
      job.currentMedia = null; job.currentJobId = null;
      if (job.cancelled) offlineSeriesJobs.delete(job.id);
    }
    return job;
  })();
  return job;
}
async function finalizeExistingOfflineRecord(record, job, settings) {
  try {
    const source = record.sourcePath || record.path;
    setJob(job, 'optimizing', 'Preparing the downloaded copy for reliable offline playback…', 95);
    const optimized = await optimizeCachedVideo({ ...job, offlineDownload: true, release: record.release, directory: record.directory }, source, settings);
    const updated = { ...record, ...optimized, mode: 'cached', timelineValidated: true, decodeValidated: true };
    delete updated.sourcePath;
    delete updated.timelineRepairRequired;
    delete updated.repairVideoFrameRate;
    const records = await readOfflineRecords();
    records.set(record.key, updated);
    await writeOfflineRecords();
    Object.assign(job, { ...updated, status: 'ready', message: 'Downloaded copy is ready to play.', progress: 100 });
  } catch (error) {
    setJob(job, 'error', error.message || 'The downloaded copy could not be prepared for playback.', 0);
  }
}

function scheduleOfflineFinalization(record, media, settings) {
  if (offlineFinalizations.has(record.key)) return offlineFinalizations.get(record.key);
  const job = {
    id: randomUUID(), offlineKey: record.key, media: { ...media }, status: 'optimizing',
    message: 'Preparing a permanent browser-ready offline copy…', progress: 95,
    created: Date.now(), mode: 'cached-convert', sourcePath: record.sourcePath || record.path,
    strategy: record.strategy, release: record.release || '', backgroundConversion: true,
    untaggedAudioTrack: Number(settings.untaggedAudioTrack) || 2
  };
  job.completion = finalizeExistingOfflineRecord(record, job, settings).finally(() => {
    if (offlineFinalizations.get(record.key) === job) offlineFinalizations.delete(record.key);
  });
  offlineFinalizations.set(record.key, job);
  return job;
}

export function createOfflinePlaybackJob(local, media, settings = {}, startOfflineFinalization) {
  return {
    id: randomUUID(), offlineKey: local.key, media: { ...media }, status: 'ready',
    frameInterpolation: Boolean(settings.frameInterpolation), message: 'Playing downloaded copy.',
    progress: 100, created: Date.now(), mode: 'cached-convert',
    sourcePath: local.sourcePath || local.path, mime: 'video/mp4', strategy: local.strategy,
    release: local.release || '', untaggedAudioTrack: Number(settings.untaggedAudioTrack) || 2,
    startOfflineFinalization
  };
}

export function beginOfflineFinalization(job) {
  const start = job.startOfflineFinalization;
  delete job.startOfflineFinalization;
  start?.();
}

function publicJob(job) {
  const { torrentSource, torrentPreflightInfoHash, archiveResume, archiveSource, archiveSourcePromise, progressiveArchive, progressiveArchiveDisabled, file, path, sourcePath, directory, media, release, releaseKey, archives, manualRelease, requireEnglishTrack, diagnosticsEnabled, events, releaseSelection, completion, offlineDownload, offlineKey, prefetchedSegments, rejectedReleases, sourceRecovery, sourceRecoveryError, downloadReplacement, startOfflineFinalization, ...safe } = job;
  return {
    ...safe,
    ...(torrentSource ? { sourceKind: 'torrent' } : {}),
    mode: job.frameInterpolation && job.mode === 'cached' ? 'cached-convert' : job.mode,
    title: media.title,
    ...(release ? { quality: {
      ...(job.quality || releaseQuality({ title: release }, media)),
      videoHandling: job.videoHandling || job.quality?.videoHandling || (job.mode === 'cached' ? 'Playing prepared file · original conversion details unavailable' : describeVideoHandling(job.strategy, Boolean(job.frameInterpolation)))
    } } : {}),
    hlsUrl: job.status === 'ready' && (['direct', 'cached-convert'].includes(job.mode) || job.frameInterpolation && job.mode === 'cached') ? `/api/play/${job.id}/hls` : null,
    streamUrl: job.status === 'ready' ? `/api/play/${job.id}/stream` : null,
    ...(diagnosticsEnabled ? { diagnostics: {
      media: media.type === 'tv' ? `${media.title} S${String(media.season).padStart(2, '0')}E${String(media.episode).padStart(2, '0')}` : media.title,
      release: release || null, mode: job.mode || null, strategy: job.strategy || null,
      acceleration: job.videoAcceleration || null, created: job.created, events: events || [],
      releaseSelection: releaseSelection || null
    } } : {})
  };
}
export function parseByteRange(range, size) {
  if (!Number.isSafeInteger(size) || size <= 0) return null;
  if (!range) return { start: 0, end: size - 1, partial: false };
  const match = String(range).match(/^bytes=(\d*)-(\d*)$/);
  if (!match || (!match[1] && !match[2])) return null;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
    return { start: Math.max(0, size - suffix), end: size - 1, partial: true };
  }
  const start = Number(match[1]);
  const requestedEnd = match[2] ? Number(match[2]) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(requestedEnd) || start < 0 || start >= size || requestedEnd < start) return null;
  return { start, end: Math.min(requestedEnd, size - 1), partial: true };
}
export async function serveHlsAsset(req, res, session, asset) {
  let data;
  try { data = await session.read(asset); }
  catch (error) { if (error.code === 'ENOENT') return json(res, 404, { error: 'Segment not found.' }); throw error; }
  const playlist = asset === 'index.m3u8';
  if (playlist) data = Buffer.from(data.toString().replace('#EXTM3U', '#EXTM3U\n#EXT-X-START:TIME-OFFSET=0,PRECISE=YES'));
  const selected = parseByteRange(req.headers.range, data.length);
  if (!selected) { res.writeHead(416, { 'content-range': `bytes */${data.length}` }); return res.end(); }
  const { start, end, partial } = selected;
  res.writeHead(partial ? 206 : 200, { 'content-type': playlist ? 'application/vnd.apple.mpegurl' : 'video/mp4', 'content-length': end - start + 1, 'accept-ranges': 'bytes', 'cache-control': playlist ? 'no-store' : 'private, max-age=3600, immutable', ...(partial ? { 'content-range': `bytes ${start}-${end}/${data.length}` } : {}) });
  return res.end(req.method === 'HEAD' ? undefined : data.subarray(start, end + 1));
}
async function serveLocalVideo(req, res, job) {
  const info = await stat(job.path), selected = parseByteRange(req.headers.range, info.size);
  if (!selected) { res.writeHead(416, { 'content-range': `bytes */${info.size}`, 'accept-ranges': 'bytes' }); return res.end(); }
  const { start, end, partial } = selected;
  res.writeHead(partial ? 206 : 200, { 'content-type': job.mime, 'content-length': end - start + 1, 'accept-ranges': 'bytes', ...(partial ? { 'content-range': `bytes ${start}-${end}/${info.size}` } : {}) });
  if (req.method === 'HEAD') return res.end();
  return writeStreamToResponse(createReadStream(job.path, { start, end }), res);
}

export async function handleRequest(req, res) {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname === '/api/playback-diagnostics') {
      if (req.method === 'GET') return json(res, 200, { version: 1, reports: await bufferingReports.list() });
      if (req.method === 'POST') {
        let input;
        try { input = await readBufferingReport(req); }
        catch (error) { return json(res, 400, { error: error.message }); }
        const startup = input.incident.kind === 'startup';
        const job = playbackJobs.get(input.jobId);
        if (!startup && !job) return json(res, 404, { error: 'Playback job not found.' });
        if (!startup && !job.diagnosticsEnabled) return json(res, 409, { error: 'Playback diagnostics are disabled.' });
        // Use the server's current events and identity, never browser-supplied job metadata.
        const report = await bufferingReports.save({ ...input, job: job ? {
          id: job.id, media: job.media, release: job.release, mode: job.mode, strategy: job.strategy,
          status: job.status, message: job.message, created: job.created,
          acceleration: job.videoAcceleration, events: (job.events || []).slice(-40),
          releaseSelection: job.releaseSelection || null
        } : null });
        if (job) logPlaybackEvent(job, startup ? 'browser-startup' : 'browser-buffering', `Browser ${startup ? 'startup' : 'buffering'} report saved (${report.incident.outcome}).`, {
          incidentId: report.incident.id, durationMs: report.incident.durationMs,
          position: report.snapshot?.position, bufferedAhead: report.snapshot?.bufferedAhead,
          reportFile: 'data/playback-diagnostics.json'
        });
        return json(res, 201, { saved: true });
      }
    }
    if (req.method === 'GET' && url.pathname === '/api/settings') return json(res, 200, publicSettings(await readSettings()));
    if (req.method === 'PUT' && url.pathname === '/api/settings') {
      const current = await readSettings(), incoming = await body(req);
      const next = await settingsStore.update(incoming);
      nntpPool.clearIdle();
      if (playbackScope(current) !== playbackScope(next)) archiveResumePlans.clear();
      return json(res, 200, publicSettings(next));
    }
    if (req.method === 'DELETE' && url.pathname === '/api/settings') { archiveResumePlans.clear(); nntpPool.clearIdle(); await settingsStore.reset(); return json(res, 204, {}); }
    if (req.method === 'GET' && url.pathname === '/api/state') return json(res, 200, await mediaState.read());
    if (req.method === 'GET' && url.pathname === '/api/state/next-episodes') {
      const [state, settings] = await Promise.all([mediaState.read(), readSettings()]);
      const items = settings.tmdbToken ? await nextContinueWatchingEpisodes(state, {
        episodes: (id, season) => catalogueEpisodes(settings, id, season),
        seasons: id => catalogueSeasons(settings, id)
      }) : [];
      return json(res, 200, { items });
    }
    if (req.method === 'PUT' && url.pathname === '/api/state/library') { const input = await body(req); return json(res, 200, await mediaState.setLibrary(input.media, input.inLibrary)); }
    if (req.method === 'PUT' && url.pathname === '/api/state/media') { const input = await body(req); return json(res, 200, await mediaState.enrichMediaMany(input.media)); }
    if (req.method === 'PUT' && url.pathname === '/api/state/progress/bulk') {
      const input = await body(req), state = await mediaState.setProgressMany(input.media, input);
      if (shouldClearPlaybackWarmth(input)) {
        for (const media of input.media) clearWatchedPlaybackWarmth(media);
      }
      return json(res, 200, state);
    }
    if (req.method === 'PUT' && url.pathname === '/api/state/progress') {
      const input = await body(req), state = await mediaState.setProgress(input.media, input);
      if (shouldClearPlaybackWarmth(input)) clearWatchedPlaybackWarmth(input.media);
      return json(res, 200, state);
    }
    if (req.method === 'DELETE' && url.pathname === '/api/cache') {
      const media = await body(req);
      if (!media.title || !['movie', 'tv'].includes(media.type) || !Number.isInteger(Number(media.id))) return json(res, 400, { error: 'A valid movie or episode is required.' });
      if (media.type === 'tv' && (!Number.isInteger(Number(media.season)) || !Number.isInteger(Number(media.episode)))) return json(res, 400, { error: 'Select an individual episode first.' });
      return json(res, 200, { cleared: await clearPlaybackCacheForMedia(media) });
    }
    if (req.method === 'GET' && url.pathname === '/api/offline') {
      const records = await readOfflineRecords();
      return json(res, 200, { downloads: [...records.values()].map(publicOfflineRecord), jobs: [...offlineSeriesJobs.values()].filter(job => job.status !== 'ready').map(publicOfflineJob).concat([...offlineJobs.values()].filter(job => job.status !== 'ready').map(publicOfflineJob)) });
    }
    if (req.method === 'POST' && url.pathname === '/api/offline') {
      const media = await body(req);
      if (!media.title || !['movie', 'tv'].includes(media.type) || !Number.isInteger(Number(media.id))) return json(res, 400, { error: 'A valid movie or series is required.' });
      const settings = await readSettings();
      if (!settings.indexerUrl || !settings.indexerKey || !settings.usenetHost) return json(res, 400, { error: 'Complete the indexer and provider settings first.' });
      await mediaState.setLibrary(media, true);
      const wholeSeries = media.type === 'tv' && (!Number.isInteger(Number(media.season)) || !Number.isInteger(Number(media.episode)));
      const job = wholeSeries ? await startSeriesDownload(media, settings) : await startOfflineMediaDownload({ ...media, id: Number(media.id), season: media.season ? Number(media.season) : undefined, episode: media.episode ? Number(media.episode) : undefined }, settings);
      if (!job) return json(res, 200, { alreadyDownloaded: true });
      return json(res, 202, publicOfflineJob(job));
    }
    const offlineJobCancelMatch = url.pathname.match(/^\/api\/offline\/job\/([\w-]+)$/);
    if (req.method === 'DELETE' && offlineJobCancelMatch) {
      const id = offlineJobCancelMatch[1];
      const job = offlineSeriesJobs.get(id) || offlineJobs.get(id);
      if (!job) return json(res, 404, { error: 'Active download not found.' });
      if (!cancelDownloadJob(job)) return json(res, 409, { error: 'This download can no longer be cancelled.' });
      if (job.currentJobId) {
        const child = offlineJobs.get(job.currentJobId);
        if (child) cancelDownloadJob(child);
      }
      return json(res, 202, publicOfflineJob(job));
    }
    const offlineDeleteMatch = url.pathname.match(/^\/api\/offline\/(movie|tv)\/(\d+)$/);
    if (req.method === 'DELETE' && offlineDeleteMatch) {
      const records = await readOfflineRecords(), [type, id] = offlineDeleteMatch.slice(1); let removed = 0;
      for (const [key, record] of [...records]) if (record.media.type === type && Number(record.media.id) === Number(id)) { records.delete(key); removed++; if (record.directory) await rm(record.directory, { recursive: true, force: true }); }
      await writeOfflineRecords(); return json(res, 200, { removed });
    }
    const offlineItemDeleteMatch = url.pathname.match(/^\/api\/offline\/item\/(.+)$/);
    if (req.method === 'DELETE' && offlineItemDeleteMatch) {
      const records = await readOfflineRecords(), key = decodeURIComponent(offlineItemDeleteMatch[1]);
      const record = records.get(key);
      if (!record) return json(res, 404, { error: 'That offline download was not found.' });
      records.delete(key);
      if (record.directory) await rm(record.directory, { recursive: true, force: true });
      await writeOfflineRecords(); return json(res, 200, { removed: 1 });
    }
    const offlineStreamMatch = url.pathname.match(/^\/api\/offline\/(.+)\/stream$/);
    if (req.method === 'GET' && offlineStreamMatch) {
      const record = (await readOfflineRecords()).get(decodeURIComponent(offlineStreamMatch[1]));
      if (!record || record.status !== 'ready') return json(res, 404, { error: 'This title is not available offline.' });
      const local = await audioSafeOfflineRecord(record);
      const settings = await readSettings();
      if (local.mode === 'cached-convert' || settings.frameInterpolation) return await streamCachedConversion(req, res, local, settings);
      return await serveLocalVideo(req, res, local);
    }
    if (req.method === 'POST' && url.pathname === '/api/usenet/test') {
      const saved = await readSettings(), entered = await body(req);
      await testNntp(connectionTestSettings(saved, entered));
      return json(res, 200, { message: 'Provider credentials accepted.' });
    }
    if (req.method === 'GET' && url.pathname === '/api/catalog/search') { const query = url.searchParams.get('q')?.trim(), settings = await readSettings(); if (!query) return json(res, 400, { error: 'A search query is required.' }); if (!settings.tmdbToken) return json(res, 400, { error: 'Add a TMDB read access token in settings before searching.' }); return json(res, 200, { results: await catalogueSearch(settings, query) }); }
    if (req.method === 'GET' && url.pathname === '/api/catalog/discover') {
      const settings = await readSettings();
      if (!settings.tmdbToken) return json(res, 400, { error: 'Add a TMDB read access token in settings before browsing.' });
      const shelves = await catalogueDiscovery(settings);
      return json(res, 200, { shelves });
    }
    const discoveryMatch = url.pathname.match(/^\/api\/catalog\/discover\/([a-z0-9-]+)$/);
    if (req.method === 'GET' && discoveryMatch) {
      const settings = await readSettings();
      if (!settings.tmdbToken) return json(res, 400, { error: 'Add a TMDB read access token in settings before browsing.' });
      try {
        const shelf = await fetchDiscoveryShelfPage((path, params) => tmdbRequest(settings, path, params), discoveryMatch[1], url.searchParams.get('page') ?? 1);
        return json(res, 200, { shelf });
      } catch (error) { return json(res, error.status || 400, { error: error.message }); }
    }
    const titleDetailsMatch = url.pathname.match(/^\/api\/catalog\/(movies|shows)\/(\d+)\/details$/);
    if (req.method === 'GET' && titleDetailsMatch) { const settings = await readSettings(); return json(res, 200, { details: await catalogueTitleDetails(settings, titleDetailsMatch[1] === 'movies' ? 'movie' : 'tv', titleDetailsMatch[2]) }); }
    const movieRuntimeMatch = url.pathname.match(/^\/api\/catalog\/movies\/(\d+)\/runtime$/);
    if (req.method === 'GET' && movieRuntimeMatch) { const settings = await readSettings(); return json(res, 200, { duration: await catalogueMovieRuntime(settings, movieRuntimeMatch[1]) }); }
    const showMatch = url.pathname.match(/^\/api\/catalog\/shows\/(\d+)\/(seasons|episodes)$/);
    if (req.method === 'GET' && showMatch) {
      const settings = await readSettings();
      if (showMatch[2] === 'seasons') return json(res, 200, { seasons: await catalogueSeasons(settings, showMatch[1]) });
      const season = Number(url.searchParams.get('season')); if (!Number.isInteger(season) || season < 1) return json(res, 400, { error: 'A valid season is required.' });
      return json(res, 200, { episodes: await catalogueEpisodes(settings, showMatch[1], season) });
    }
    if (req.method === 'POST' && url.pathname === '/api/releases') {
      const media = await body(req);
      if (!media.title || !['movie', 'tv'].includes(media.type)) return json(res, 400, { error: 'A valid movie or show is required.' });
      if (media.type === 'tv' && (!Number.isInteger(media.season) || !Number.isInteger(media.episode))) return json(res, 400, { error: 'Select a season and episode first.' });
      const settings = await readSettings(); if (!settings.indexerUrl || !settings.indexerKey) return json(res, 400, { error: 'Complete the indexer settings first.' });
      const manualSearch = { ...settings, manualReleaseSelection: true };
      const releases = await findReleases(manualSearch, media, true, { allowUnverifiedAnimeAudio: true });
      const expires = Date.now() + 20 * 60 * 1000;
      const choices = releases.slice(0, 20).map(release => { const id = randomUUID(); manualReleases.set(id, { release, media, expires }); return { id, title: release.title, size: formatSize(release.size), quality: releaseQuality(release, media), category: release.category, published: release.published, readiness: releaseReadiness(release), audioStatus: englishAudioRelease(release) && /\b(?:eng|english|dual(?: audio)?)\b/i.test(release.title.replace(/[._-]+/g, ' ')) ? 'english' : 'unverified' }; });
      return json(res, 200, { releases: choices });
    }
    if (req.method === 'POST' && url.pathname === '/api/play') {
      const media = await body(req);
      if (media?.prepareAhead || (media != null && Object.hasOwn(media, 'backgroundFor'))) return json(res, 400, { error: 'Only autoplay can prepare an episode in the background.' });
      if (!media?.title || !['movie', 'tv'].includes(media.type)) return json(res, 400, { error: 'A valid movie or show is required.' });
      if (media.type === 'tv' && (!Number.isInteger(media.season) || media.season < 1 || !Number.isInteger(media.episode) || media.episode < 1)) return json(res, 400, { error: 'Select a season and episode first.' });
      const parent = typeof media.nextFor === 'string' ? playbackJobs.get(media.nextFor) : null;
      if (media.nextFor != null && (parent?.status !== 'ready' || parent.nextPreparation || parent.media.type !== 'tv'
          || media.type !== 'tv' || Number(media.id) !== Number(parent.media.id) || media.releaseId || Number(media.selectionStart)
          || !(media.season > parent.media.season || media.season === parent.media.season && media.episode > parent.media.episode))) {
        return json(res, 400, { error: 'Next-episode preparation requires a playing episode from the same show.' });
      }
      const warm = !parent && !media.releaseId && !Number(media.selectionStart) && typeof media.preparedJobId === 'string'
        ? playbackJobs.get(media.preparedJobId) : null;
      let playbackSettings;
      if (parent || warm?.nextPreparation) playbackSettings = await readSettings();
      if (warm?.nextPreparation && offlineMediaKey(warm.media) === offlineMediaKey(media)) {
        if (!playbackSettings.manualReleaseSelection && playbackSettings.autoPlayNextEpisode !== false
            && warm.nextPreparation.scope === playbackScope(playbackSettings) && !['error', 'cancelled', 'cancelling'].includes(warm.status)) {
          transfers.forget(takeNextPreparation(warm).parentId);
          return json(res, warm.status === 'ready' ? 200 : 202, publicJob(warm));
        }
        await discardNextEpisode(warm);
      }
      if (parent && (playbackSettings.manualReleaseSelection || playbackSettings.autoPlayNextEpisode === false)) return json(res, 200, {});
      const records = await readOfflineRecords();
      let offline = records.get(offlineMediaKey(media));
      if (parent && offline?.status === 'ready') return json(res, 200, {});
      if (offline?.status === 'ready') {
        playbackSettings ||= await readSettings();
        try {
          const validated = await validateOfflinePlaybackRecord(offline, playbackSettings);
          if (validated !== offline) { offline = validated; records.set(offline.key, offline); await writeOfflineRecords(); }
        } catch (error) {
          if (!['INVALID_MEDIA_TIMELINE', 'INVALID_MEDIA_DECODE'].includes(error.code)) throw error;
          records.set(offline.key, { ...offline, status: 'error', message: error.message });
          await writeOfflineRecords();
          if (offline.release) await releaseHealth.reject(playbackSettings, media, offline.release);
          offline = null;
        }
      }
      if (offline?.status === 'ready') {
        const local = await audioSafeOfflineRecord(offline);
        playbackSettings ||= await readSettings();
        if (local.timelineRepairRequired) {
          const existing = [...playbackJobs.values()].find(candidate => candidate.offlineKey === offline.key && !['ready', 'error'].includes(candidate.status));
          if (existing) return json(res, 202, publicJob(existing));
          const job = { id: randomUUID(), offlineKey: offline.key, media: { ...media }, status: 'optimizing', frameInterpolation: Boolean(playbackSettings.frameInterpolation), message: 'Repairing a video timeline gap against the audio clock…', progress: 95, created: Date.now(), mode: 'cached-convert', sourcePath: local.sourcePath || local.path, mime: 'video/mp4', strategy: 'transcode', release: local.release || '', untaggedAudioTrack: Number(playbackSettings.untaggedAudioTrack) || 2 };
          playbackJobs.set(job.id, job);
          void finalizeExistingOfflineRecord(offline, job, playbackSettings);
          return json(res, 202, publicJob(job));
        }
        if (local.mode === 'cached-convert') {
          const job = createOfflinePlaybackJob(local, media, playbackSettings,
            () => scheduleOfflineFinalization(offline, media, playbackSettings));
          playbackJobs.set(job.id, job);
          return json(res, 200, publicJob(job));
        }
        const job = { id: randomUUID(), media: { ...media }, status: 'ready', frameInterpolation: Boolean(playbackSettings.frameInterpolation), message: 'Playing downloaded copy.', progress: 100, created: Date.now(), mode: local.mode, path: local.path, sourcePath: local.sourcePath, mime: local.mime, strategy: local.strategy, release: local.release || '', untaggedAudioTrack: Number(playbackSettings.untaggedAudioTrack) || 2 };
        playbackJobs.set(job.id, job); return json(res, 200, publicJob(job));
      }
      const settings = playbackSettings || await readSettings(); if (!(settings.indexerUrl && settings.indexerKey && settings.usenetHost) && !settings.torrentIndexerUrl) return json(res, 400, { error: 'Configure a Usenet provider and indexer or a torrent indexer first.' });
      const choice = media.releaseId ? manualReleases.get(media.releaseId) : undefined;
      if (media.releaseId && (!choice || choice.expires < Date.now())) return json(res, 404, { error: 'That release selection expired. Search again.' });
      if (parent && nextEpisodeJobs.has(parent.id)) {
        const existing = nextEpisodeJobs.get(parent.id);
        return json(res, 202, offlineMediaKey(existing.media) === offlineMediaKey(media) ? publicJob(existing) : {});
      }
      const job = { id: randomUUID(), media: { id: Number(media.id), type: media.type, title: media.title, year: media.year || '', poster: media.poster || '', season: media.season, episode: media.episode, episodeTitle: media.episodeTitle || '', durationHint: media.durationHint || 0 }, selectionStart: Number.isFinite(Number(media.selectionStart)) ? Math.max(0, Number(media.selectionStart)) : 0, ...(choice ? { manualRelease: choice.release } : {}), status: 'selecting', message: 'Starting…', progress: 0, created: Date.now(), diagnosticsEnabled: Boolean(settings.playbackDiagnostics), untaggedAudioTrack: Number(settings.untaggedAudioTrack) || 2, events: [] };
      jobEvent(job, 'created', 'Playback job created.'); playbackJobs.set(job.id, job);
      const cleanup = setTimeout(() => { playbackJobs.delete(job.id); clearExpiredPlaybackCache().catch(() => {}); }, 6 * 60 * 60 * 1000); cleanup.unref();
      if (parent) {
        const controller = new AbortController();
        const timer = setTimeout(() => void discardNextEpisode(job).catch(() => {}), NEXT_PREPARATION_MS);
        timer.unref();
        Object.defineProperty(job, 'nextPreparation', { configurable: true, value: { parentId: parent.id, scope: playbackScope(settings), controller, timer } });
        nextEpisodeJobs.set(parent.id, job);
        onDownloadCancel(job, () => controller.abort());
        void prepareNextEpisode(job, { ...settings, signal: controller.signal, backgroundJob: job, nextEpisodeJob: true, foregroundNntp: nntpPool.client });
      } else void preparePlayback(job, settings);
      return json(res, 202, publicJob(job));
    }
    const backgroundMatch = url.pathname.match(/^\/api\/play\/([\w-]+)\/background$/);
    if (req.method === 'POST' && backgroundMatch) {
      const parent = playbackJobs.get(backgroundMatch[1]);
      if (!parent) return json(res, 404, { error: 'Playback session not found.' });
      const input = await body(req);
      if (input.released === true) transfers.forget(parent.id);
      else transfers.report(parent.id, input);
      return json(res, 200, {});
    }
    const cancelMatch = url.pathname.match(/^\/api\/play\/([\w-]+)\/cancel$/);
    if (req.method === 'POST' && cancelMatch) {
      const job = playbackJobs.get(cancelMatch[1]);
      if (!job || job.offlineDownload) return json(res, 404, { error: 'Playback preparation not found.' });
      if (job.nextPreparation) {
        await discardNextEpisode(job);
        return json(res, 200, { cancelled: true });
      }
      cancelDownloadJob(job);
      for (const entry of hlsSessions.values()) if (entry.jobId === job.id) await entry.session.close();
      return json(res, 200, { cancelled: Boolean(job.cancelled) });
    }
    const trackMatch = url.pathname.match(/^\/api\/play\/([\w-]+)\/tracks$/);
    if (req.method === 'GET' && trackMatch) {
      const job = playbackJobs.get(trackMatch[1]);
      if (!job || job.status !== 'ready') return json(res, 404, { error: 'Playback is unavailable.' });
      if (!job.playbackTracks && (job.sourcePath || job.path)) {
        const probe = JSON.parse(await runOutput('ffprobe', ['-v', 'error', '-show_entries', 'stream=index,codec_type,codec_name:stream_tags=language,title', '-of', 'json', job.sourcePath || job.path], undefined, AbortSignal.timeout(10000)));
        job.playbackTracks = playbackTracks(probe.streams); job.selectedAudioTrack = preferredAudioStream(probe.streams);
      }
      return json(res, 200, { tracks: job.playbackTracks || [], selectedAudioTrack: job.selectedAudioTrack, captionsAvailable: Boolean(job.sourcePath || job.path || job.archiveSource?.complete) });
    }
    const captionMatch = url.pathname.match(/^\/api\/play\/([\w-]+)\/captions\/(\d+)\.vtt$/);
    if (req.method === 'GET' && captionMatch) {
      const job = playbackJobs.get(captionMatch[1]), index = Number(captionMatch[2]);
      if (!job || !job.playbackTracks?.some(track => track.type === 'captions' && track.supported && track.index === index)) return json(res, 404, { error: 'Caption track unavailable.' });
      let source, retained;
      const controller = new AbortController();
      res.on('close', () => controller.abort());
      try {
        if (job.sourcePath || job.path) source = job.sourcePath || job.path;
        else if (job.archiveSource?.complete) { retained = job.archiveSource.retain(); source = retained.url; }
        else return json(res, 409, { error: 'Embedded captions are available once this video finishes downloading. You can open a local WebVTT file now.' });
        const start = Number(url.searchParams.get('start') || 0);
        if (!Number.isFinite(start) || start < 0) return json(res, 400, { error: 'Invalid caption position.' });
        const text = await extractCaptions(source, index, start, controller.signal);
        res.writeHead(200, { 'content-type': 'text/vtt; charset=utf-8', 'cache-control': 'private, max-age=3600' }); return res.end(text);
      } finally { retained?.close(); }
    }
    const hlsMatch = url.pathname.match(/^\/api\/play\/([\w-]+)\/hls(?:\/([\w-]+)\/(index\.m3u8|init\.mp4|segment-\d{6,}\.m4s|stop|heartbeat|status))?$/);
    if (hlsMatch) {
      const [, jobId, sessionId, asset] = hlsMatch;
      const job = playbackJobs.get(jobId);
      if (!job) return json(res, 404, { error: 'Playback session not found.' });
      if (req.method === 'POST' && !sessionId) {
        await recoverPlaybackSource(job, await readSettings());
        if (job.status !== 'ready' || !['direct', 'cached-convert', 'cached'].includes(job.mode)) return json(res, 409, { error: 'Conversion is not ready.' });
        const input = await body(req), start = Number(input.start || 0);
        if (!Number.isFinite(start) || start < 0) return json(res, 400, { error: 'Invalid playback position.' });
        const id = randomUUID(), settings = await readSettings();
        const requestedAt = Date.now();
        jobEvent(job, 'hls-request', 'Browser requested playback segments.', { sessionId: id, start, audioTrack: input.audioTrack });
        // A session may opt out without modifying the saved user preference.
        if (input.frameInterpolation === false) settings.frameInterpolation = false;
        const preparationController = new AbortController(); settings.signal = preparationController.signal;
        let session, cancelled = false, delivered = false, progressTimer, reportedCompleted = 0, lastProgress = '';
        const streaming = req.headers.accept?.includes('application/x-ndjson');
        const report = (completed, details = {}) => {
          reportedCompleted = Math.max(reportedCompleted, Number(completed) || 0);
          if (!streaming || cancelled) return;
          const archive = archivePlaybackSetupProgress(job, start, reportedCompleted) || {};
          const event = { type: 'progress', completed: reportedCompleted, ...archive, ...details };
          const serialized = JSON.stringify(event);
          if (serialized !== lastProgress) { lastProgress = serialized; res.write(serialized + '\n'); }
        };
        req.on('close', () => { if (!delivered) { cancelled = true; jobEvent(job, 'hls-cancelled', 'Browser cancelled segment preparation.', { sessionId: id, start, elapsedMs: Date.now() - requestedAt }); preparationController.abort(); void session?.close().catch(() => {}); } });
        if (streaming) {
          res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
          report(0);
          progressTimer = setInterval(() => report(reportedCompleted), 1000);
          progressTimer.unref();
        }
        try {
          const retained = await takeRetainedHlsSession(job, settings, start, { audioTrack: input.audioTrack, excludeSessionUrl: input.excludeSessionUrl, allowActive: true });
          if (retained) {
            delivered = true;
            if (streaming) return res.end(JSON.stringify({ type: 'ready', session: retained }) + '\n');
            return json(res, 200, retained);
          }
          await makeHlsRoom();
          const entry = hlsSessionEntry(id, job, settings, start, input.audioTrack ?? null);
          session = await createHlsSession({ root: PLAYBACK_CACHE_ROOT, produce: directory => startHlsConversion(job, settings, start, directory, report, undefined, undefined, { audioTrack: input.audioTrack }), onClose: () => {
            hlsSessions.delete(entry.id);
            if (entry.job.preparedSession?.sessionUrl === entry.result?.sessionUrl) delete entry.job.preparedSession;
          }, onMonitor: playbackOutputMonitor(job) });
          entry.session = session;
          hlsSessions.set(id, entry);
          if (cancelled) { await session.close(); return; }
          // Growing archives must read through the resume prefix. Keep useful
          // extraction alive, but bound both inactivity and total preparation.
          await session.ready(session.health().interpolated ? { maxWaitMs: 15000 } : job.progressiveArchive ? {
            progress: () => job.archiveSource?.available || 0, maxWaitMs: 300000
          } : undefined);
          jobEvent(job, 'segments-ready', 'First playback segment is ready.', { sessionId: id, start, elapsedMs: Date.now() - requestedAt });
          beginOfflineFinalization(job);
          if (cancelled) return;
          // Let the browser fetch its first local HLS assets before the
          // full-file archive check competes for provider connections.
          if (job.archiveSource?.verify) {
            const source = job.archiveSource;
            const timer = setTimeout(() => void source.verify(), 5000);
            timer.unref();
          }
          delivered = true;
          const result = { playlistUrl: `/api/play/${jobId}/hls/${id}/index.m3u8`, sessionUrl: `/api/play/${jobId}/hls/${id}`, duration: job.sourceDuration || 0, tracks: job.playbackTracks || [], selectedAudioTrack: job.selectedAudioTrack, captionsAvailable: Boolean(job.sourcePath || job.path || job.archiveSource?.complete), start, offset: start, position: 0 };
          Object.assign(entry, { validated: true, result });
          if (streaming) { report(2); return res.end(JSON.stringify({ type: 'ready', session: result }) + '\n'); }
          return json(res, 200, result);
        } catch (error) {
          const interpolated = session?.health().interpolated;
          await session?.close();
          if (interpolated && error.code === 'PLAYBACK_SEGMENT_TIMEOUT') {
            error.code = 'INTERPOLATION_TOO_SLOW';
            error.message = 'Frame interpolation could not prepare segments fast enough.';
          }
          if (!cancelled) jobEvent(job, 'hls-error', error.message || 'Segment preparation failed.', { sessionId: id, start, elapsedMs: Date.now() - requestedAt, code: error.code });
          if (streaming) { if (!cancelled) res.end(JSON.stringify({ type: 'error', error: error.message, code: error.code }) + '\n'); return; }
          throw error;
        } finally { clearInterval(progressTimer); }
      }
      const entry = hlsSessions.get(sessionId);
      if (!entry || entry.jobId !== jobId) return json(res, 404, { error: 'Playback segments have expired.' });
      if (req.method === 'POST' && asset === 'stop') {
        const discard = url.searchParams.get('discard') === '1';
        jobEvent(job, 'hls-stop', discard ? 'Browser discarded the playback session.' : 'Retaining stopped playback segments for resume.', { sessionId });
        if (discard || !entry.validated || job.cancelled || entry.session.health().failed) await entry.session.close();
        else entry.session.detach();
        return json(res, 200, { stopped: true });
      }
      if (req.method === 'POST' && asset === 'heartbeat') { entry.session.touch(); entry.session.playbackState(await body(req)); return json(res, 200, {}); }
      if (req.method === 'GET' && asset === 'status') { entry.session.touch(); return json(res, 200, { ...entry.session.health(), sourceRejected: Boolean(job.rejectedReleases?.has(job.releaseKey || job.release)) }); }
      if (['GET', 'HEAD'].includes(req.method) && /\.(m3u8|mp4|m4s)$/.test(asset)) {
        return await serveHlsAsset(req, res, entry.session, asset);
      }
      return json(res, 405, { error: 'Method not allowed.' });
    }
    const playMatch = url.pathname.match(/^\/api\/play\/([\w-]+)(?:\/(stream|fallback|retry|retry-source))?$/);
    if (playMatch) {
      const job = playbackJobs.get(playMatch[1]); if (!job) return json(res, 404, { error: 'Playback session not found.' });
      if (req.method === 'GET' && !playMatch[2]) {
        const started = job.diagnosticsEnabled && performance.now();
        if (url.searchParams.has('after')) {
          const controller = new AbortController();
          const cancel = () => controller.abort();
          req.on('close', cancel);
          await waitForPlayback(job, Number(url.searchParams.get('after')), { signal: controller.signal });
          if (controller.signal.aborted) return;
        }
        const response = publicJob(job);
        if (job.diagnosticsEnabled) response.statusTiming = { respondedAt: Date.now(), handlerMs: Math.round(performance.now() - started) };
        return json(res, 200, response);
      }
      if (req.method === 'POST' && playMatch[2] === 'retry-source') {
        const input = await body(req), start = Number(input.start || 0);
        if (!Number.isFinite(start) || start < 0) return json(res, 400, { error: 'Invalid playback position.' });
        const settings = await readSettings();
        if (!job.torrentSource || job.cancelled || !['ready', 'error'].includes(job.status)) return json(res, 409, { error: 'Another torrent source cannot be selected for this job right now.' });
        job.rejectedReleases ||= new Set();
        job.rejectedReleases.add(`torrent:${job.torrentSource.infoHash}`);
        job.selectionStart = start;
        delete job.preparedSession; delete job.torrentPreflightInfoHash;
        delete job.sourceRecoveryError;
        jobEvent(job, 'torrent-source-retry', 'Trying another torrent after playback stopped advancing.', { start, release: job.release });
        setJob(job, 'selecting', 'Trying another torrent release…', 45);
        void (async () => {
          await Promise.all([...hlsSessions.values()].filter(entry => entry.jobId === job.id).map(entry => entry.session.close()));
          if (!job.cancelled) await preparePlayback(job, settings, { torrentOnly: true });
        })().catch(error => { if (!job.cancelled) setJob(job, 'error', error.message || 'Torrent source replacement failed.', 0); });
        return json(res, 202, publicJob(job));
      }
      if (req.method === 'POST' && job.torrentSource && ['fallback', 'retry'].includes(playMatch[2])) {
        return json(res, 409, { error: 'Torrent playback is memory-only; a downloaded fallback is not supported. Try another release.' });
      }
      if (req.method === 'POST' && playMatch[2] === 'fallback') { if (job.mode !== 'direct' || ['selecting', 'downloading'].includes(job.status)) return json(res, 409, { error: 'Fallback download is not available while playback preparation is running.' }); jobEvent(job, 'download-fallback-request', 'Browser requested a downloaded playback copy.'); const settings = await readSettings(); if (job.rejectedReleases?.has(job.releaseKey || job.release)) { job.downloadReplacement = true; delete job.file; delete job.prefetchedSegments; delete job.manualRelease; delete job.sourceRecoveryError; void preparePlayback(job, settings); } else if (job.progressiveArchive) { job.progressiveArchiveDisabled = true; void prepareArchive(job, settings, job.archives).catch(error => setJob(job, 'error', error.message, 0)); } else cacheDirect(job, settings).catch(error => setJob(job, 'error', error.message, 0)); return json(res, 202, publicJob(job)); }
      if (req.method === 'POST' && playMatch[2] === 'retry') { if (job.status !== 'error') return json(res, 409, { error: 'This playback job cannot be retried yet.' }); const settings = await readSettings(); if (job.progressiveArchive) { job.progressiveArchiveDisabled = true; void prepareArchive(job, settings, job.archives).catch(error => setJob(job, 'error', error.message, 0)); } else if (job.file) cacheDirect(job, settings).catch(error => setJob(job, 'error', error.message, 0)); else if (job.archives) prepareArchive(job, settings, job.archives).catch(error => setJob(job, 'error', error.message, 0)); else return json(res, 409, { error: 'This release cannot be resumed.' }); return json(res, 202, publicJob(job)); }
      if (['GET', 'HEAD'].includes(req.method) && playMatch[2] === 'stream') {
        const start = Math.min(24 * 60 * 60, Math.max(0, Number(url.searchParams.get('start')) || 0));
        jobEvent(job, 'stream-request', start ? `Browser requested playback from ${Math.round(start)}s.` : 'Browser requested the video stream.');
        if (job.status !== 'ready') return json(res, 409, { error: 'Video is not ready yet.' });
        const settings = await readSettings();
        if (job.mode === 'cached' && !settings.frameInterpolation) return await serveLocalVideo(req, res, job);
        if (req.method === 'HEAD') {
          res.writeHead(200, { 'content-type': settings.frameInterpolation || job.mode === 'cached-convert' || job.strategy !== 'raw' || start ? 'video/mp4' : videoType(job.file.subject), 'cache-control': 'no-store' });
          return res.end();
        }
        if (['cached', 'cached-convert'].includes(job.mode)) return await streamCachedConversion(req, res, job, settings, start);
        if (job.torrentSource || settings.frameInterpolation || job.strategy !== 'raw' || start) return await streamConverted(req, res, job, settings, start, start && job.strategy === 'raw' ? 'remux' : '');
        let closed = false; req.on('close', () => { closed = true; });
        res.writeHead(200, { 'content-type': videoType(job.file.subject), 'content-disposition': `inline; filename="${filename(job.file.subject, 'video')}"`, 'cache-control': 'no-store' });
        try { await streamPostedFile(job.file, await readSettings(), async chunk => { if (closed) throw new Error('Playback connection closed.'); if (res.write(chunk) === false && res.waitForDrain) await res.waitForDrain(); }, connectNntp, job.prefetchedSegments); }
        catch (error) { if (!closed) throw error; }
        if (!closed) return res.end();
        return;
      }
    }
    const streamMatch = url.pathname.match(/^\/api\/stream\/([\w-]+)$/);
    if (req.method === 'GET' && streamMatch) {
      const download = downloads.get(streamMatch[1]);
      if (!download || download.expires < Date.now()) return json(res, 404, { error: 'This stream has expired. Search again.' });
      const nzbReply = await fetch(download.url, { signal: AbortSignal.timeout(20000) });
      if (!nzbReply.ok) return json(res, 502, { error: `Indexer returned HTTP ${nzbReply.status} while loading the NZB.` });
      const nzb = await nzbReply.text();
      if (!/<nzb[\s>]/i.test(nzb)) return json(res, 502, { error: `Indexer could not provide this NZB: ${indexerError(nzb)}` });
      const file = videoFile(nzb); const archives = archiveFiles(nzb);
      if (!file && !archives.length) return json(res, 422, { error: 'No video or RAR archive was found in this NZB.' });
      const client = await connectNntp(await readSettings());
      if (file) {
        res.writeHead(200, { 'content-type': videoType(file.subject), 'content-disposition': `inline; filename="${filename(file.subject, 'video')}"`, 'cache-control': 'no-store' });
        req.on('close', () => client.close()); for (const segment of file.segments) await client.body(segment.id, line => { if (!line.startsWith('=y')) res.write(decodeYenc(line)); }); client.close(); return res.end();
      }
      await mkdir(PLAYBACK_CACHE_ROOT, { recursive: true }); const directory = await mkdtemp(join(PLAYBACK_CACHE_ROOT, 'playback-'));
      try {
        for (const archive of archives) { const chunks = []; for (const segment of archive.segments) await client.body(segment.id, line => { if (!line.startsWith('=y')) chunks.push(decodeYenc(line)); }); await writeFile(join(directory, filename(archive.subject, `${chunks.length}.rar`)), Buffer.concat(chunks)); }
        client.close(); const first = archives.find(item => /\.part0*1\.rar/i.test(item.subject)) || archives.find(item => /\.rar/i.test(item.subject));
        await run('unrar', ['x', '-o+', '-idq', filename(first.subject, 'archive.rar')], directory);
        const extracted = await extractedVideo(directory); if (!extracted) throw new Error('Archive did not contain a supported video file.');
        res.writeHead(200, { 'content-type': videoType(extracted), 'cache-control': 'no-store' });
        const stream = createReadStream(join(directory, extracted)); req.on('close', () => stream.destroy());
        try { return await writeStreamToResponse(stream, res); }
        finally { await rm(directory, { recursive: true, force: true }); }
      } catch (error) { client.close(); await rm(directory, { recursive: true, force: true }); throw error; }
    }
    const inspectMatch = url.pathname.match(/^\/api\/inspect\/([\w-]+)$/);
    if (req.method === 'GET' && inspectMatch) {
      const download = downloads.get(inspectMatch[1]);
      if (!download || download.expires < Date.now()) return json(res, 404, { error: 'This result has expired. Search again.' });
      const reply = await fetch(download.url, { signal: AbortSignal.timeout(20000) });
      if (!reply.ok) return json(res, 502, { error: `Indexer returned HTTP ${reply.status} while loading the NZB.` });
      const nzb = await reply.text();
      if (!/<nzb[\s>]/i.test(nzb)) return json(res, 502, { error: indexerError(nzb), contentType: reply.headers.get('content-type') || 'unknown' });
      const direct = videoFile(nzb), archives = archiveFiles(nzb);
      const all = nzbFiles(nzb);
      return json(res, 200, { title: download.title, playable: Boolean(direct || archives.length), layout: direct ? 'direct-video' : archives.length ? 'rar-archive' : 'unsupported', fileCount: all.length, files: [...(direct ? [direct] : archives)].map(file => ({ subject: file.subject, segments: file.segments.length })), sample: all.slice(0, 3).map(file => file.subject) });
    }
    if (req.method === 'GET' && url.pathname === '/api/search') {
      const settings = await readSettings(), query = url.searchParams.get('q')?.trim();
      if (!query) return json(res, 400, { error: 'A search query is required.' });
      if (!settings.indexerUrl || !settings.indexerKey) return json(res, 400, { error: 'Save an NZB indexer URL and API key before searching.' });
      const indexer = indexerEndpoint(settings.indexerUrl);
      const kind = url.searchParams.get('kind');
      if (!['movie', 'tvsearch'].includes(kind)) return json(res, 400, { error: 'Choose Movies or Shows.' });
      indexer.searchParams.set('t', kind); indexer.searchParams.set('q', query); indexer.searchParams.set('apikey', settings.indexerKey); indexer.searchParams.set('limit', '24');
      const reply = await fetch(indexer, { signal: AbortSignal.timeout(12000) });
      if (!reply.ok) return json(res, 502, { error: `Indexer returned HTTP ${reply.status}.` });
      const results = searchResults(await reply.text()).slice(0, 24).map(({ nzbUrl, ...item }) => ({ ...item, size: formatSize(item.size), downloadId: nzbUrl ? addDownload(nzbUrl, item.title, settings.indexerKey) : null }));
      return json(res, 200, { results });
    }
    json(res, 404, { error: 'Not found.' });
  } catch (error) {
    const streamJobId = req.url?.match(/^\/api\/play\/([\w-]+)\/stream(?:\?|$)/)?.[1];
    const streamJob = streamJobId && playbackJobs.get(streamJobId);
    if (streamJob) jobEvent(streamJob, 'stream-error', error.message || 'Video streaming failed.', { code: error.code });
    if (res.headersSent) res.destroy(error);
    else json(res, error.status === 429 ? 429 : 500, { error: error.message || 'Unexpected server error.', ...(error.code ? { code: error.code } : {}) });
  }
}
