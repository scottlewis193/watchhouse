<script>
  import { onMount, tick, untrack } from 'svelte';
  import { createProgressWriter } from '$lib/progress-writer.js';
  import { frameTiming } from '$lib/frame-timing.js';
  import { playbackSource } from '$lib/hls-playback.js';
  import { playbackSetupProgress, readPlaybackSetup } from '$lib/playback-setup.js';
  import { playbackDownloadProgress, playbackPreparationProgress, playbackPreparationStage } from '$lib/playback-download.js';
  import { goto, replaceState } from '$app/navigation';
  import { page } from '$app/state';
  import { api } from '$lib/api';
  import { audioPlaybackHealth, bufferedPlaybackRanges, bufferedRecoveryTarget, canAttemptCreditFrameSample, canSavePlaybackProgress, canUseFallback, createPlaybackRequestGuard, creditDetectionStatus, episodePlaybackMedia, firstUnwatchedEpisode, hasGrowingStreamDuration, playbackPollDelay, playbackPresentation, playbackTimeline, progressDuration, resumePosition, resumeStreamUrl, shouldContinuePlayback, shouldMarkWatched, shouldShowUpNext, streamInterruptionAction, upNextCountdown, videoPlaybackStats } from '$lib/playback-controls.js';
  import { analyzeCreditFrame, updateCreditEvidence } from '$lib/credit-detection.js';
  import { resolvedMediaDuration } from '$lib/playback-controls.js';
  import BufferedSeekBar from '$lib/BufferedSeekBar.svelte';
  import PlaybackDiagnostics from '$lib/PlaybackDiagnostics.svelte';
  import { createPlaybackTrace, playbackTraceSample } from '$lib/playback-trace.js';
  import { createBufferingReporter, bufferingReportPayload } from '$lib/buffering-reports.js';
  import { createStartupReporter } from '$lib/startup-reports.js';
  import PlaybackPreparation from '$lib/PlaybackPreparation.svelte';
  import { offlineAvailability, offlineEpisodeState, offlineMediaKey, offlineSeriesCatalogue } from '$lib/offline.js';

  const media = { id: Number(page.params.id), type: page.params.type, title: page.url.searchParams.get('title') || '', year: page.url.searchParams.get('year') || '', poster: page.url.searchParams.get('poster') || '' };
  const requestedSeason = page.url.searchParams.get('season') || '', requestedEpisode = page.url.searchParams.get('episode') || '', shouldResume = page.url.searchParams.get('resume') === '1', shouldStartImmediately = page.url.searchParams.get('play') === '1' || shouldResume;
  let seasons = $state([]), episodes = $state([]), episodesBySeason = $state({}), selectedSeason = $state(''), selectedEpisode = $state('');
  let playback = $state(null), player = $state(), playerShell = $state(), manualReleaseSelection = $state(false), detailedPlaybackProgress = $state(false), playbackDiagnostics = $state(false), releaseChoices = $state([]), pendingMedia = $state(null), pendingResume = $state(false);
  let releasePicker = $state(), guideOpen = $state(false), diagnosticsOpen = $state(false);
  let heroLaunching = $state(false), playerRevealing = $state(false);
  let titleDetails = $state({ backdrop: page.url.searchParams.get('backdrop') || '', overview: '' });
  let currentMedia = $state(null), nextMedia = $state(), showUpNext = $state(false), autoPlayNextEpisode = $state(true), autoPlayNext = $state(true), smartAutoplay = $state(false), upNextSeconds = $state(30), upNextReason = $state('');
  let library = $state([]), progressEntries = $state([]);
  let offlineMode = $state(false), offlineDownloads = $state([]), offlineJobs = $state([]), downloadError = $state('');
  let cacheClearing = $state(false), cacheMessage = $state(''), cacheError = $state('');
  let resumeStreamOffset = $state(0), resumeStarting = $state(false), streamRestarting = $state(false), resumePlayback = $state(false), playbackSettled = $state(false), playbackNeedsAction = $state(false), playbackRecovery = $state(null), streamAttempt = $state(0), bulkUpdating = $state(false), bulkError = $state('');
  let preparedSession = $state(null);
  let autoplayMutedPlayer = $state.raw(null);
  let automaticPlaybackAttempt;
  // Requested absolute start stays stable when a retained playlist reports its origin.
  let streamStart = $state(0);
  let playbackSessionUrl = null;
  let excludeSessionUrl = $state();
  let pendingBufferedRecovery = null;
  let fallbackPending = false;
  let seekPaused = false, seekTimer, statusFailures = 0, lastAdvancedPosition = 0, lastDiagnosticAt = 0, firstAdvancedSource = '';
  let audioTracks = $state([]), captionTracks = $state([]), selectedAudioTrack = $state(null), selectedCaptionTrack = $state('off'), captionsAvailable = $state(false);
  let interpolationDisabled = $state(false);
  let buffering = $state(false), connectionLost = $state(false), pictureInPictureAvailable = $state(false), playerControlError = $state('');
  let interruptedWhileOffline = false;
  let playing = $state(false), playerPosition = $state(0), playerDuration = $state(0), seekPreview = $state(null), playerVolume = $state(1), playerMuted = $state(false), fullscreen = $state(false), controlsVisible = $state(true);
  let bufferedRanges = $state([]);
  let frameTimingStats = $state(null);
  let videoDiagnostics = $state(null), creditDiagnostics = $state(null);
  let interruptionHistory = $state([]);
  let setupProgress = $state(null);
  let sourceDuration = $state(0);
  const playbackTrace = createPlaybackTrace();
  const startupReports = createStartupReporter({
    capture: () => playback?.id ? bufferingReportPayload({ ...diagnosticReport(), snapshot: traceSample(), browser: navigator.userAgent }, playback.id) : null,
    send: report => fetch('/api/playback-diagnostics', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(report), keepalive: true, signal: AbortSignal.timeout(10000)
    })
  });
  $effect(() => {
    const job = playback && { id: playback.id, status: playback.status, message: playback.message };
    if (job?.id) untrack(() => startupReports.job(job));
  });
  onMount(() => {
    const leaving = () => startupReports.finish('cancelled', { reason: 'navigation' });
    window.addEventListener('pagehide', leaving);
    return () => window.removeEventListener('pagehide', leaving);
  });
  const bufferingReports = createBufferingReporter({
    capture: () => playbackDiagnostics && playback?.id ? bufferingReportPayload({ ...diagnosticReport(), snapshot: traceSample(), browser: navigator.userAgent }, playback.id) : null,
    send: report => fetch('/api/playback-diagnostics', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(report), keepalive: true, signal: AbortSignal.timeout(10000)
    })
  });
  const progressWriter = createProgressWriter(snapshot => api.put('/api/state/progress', snapshot, { keepalive: true, signal: AbortSignal.timeout(10000) }), {
    onSaved: (state, key) => {
      const entry = state.progress.find(item => itemKey(item.media) === key);
      if (entry) progressEntries = [...progressEntries.filter(item => itemKey(item.media) !== key), entry];
    },
    onError: () => { playerControlError = 'Could not save your position. Playback can continue.'; }
  });
  let backgroundTimer, backgroundReporting = false;
  let readinessController;
  let pollTimer, diagnosticPollTimer, downloadPollTimer, startupStableTimer, startupFallbackTimer, interruptionTimer, controlHideTimer, upNextTimer, playerRevealTimer, lastProgressSave = 0, progressWritePending = false, restoredMediaKey = '', autoMarkedMediaKey = '', recoveryPosition = 0, currentPlaybackRequestToken = 0, continuePlaybackOnReady = false, videoFrameSample = null, audioFrameSample = null, automaticStreamRetries = 0, measuredFrameStats = null, upNextStartedAt = 0, lastCreditSampleAt = 0, likelyCreditFrames = 0, creditSampleCount = 0, creditEvidence = [], lastCreditSample = null, creditSamplingError = '', creditCanvas = null;
  let playbackUi = $derived(playbackPresentation({ ready: playback?.status === 'ready', warming: resumeStarting, restarting: streamRestarting, revealing: playerRevealing }));
  const playbackRequests = createPlaybackRequestGuard();
  const episodeRequests = new Map();
  let initialPreparation;
  let nextPreparation = null;
  onMount(() => cancelNextPreparation);

  onMount(() => {
    offlineMode = !navigator.onLine;
    connectionLost = !navigator.onLine;
    const onOffline = () => { connectionLost = true; clearTimeout(interruptionTimer); interruptionTimer = null; };
    const onOnline = () => {
      connectionLost = false;
      if (interruptedWhileOffline && playback?.status === 'ready') {
        interruptedWhileOffline = false;
        restartStream(currentPlaybackPosition());
      } else if (buffering) handleStartupBuffering({ type: 'online' });
    };
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);
    pictureInPictureAvailable = Boolean(document.pictureInPictureEnabled);
    if (!media.title || !['movie', 'tv'].includes(media.type) || !Number.isInteger(media.id)) {
      playback = { status: 'error', message: 'This title link is invalid.', progress: 0 };
      return;
    }
    backgroundTimer = setInterval(() => void reportBackgroundPlayback(), 3000);
    void initialise();
    return () => { startupReports.finish('cancelled', { reason: 'navigation' }); bufferingReports.finish('source-changed'); window.removeEventListener('offline', onOffline); window.removeEventListener('online', onOnline); clearBufferedSourceRecovery(); clearInterval(backgroundTimer); stopBackgroundPlayback(true); playbackRequests.cancel(); readinessController?.abort(); void savePlaybackProgress(true); clearTimeout(pollTimer); clearTimeout(diagnosticPollTimer); clearTimeout(downloadPollTimer); clearTimeout(startupStableTimer); clearTimeout(startupFallbackTimer); clearTimeout(interruptionTimer); clearTimeout(controlHideTimer); clearTimeout(upNextTimer); clearTimeout(playerRevealTimer); player?.pause(); };
  });

  async function initialise() {
    if (!offlineMode) void loadTitleDetails();
    // Start independent catalogue work while settings and resume history load.
    const catalogue = offlineMode ? null : api.get(media.type === 'movie'
      ? `/api/catalog/movies/${media.id}/runtime`
      : `/api/catalog/shows/${media.id}/seasons`).then(value => ({ value }), error => ({ error }));
    if (!offlineMode && media.type === 'tv' && /^[1-9]\d*$/.test(requestedSeason)) {
      void episodesForSeason(requestedSeason).catch(() => {});
    }
    const [settingsResult, stateResult, offlineResult] = await Promise.allSettled([api.get('/api/settings'), api.get('/api/state'), api.get('/api/offline')]);
    try { if (settingsResult.status === 'rejected') throw settingsResult.reason; const settings = settingsResult.value; manualReleaseSelection = Boolean(settings.manualReleaseSelection); autoPlayNextEpisode = settings.autoPlayNextEpisode !== false; autoPlayNext = autoPlayNextEpisode; smartAutoplay = Boolean(settings.smartAutoplay); detailedPlaybackProgress = Boolean(settings.detailedPlaybackProgress); playbackDiagnostics = Boolean(settings.playbackDiagnostics); } catch { manualReleaseSelection = false; autoPlayNextEpisode = true; autoPlayNext = true; smartAutoplay = false; detailedPlaybackProgress = false; playbackDiagnostics = false; }
    if (stateResult.status === 'fulfilled') { library = stateResult.value.library; progressEntries = stateResult.value.progress; }
    if (offlineResult.status === 'fulfilled') { offlineDownloads = offlineResult.value.downloads; offlineJobs = offlineResult.value.jobs; scheduleDownloadPoll(); }
    // An explicitly requested play can begin source selection while the catalogue
    // loads, including first plays. Catalogue validation still gates the player.
    if (!offlineMode && shouldStartImmediately && !manualReleaseSelection && settingsResult.status === 'fulfilled') {
      const requested = media.type === 'tv' ? { ...media, season: Number(requestedSeason), episode: Number(requestedEpisode) } : media;
      const saved = progressFor(requested);
      if (media.type === 'movie' || (/^[1-9]\d*$/.test(requestedSeason) && /^[1-9]\d*$/.test(requestedEpisode))) {
        const selected = { ...saved?.media, ...requested, durationHint: saved?.duration || saved?.media.durationHint || 0 };
        const selectionStart = shouldResume ? resumePosition(saved, resolvedMediaDuration(0, selected.durationHint, saved?.duration)) : 0;
        initialPreparation = { key: itemKey(selected), result: api.post('/api/play', { ...selected, selectionStart }).then(job => ({ job }), error => ({ error })) };
      }
    }
    if (media.type === 'movie') {
      if (offlineMode && !offlineAvailability(media, offlineDownloads).available) { playback = { status: 'error', message: 'This movie has not been downloaded for offline viewing.', progress: 0 }; return; }
      const savedDuration = progressFor(media)?.duration;
      if (savedDuration) media.durationHint = savedDuration;
      else if (catalogue) { const result = await catalogue; if (result.value) media.durationHint = result.value.duration; }
      currentMedia = media;
      if (!shouldStartImmediately) { playback = null; return; }
      return startPlayback(media, shouldResume && Boolean(progressFor(media)?.position), true);
    }
    playback = { status: 'selecting', message: 'Loading seasons…', progress: 3 };
    try {
      if (offlineMode) return await initialiseOfflineSeries();
      const result = await catalogue;
      if (result.error) throw result.error;
      seasons = result.value.seasons;
      if (!seasons.length) throw new Error('No selectable seasons were found for this show.');
      if (!requestedSeason && !requestedEpisode) return await playNextUnwatchedEpisode(shouldStartImmediately);
      selectedSeason = seasons.some(season => String(season.number) === requestedSeason) ? requestedSeason : String(seasons[0].number);
      await loadEpisodes(requestedEpisode);
      currentMedia = selectedMediaItem();
      if (!shouldStartImmediately) { playback = null; return; }
      if (requestedEpisode) playEpisode(shouldResume, true);
      else await playNextUnwatchedEpisode();
    } catch (e) {
      if (!offlineMode && offlineAvailability(media, offlineDownloads).available) {
        try { await initialiseOfflineSeries(); return; } catch {}
      }
      playback = { status: 'error', message: e.message, progress: 0 };
    }
  }

  async function loadTitleDetails() {
    try {
      const kind = media.type === 'movie' ? 'movies' : 'shows';
      const details = (await api.get(`/api/catalog/${kind}/${media.id}/details`)).details;
      if (!details) return;
      titleDetails = details;
      const metadata = { year: media.year || details.year || '', poster: media.poster || details.poster || '' };
      Object.assign(media, metadata);
      if (currentMedia?.id === media.id && currentMedia.type === media.type) currentMedia = { ...currentMedia, ...metadata };
      if (!page.url.searchParams.get('poster') && details.poster) {
        const state = await api.put('/api/state/media', { media: [details] });
        library = state.library; progressEntries = state.progress;
      }
    } catch {}
  }

  async function initialiseOfflineSeries() {
    const local = offlineSeriesCatalogue(offlineDownloads, media.id);
    if (!local.seasons.length) throw new Error('This series has no downloaded episodes.');
    seasons = local.seasons;
    episodesBySeason = local.episodesBySeason;
    if (!requestedSeason && !requestedEpisode) return await playNextUnwatchedEpisode(shouldStartImmediately);
    selectedSeason = seasons.some(season => String(season.number) === requestedSeason) ? requestedSeason : String(seasons[0].number);
    await loadEpisodes(requestedEpisode);
    currentMedia = selectedMediaItem();
    if (!shouldStartImmediately) { playback = null; return; }
    if (requestedEpisode) playEpisode(shouldResume, true); else await playNextUnwatchedEpisode();
  }

  function scheduleDownloadPoll() { clearTimeout(downloadPollTimer); if (offlineJobs.some(job => !['ready', 'error'].includes(job.status))) downloadPollTimer = setTimeout(() => void refreshOfflineDownloads(), 1000); }
  async function refreshOfflineDownloads() { try { const state = await api.get('/api/offline'); offlineDownloads = state.downloads; offlineJobs = state.jobs; } catch {} scheduleDownloadPoll(); }
  function activeDownload(item = media) { const key = offlineMediaKey(item); return offlineJobs.find(job => job.key === key && !['ready', 'error'].includes(job.status)); }
  function downloaded(item = media) { return offlineAvailability(item, offlineDownloads); }
  function episodeDownloadState(item) { return offlineEpisodeState(item, offlineDownloads, offlineJobs); }
  async function downloadForOffline(item) {
    downloadError = '';
    try { const job = await api.post('/api/offline', item); if (job?.id) offlineJobs = [...offlineJobs.filter(existing => existing.id !== job.id), job]; scheduleDownloadPoll(); }
    catch (error) { downloadError = error.message; }
  }

  async function clearPlaybackCache(inPlayer = false) {
    const item = inPlayer ? currentMedia : selectedMediaItem();
    if (!item || item.type === 'tv' && (!item.season || !item.episode)) return;
    const name = item.type === 'tv' ? `S${String(item.season).padStart(2, '0')}E${String(item.episode).padStart(2, '0')} ${item.episodeTitle || ''}`.trim() : item.title;
    if (!confirm(`Clear cached playback data for ${name}?\n\nYour watch progress and offline downloads will be kept.`)) return;
    cacheClearing = true; cacheMessage = ''; cacheError = '';
    try {
      if (inPlayer) await returnToHero();
      await api.delete('/api/cache', item);
      cacheMessage = `Cleared cached playback data for ${name}.`;
    } catch (error) { cacheError = error.message; }
    finally { cacheClearing = false; }
  }

  async function episodesForSeason(season) {
    const key = String(season);
    if (episodesBySeason[key]) return episodesBySeason[key];
    if (!episodeRequests.has(key)) {
      episodeRequests.set(key, api.get(`/api/catalog/shows/${media.id}/episodes?season=${key}`).then(result => {
        episodesBySeason = { ...episodesBySeason, [key]: result.episodes };
        return result.episodes;
      }).finally(() => episodeRequests.delete(key)));
    }
    return episodeRequests.get(key);
  }

  async function loadEpisodes(preferredEpisode = '') {
    if (!selectedSeason) return;
    episodes = []; selectedEpisode = '';
    playback = { status: 'selecting', message: `Loading season ${selectedSeason} episodes…`, progress: 5 };
    try {
      episodes = await episodesForSeason(selectedSeason);
      if (!episodes.length) throw new Error('No episodes were found for this season.');
      selectedEpisode = episodes.some(episode => String(episode.number) === String(preferredEpisode)) ? String(preferredEpisode) : String(episodes[0].number); playback = null;
    } catch (e) { playback = { status: 'error', message: e.message, progress: 0 }; }
  }

  function chooseSeasonFromSelect(event) {
    const season = seasons.find(item => String(item.number) === event.currentTarget.value);
    if (!season || String(season.number) === selectedSeason) return;
    selectedSeason = String(season.number);
    void loadEpisodes();
  }

  async function startPlayback(selectedMedia, resume = false, autoAdvance = false) {
    if (manualReleaseSelection && !offlineMode && !selectedMedia.releaseId) return chooseRelease(selectedMedia, resume);
    const warm = !selectedMedia.releaseId && nextPreparation?.key === itemKey(selectedMedia) ? nextPreparation : null;
    if (warm) nextPreparation = null;
    else cancelNextPreparation();
    guideOpen = false;
    stopBackgroundPlayback(true);
    readinessController?.abort();
    const requestToken = playbackRequests.begin();
    playbackTrace.event('play-request', { media: selectedMedia.title, resume });
    currentPlaybackRequestToken = requestToken;
    if (!offlineMode) startupReports.start(selectedMedia);
    try {
      void savePlaybackProgress(true);
      playback = { status: 'selecting', message: 'Finding the best available release…', progress: 3 };
      clearTimeout(pollTimer); clearTimeout(diagnosticPollTimer); clearTimeout(upNextTimer); nextMedia = undefined; continuePlaybackOnReady = autoAdvance; showUpNext = false; autoPlayNext = autoPlayNextEpisode; upNextStartedAt = 0; upNextSeconds = 30; upNextReason = ''; likelyCreditFrames = 0; creditSampleCount = 0; creditEvidence = []; lastCreditSampleAt = 0; lastCreditSample = null; creditSamplingError = ''; creditDiagnostics = null; videoDiagnostics = null; videoFrameSample = null; measuredFrameStats = null;
      if (selectedMedia.type === 'tv') {
        selectedSeason = String(selectedMedia.season);
        selectedEpisode = String(selectedMedia.episode);
        episodes = await episodesForSeason(selectedMedia.season);
        if (!playbackRequests.isCurrent(requestToken)) return;
      }
      currentMedia = selectedMedia;
      audioTracks = []; captionTracks = []; selectedAudioTrack = null; selectedCaptionTrack = 'off'; captionsAvailable = false;
      sourceDuration = 0;
      clearTimeout(startupStableTimer); clearTimeout(startupFallbackTimer);
      clearBufferedSourceRecovery(); preparedSession = null;
      restoredMediaKey = ''; autoMarkedMediaKey = ''; recoveryPosition = 0; streamStart = 0; resumeStreamOffset = 0; resumeStarting = false; streamRestarting = false; resumePlayback = resume; playbackSettled = false; playbackNeedsAction = false; playbackRecovery = null; streamAttempt = 0; seekPaused = false; interpolationDisabled = false; buffering = false; statusFailures = 0; lastAdvancedPosition = 0; clearTimeout(seekTimer); seekTimer = null; playerPosition = 0; bufferedRanges = []; playerDuration = 0; seekPreview = null; audioFrameSample = null; automaticStreamRetries = 0;
      clearTimeout(interruptionTimer); showPlayerControls();
      let early;
      if (!selectedMedia.releaseId && initialPreparation?.key === itemKey(selectedMedia)) {
        const pending = initialPreparation.result;
        initialPreparation = null;
        early = await pending;
        if (early.error) throw early.error;
      }
      const saved = progressFor(selectedMedia);
      const selectionStart = resume ? resumePosition(saved, resolvedMediaDuration(0, selectedMedia.durationHint, saved?.duration)) : 0;
      const preparedJobId = !selectionStart ? (await warm?.job)?.id : undefined;
      if (warm && selectionStart) discardNextPreparation(warm);
      if (!playbackRequests.isCurrent(requestToken)) {
        if (preparedJobId) discardNextPreparation(warm);
        return;
      }
      const job = early?.job || await api.post('/api/play', { ...selectedMedia, selectionStart, preparedJobId });
      if (!playbackRequests.isCurrent(requestToken)) { if (job.id && job.status !== 'ready') void api.post(`/api/play/${job.id}/cancel`).catch(() => {}); return; }
      if (job.status === 'ready') return await showReadyPlayback(job, requestToken);
      playback = job;
      void poll(job.id, requestToken, 0);
    } catch (e) { if (playbackRequests.isCurrent(requestToken)) { startupReports.finish('failed', { message: e.message }); playback = { status: 'error', message: e.message, progress: 0 }; } }
  }

  async function chooseRelease(selectedMedia, resume = false) {
    pendingMedia = selectedMedia; pendingResume = resume; releaseChoices = [];
    try {
      playback = { status: 'selecting', message: 'Finding available releases…', progress: 15 };
      releaseChoices = (await api.post('/api/releases', selectedMedia)).releases;
      if (!releaseChoices.length) throw new Error('No compatible releases were found for this title.');
      playback = null;
      guideOpen = true;
      await tick();
      releasePicker?.focus({ preventScroll: true });
      releasePicker?.scrollIntoView({ block: 'center' });
    } catch (e) { playback = { status: 'error', message: e.message, progress: 0 }; }
  }

  async function showReadyPlayback(job, requestToken) {
    startupReports.stage('applying-ready-source');
    const entry = progressFor(currentMedia);
    const duration = progressDuration(job.mode, player?.duration) || resolvedMediaDuration(sourceDuration, currentMedia?.durationHint, entry?.duration);
    streamStart = hasGrowingStreamDuration(job.mode) ? recoveryPosition || (resumePlayback ? resumePosition(entry, duration) : 0) : 0;
    resumeStreamOffset = streamStart;
    preparedSession = null;
    playbackSessionUrl = null; excludeSessionUrl = undefined;
    if (job.preparedSession?.start === streamStart) preparedSession = job.preparedSession;
    else if (job.preparedSession?.sessionUrl) void fetch(`${job.preparedSession.sessionUrl}/stop`, { method: 'POST', keepalive: true }).catch(() => {});
    if (hasGrowingStreamDuration(job.mode)) recoveryPosition = 0;
    beginPlaybackWarmup();
    playback = job;
    if (preparedSession) updatePlaybackSession(preparedSession);
    if (shouldContinuePlayback(continuePlaybackOnReady, job)) {
      await tick();
      if (playbackRequests.isCurrent(requestToken) && playback?.id === job.id) void attemptAutomaticPlayback();
    }
    if (playbackRequests.isCurrent(requestToken)) diagnosticPollTimer = setTimeout(() => void refreshDiagnostics(job.id, requestToken), 1000);
  }

  async function requestPlaybackStatus(id, requestToken, signal, after) {
    const sentAt = Date.now(), started = performance.now();
    let job;
    try {
      job = await api.get(`/api/play/${id}${after === undefined ? '' : `?after=${after}`}`, { signal });
      return job;
    } finally {
      if (playbackRequests.isCurrent(requestToken)) startupReports.statusRequest(id, {
        sentAt, completedAt: Date.now(), elapsedMs: Math.round(performance.now() - started),
        mode: after === undefined ? 'fallback' : 'long-poll', after,
        status: job?.status ?? (signal.aborted ? 'aborted' : 'failed'), revision: job?.revision, ...job?.statusTiming
      });
    }
  }

  async function poll(id, requestToken, attempt = 0) {
    try {
      const controller = new AbortController();
      readinessController = controller;
      const readinessTimeout = setTimeout(() => controller.abort(), 20000);
      let job, pushed = true;
      try {
        job = await requestPlaybackStatus(id, requestToken, controller.signal, playback?.revision || 0);
      } catch (error) {
        if (!playbackRequests.isCurrent(requestToken)) return;
        pushed = false;
        job = await requestPlaybackStatus(id, requestToken, AbortSignal.timeout(10000));
      } finally { clearTimeout(readinessTimeout); }
      if (!playbackRequests.isCurrent(requestToken)) return;
      if (job.status === 'ready') return await showReadyPlayback(job, requestToken);
      playback = job;
      if (!['error', 'cancelled'].includes(job.status)) pollTimer = setTimeout(() => void poll(id, requestToken, attempt + 1), pushed && Number.isInteger(job.revision) ? 0 : playbackPollDelay(attempt));
    } catch (e) {
      if (!playbackRequests.isCurrent(requestToken)) return;
      if (e.status && e.status < 500 && ![408, 429].includes(e.status) || attempt >= 8) { playback = { ...playback, id, status: 'error', message: e.message }; return; }
      pollTimer = setTimeout(() => void poll(id, requestToken, attempt + 1), Math.min(10000, 500 * 2 ** Math.min(attempt, 5)));
    }
  }

  async function refreshDiagnostics(id, requestToken) {
    try {
      const job = await api.get(`/api/play/${id}`, { signal: AbortSignal.timeout(10000) });
      statusFailures = 0;
      if (!playbackRequests.isCurrent(requestToken) || playback?.id !== id) return;
      if (pendingBufferedRecovery && job.status !== 'ready') {
        diagnosticPollTimer = setTimeout(() => void refreshDiagnostics(id, requestToken), 1500);
        return;
      }
      if (job.status !== 'ready') {
        if (job.status === 'error' && canUseFallback(playback)) { void fallback(); return; }
        // Server-side archive fallback changes the job while the old player
        // still exists. Follow preparation instead of displaying a stale seek.
        seekPaused = Boolean(playbackSettled && player?.paused);
        recoveryPosition = currentPlaybackPosition();
        resumePlayback = recoveryPosition >= 5;
        continuePlaybackOnReady = continuePlaybackOnReady || playing || resumeStarting || streamRestarting;
        await savePlaybackProgress(true);
        if (!playbackRequests.isCurrent(requestToken) || playback?.id !== id) return;
        clearTimeout(interruptionTimer); clearTimeout(startupStableTimer);
        stopBackgroundPlayback();
        playback = job;
        if (!['error', 'cancelled'].includes(job.status)) void poll(id, requestToken, 0);
        return;
      }
      playback = { ...playback, diagnostics: job.diagnostics, quality: job.quality };
      diagnosticPollTimer = setTimeout(() => void refreshDiagnostics(id, requestToken), 1500);
    } catch {
      if (playbackRequests.isCurrent(requestToken) && playback?.id === id && playback.status === 'ready') {
        diagnosticPollTimer = setTimeout(() => void refreshDiagnostics(id, requestToken), Math.min(10000, 1500 * 2 ** Math.min(3, statusFailures++)));
      }
    }
  }

  function stopBackgroundPlayback(released = false) {
    if (!offlineMode && playback?.id) void fetch(`/api/play/${playback.id}/background`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ playing: false, released }), keepalive: true }).catch(() => {});
  }
  async function reportBackgroundPlayback() {
    if (playback?.status !== 'ready' || !playback.id || player?.ended || offlineMode || backgroundReporting) return;
    const id = playback.id;
    backgroundReporting = true;
    try {
      const time = player?.currentTime || 0;
      const range = bufferedRanges.find(range => range.start <= time && range.end > time);
      const sample = { playing: playing && !player?.paused, seeking: Boolean(player?.seeking || streamRestarting || resumeStarting), readyState: player?.readyState || 0, bufferedAhead: range ? range.end - time : 0 };
      // Explicit offline downloads yield when the player needs bandwidth.
      await api.post(`/api/play/${id}/background`, sample);
    } catch {} finally { backgroundReporting = false; }
  }

  async function loadNextEpisode(item, requestToken) {
    if (!autoPlayNext || item?.type !== 'tv' || nextMedia !== undefined) return;
    try {
      const candidate = await adjacentEpisodeMedia(item, 1);
      if (playbackRequests.isCurrent(requestToken)) nextMedia = candidate;
    } catch {
      // Catalogue lookup can be retried when playback actually advances.
    }
  }

  function warmNextEpisode(timeline) {
    if (nextPreparation || !autoPlayNext || !playing || offlineMode || connectionLost || manualReleaseSelection
        || playback?.status !== 'ready' || !playback.id || downloaded(nextMedia).available || timeline.duration <= 0
        || timeline.duration - timeline.position > 5 * 60) return;
    nextPreparation = {
      key: itemKey(nextMedia),
      job: api.post('/api/play', { ...nextMedia, nextFor: playback.id }).catch(() => null)
    };
  }

  function discardNextPreparation(preparation) {
    void preparation.job.then(job => {
      if (job?.id) void fetch(`/api/play/${job.id}/cancel`, { method: 'POST', keepalive: true }).catch(() => {});
    });
  }

  function cancelNextPreparation() {
    if (nextPreparation) discardNextPreparation(nextPreparation);
    nextPreparation = null;
  }

  function playEpisode(resume = true, autoplay = false) {
    const selectedMedia = episodePlaybackMedia(media, selectedSeason, selectedEpisode, episodes);
    if (!selectedMedia) { playback = { status: 'error', message: 'Choose a valid season and episode before starting playback.', progress: 0 }; return; }
    return startPlayback(selectedMedia, resume && Boolean(progressFor(selectedMedia)?.position), autoplay);
  }

  function pinHeroViewport() { window.scrollTo(0, 0); }

  async function playSelectedMedia(event) {
    if (heroLaunching) return;
    event?.currentTarget?.blur();
    pinHeroViewport();
    heroLaunching = true;
    await tick();
    pinHeroViewport();
    try {
      if (media.type === 'movie') await startPlayback(media, Boolean(progressFor(media)?.position), true);
      else await playEpisode(true, true);
    } finally { heroLaunching = false; }
  }

  function playEpisodeNumber(episodeNumber) {
    selectedEpisode = String(episodeNumber);
    guideOpen = false;
    playEpisode();
  }

  function itemKey(item) { return item?.type === 'tv' ? `${item.type}:${item.id}:s${item.season}:e${item.episode}` : `${item?.type}:${item?.id}`; }
  function progressFor(item) { const key = itemKey(item); return progressEntries.find(entry => itemKey(entry.media) === key); }
  function selectedMediaItem() { return media.type === 'movie' ? media : episodePlaybackMedia(media, selectedSeason, selectedEpisode, episodes); }
  function isInLibrary() { return library.some(item => item.id === media.id && item.type === media.type); }
  function isWatched(item = selectedMediaItem()) { return Boolean(progressFor(item)?.watched); }
  function episodeMedia(season, episode) { return episodePlaybackMedia(media, season, episode.number, [episode]); }
  function watchedEpisodeNumbers(season) { return new Set(progressEntries.filter(entry => entry.media.type === 'tv' && entry.media.id === media.id && entry.media.season === Number(season) && entry.watched).map(entry => entry.media.episode)); }
  function isSeasonWatched() { return Boolean(episodes.length) && episodes.every(episode => watchedEpisodeNumbers(selectedSeason).has(episode.number)); }
  function isSeriesWatched() { return Boolean(seasons.length) && seasons.every(season => season.episodeCount > 0 && watchedEpisodeNumbers(season.number).size >= season.episodeCount); }

  async function playNextUnwatchedEpisode(autoplay = true) {
    playback = { status: 'selecting', message: 'Finding your next unwatched episode…', progress: 5 };
    for (const season of seasons) {
      const seasonEpisodes = await episodesForSeason(season.number);
      const episode = firstUnwatchedEpisode(seasonEpisodes, watchedEpisodeNumbers(season.number));
      if (!episode) continue;
      selectedSeason = String(season.number); episodes = seasonEpisodes; selectedEpisode = String(episode.number);
      const selectedMedia = episodeMedia(season.number, episode);
      currentMedia = selectedMedia;
      if (!autoplay) { playback = null; return; }
      await startPlayback(selectedMedia, Boolean(progressFor(selectedMedia)?.position), true);
      return;
    }
    selectedSeason = String(seasons[0].number); episodes = await episodesForSeason(selectedSeason); selectedEpisode = episodes.length ? String(episodes[0].number) : '';
    const selectedMedia = selectedMediaItem();
    currentMedia = selectedMedia;
    if (!autoplay) { playback = null; return; }
    if (selectedMedia) await startPlayback(selectedMedia, false, true);
    else playback = null;
  }

  async function adjacentEpisodeMedia(item, direction) {
    if (item?.type !== 'tv') return null;
    let seasonIndex = seasons.findIndex(season => season.number === Number(item.season));
    if (seasonIndex < 0) return null;
    let seasonEpisodes = await episodesForSeason(item.season);
    const episodeIndex = seasonEpisodes.findIndex(episode => episode.number === Number(item.episode));
    const adjacent = seasonEpisodes[episodeIndex + direction];
    if (adjacent) return episodeMedia(item.season, adjacent);
    for (seasonIndex += direction; seasonIndex >= 0 && seasonIndex < seasons.length; seasonIndex += direction) {
      seasonEpisodes = await episodesForSeason(seasons[seasonIndex].number);
      const episode = direction > 0 ? seasonEpisodes[0] : seasonEpisodes.at(-1);
      if (episode) return episodeMedia(seasons[seasonIndex].number, episode);
    }
    return null;
  }

  function canNavigateEpisode(direction) {
    if (currentMedia?.type !== 'tv') return false;
    const seasonIndex = seasons.findIndex(season => season.number === currentMedia.season);
    const episodeIndex = episodes.findIndex(episode => episode.number === currentMedia.episode);
    return direction < 0 ? episodeIndex > 0 || seasonIndex > 0 : episodeIndex >= 0 && (episodeIndex < episodes.length - 1 || seasonIndex < seasons.length - 1);
  }

  async function playAdjacentEpisode(direction, autoAdvance = false) {
    const requestToken = currentPlaybackRequestToken;
    try {
      const selectedMedia = direction === 1 && nextMedia !== undefined ? nextMedia : await adjacentEpisodeMedia(currentMedia, direction);
      if (selectedMedia && playbackRequests.isCurrent(requestToken)) await startPlayback(selectedMedia, Boolean(progressFor(selectedMedia)?.position), autoAdvance);
    } catch (error) {
      if (playbackRequests.isCurrent(requestToken)) playerControlError = error.message;
    }
  }

  async function setManyWatched(items, watched) {
    if (!items.length) return;
    bulkUpdating = true; bulkError = '';
    const keys = new Set(items.map(itemKey));
    if (watched && currentMedia && keys.has(itemKey(currentMedia))) autoMarkedMediaKey = itemKey(currentMedia);
    else if (!watched && keys.has(autoMarkedMediaKey)) autoMarkedMediaKey = '';
    try {
      const state = await api.put('/api/state/progress/bulk', { media: items, watched, reset: !watched });
      progressEntries = state.progress;
    } catch (error) { bulkError = error.message; }
    finally { bulkUpdating = false; }
  }

  function toggleSeasonWatched() { const watched = !isSeasonWatched(); void setManyWatched(episodes.map(episode => episodeMedia(selectedSeason, episode)), watched); }
  function runBulkAction(event, action) { event.currentTarget.closest('details')?.removeAttribute('open'); action(); }
  async function toggleSeriesWatched() {
    const watched = !isSeriesWatched();
    if (!watched) return setManyWatched(progressEntries.filter(entry => entry.media.type === 'tv' && entry.media.id === media.id).map(entry => entry.media), false);
    const items = [];
    try { for (const season of seasons) for (const episode of await episodesForSeason(season.number)) items.push(episodeMedia(season.number, episode)); }
    catch (error) { bulkError = error.message; return; }
    await setManyWatched(items, true);
  }

  async function toggleLibrary() {
    const state = await api.put('/api/state/library', { media, inLibrary: !isInLibrary() });
    library = state.library;
  }

  async function setWatched(item, watched) {
    if (!item) return;
    const key = itemKey(item), sameAsPlaying = key === itemKey(currentMedia);
    if (watched) autoMarkedMediaKey = key;
    else if (autoMarkedMediaKey === key) autoMarkedMediaKey = '';
    await progressWriter.enqueue(key, { media: item, watched, reset: !watched, ...(sameAsPlaying && player ? { position: currentPlaybackPosition(), duration: progressDuration(playback?.mode, player.duration) || resolvedMediaDuration(sourceDuration, currentMedia.durationHint, progressFor(currentMedia)?.duration) } : {}) });
  }

  function toggleWatched() { const item = selectedMediaItem(); void setWatched(item, !isWatched(item)); }

  async function savePlaybackProgress(force = false) {
    if (!player || !currentMedia || resumeStarting || !Number.isFinite(player.currentTime)) return;
    const now = Date.now(), key = itemKey(currentMedia);
    if (!canSavePlaybackProgress(key, autoMarkedMediaKey)) return;
    const reliableDuration = progressDuration(playback?.mode, player.duration);
    const position = currentPlaybackPosition();
    if (shouldMarkWatched(position, reliableDuration)) {
      if (autoMarkedMediaKey !== key) await setWatched(currentMedia, true);
      return;
    }
    if (position < 1 || (!force && now - lastProgressSave < 10000)) return;
    lastProgressSave = now;
    const duration = reliableDuration || resolvedMediaDuration(sourceDuration, currentMedia.durationHint, progressFor(currentMedia)?.duration);
    await progressWriter.enqueue(key, { media: currentMedia, position, duration });
  }

  function flushPlaybackProgress() { void savePlaybackProgress(true); }
  function diagnosticReport() { return playbackTrace.report({ job: playback?.diagnostics, status: playback?.status, mode: playback?.mode, setupProgress, video: videoDiagnostics, frameTiming: frameTimingStats }); }

  function restorePlaybackProgress() {
    const key = itemKey(currentMedia), entry = progressFor(currentMedia);
    if (hasGrowingStreamDuration(playback?.mode)) { restoredMediaKey = key; return; }
    const duration = progressDuration(playback?.mode, player?.duration) || resolvedMediaDuration(sourceDuration, currentMedia?.durationHint, entry?.duration);
    const position = recoveryPosition || (resumePlayback ? resumePosition(entry, duration) : 0);
    if (!position || (!recoveryPosition && restoredMediaKey === key)) return;
    player.currentTime = Math.min(position, Math.max(0, duration - 31)); recoveryPosition = 0; restoredMediaKey = key;
  }

  function currentPlaybackPosition() { return Math.max(0, Number(player?.currentTime) || 0) + (hasGrowingStreamDuration(playback?.mode) ? resumeStreamOffset : 0); }
  function playbackStreamUrl() { return resumeStreamUrl(playback?.streamUrl, playback?.mode, streamStart); }
  function updatePlaybackSession(session) {
    playbackSessionUrl = session.sessionUrl;
    if (!hasGrowingStreamDuration(playback?.mode)) return;
    resumeStreamOffset = Number.isFinite(session.offset) ? Math.max(0, session.offset) : streamStart;
    playerPosition = Number.isFinite(session.position) ? Math.max(0, session.position) : 0;
    bufferedRanges = [];
  }

  function beginPlaybackWarmup(restarting = false) {
    bufferingReports.finish('source-changed');
    clearTimeout(interruptionTimer); interruptionTimer = null;
    clearTimeout(startupStableTimer); clearTimeout(startupFallbackTimer); clearTimeout(playerRevealTimer);
    setupProgress = null; buffering = false; lastAdvancedPosition = 0;
    playbackSettled = false; resumeStarting = true; streamRestarting = restarting; playerRevealing = false; playbackNeedsAction = false; playbackRecovery = null;
  }
  function settlePlaybackWarmup() {
    clearTimeout(startupStableTimer); clearTimeout(startupFallbackTimer);
    const restartedStream = streamRestarting;
    playbackSettled = true; resumeStarting = false; streamRestarting = false;
    if (restartedStream) { playerRevealing = false; return; }
    playerRevealing = true;
    clearTimeout(playerRevealTimer);
    playerRevealTimer = setTimeout(() => { playerRevealing = false; }, 700);
  }
  function handleCanPlay() {
    if (setupProgress) setupProgress = playbackSetupProgress(3);
    captureVideoDiagnostics('can play');
    void attemptAutomaticPlayback();
    if (playbackSettled) return;
    if (seekPaused) { settlePlaybackWarmup(); return; }
    clearTimeout(startupFallbackTimer);
    startupFallbackTimer = setTimeout(settlePlaybackWarmup, 6000);
  }
  function handlePlaying() {
    if (setupProgress) setupProgress = playbackSetupProgress(4);
    observeStartupFrames();
    clearTimeout(interruptionTimer); buffering = false; interruptionTimer = null; playing = true; continuePlaybackOnReady = false; playbackNeedsAction = false; playbackRecovery = null;
    captureVideoDiagnostics('playing');
    bufferingReports.finish('recovered');
    clearTimeout(interruptionTimer); showPlayerControls();
    if (!playbackSettled) settlePlaybackWarmup();
    clearTimeout(startupStableTimer); startupStableTimer = setTimeout(() => { automaticStreamRetries = 0; }, 30000);
    void loadNextEpisode(currentMedia, currentPlaybackRequestToken);
  }
  function updateSetupProgress(value) {
    const wasPreparing = playback?.hlsUrl && (!setupProgress || setupProgress.completed < 2);
    setupProgress = value;
    if (value) startupReports.stage(`setup-${value.completed}`, { message: value.message, detail: value.detail });
    if (wasPreparing && value?.completed >= 2 && buffering && !interruptionTimer) handleStartupBuffering({ type: 'setup-ready' });
  }
  function handleStartupBuffering(event) {
    stopBackgroundPlayback();
    captureVideoDiagnostics(event?.type || 'buffering');
    // Network stalls can arrive after pause; a stationary paused playhead is expected.
    if (!player || player.paused || seekPaused) return;
    if (!buffering) playbackTrace.event('buffering-start', { source: traceSource(), startup: !playbackSettled });
    bufferingReports.start(event?.type || 'buffering');
    buffering = true;
    clearTimeout(startupStableTimer);
    if (!playbackSettled) resumeStarting = true;
    const timeline = controlTimeline(), stalledAt = currentPlaybackPosition();
    lastAdvancedPosition = stalledAt;
    if (!['direct', 'cached-convert', 'cached'].includes(playback?.mode)) return;
    if (connectionLost && playback?.mode !== 'cached') return;
    // A deep archive resume can take minutes to reach the saved position.
    // The setup request owns that deadline until a playable segment is ready.
    if (playback?.hlsUrl && (!setupProgress || setupProgress.completed < 2)) return;
    if (interruptionTimer) return;
    interruptionTimer = setTimeout(() => {
      interruptionTimer = null;
      if (!player || player.paused || seekPaused) return;
      if (Math.abs(currentPlaybackPosition() - stalledAt) < 0.5) handlePlaybackInterruption('buffering-timeout', 'The video stopped making progress.', { triggerEvent: event?.type || 'buffering', stalledAt, timeoutMs: playbackSettled ? 10000 : 45000 });
    }, playbackSettled ? 10000 : 45000);
  }
  function handlePause() {
    bufferingReports.finish('paused');
    if (!player?.ended) stopBackgroundPlayback();
    buffering = false; playing = false; clearTimeout(interruptionTimer); interruptionTimer = null; clearTimeout(startupStableTimer); clearTimeout(controlHideTimer); controlsVisible = true;
    captureVideoDiagnostics('paused');
    void savePlaybackProgress(true);
  }

  async function retryPlayback() {
    if (!playback?.id) return;
    if (!offlineMode && currentMedia) startupReports.start(currentMedia);
    clearBufferedSourceRecovery(); preparedSession = null;
    const requestToken = playbackRequests.begin(), id = playback.id;
    currentPlaybackRequestToken = requestToken;
    try { const job = await api.post(`/api/play/${id}/retry`); if (!playbackRequests.isCurrent(requestToken)) return; playback = job; void poll(job.id, requestToken, 0); } catch (e) { if (playbackRequests.isCurrent(requestToken)) playback = { ...playback, status: 'error', message: e.message }; }
  }

  async function chooseAnotherRelease() {
    const item = currentMedia || selectedMediaItem();
    const resume = resumePlayback;
    await returnToHero();
    if (item) await chooseRelease(item, resume);
  }

  function formatPosition(seconds) { const value = Math.max(0, Math.round(seconds)); const hours = Math.floor(value / 3600), minutes = Math.floor(value % 3600 / 60), remainder = value % 60; return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}` : `${minutes}:${String(remainder).padStart(2, '0')}`; }
  function preparationTitle() { if (playback?.status === 'error') return 'Playback needs attention'; if (media.type === 'tv' && !currentMedia) return 'Choose an episode to begin'; return `Getting ${currentMedia?.episodeTitle || media.title || 'your title'} ready…`; }
  function formatAirDate(value) { if (!value) return ''; const [year, month, day] = value.split('-').map(Number); if (!year || !month || !day) return value; return new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(year, month - 1, day)); }
  async function attemptAutomaticPlayback() {
    const video = player;
    if (!video?.paused || playback?.status !== 'ready' || seekPaused || playbackNeedsAction || playbackRecovery) return;
    // Subsequent canplay events must not undo an intentional pause.
    if (playbackSettled && !continuePlaybackOnReady) return;
    const jobId = playback?.id, sourceAttempt = streamAttempt;
    if (automaticPlaybackAttempt?.video === video && automaticPlaybackAttempt.jobId === jobId && automaticPlaybackAttempt.sourceAttempt === sourceAttempt) return;
    const attempt = automaticPlaybackAttempt = { video, jobId, sourceAttempt };
    const current = () => automaticPlaybackAttempt === attempt && video === player && playback?.status === 'ready' && jobId === playback.id && sourceAttempt === streamAttempt;
    try {
      await video.play();
    } catch (error) {
      if (!current() || error?.name !== 'NotAllowedError') return;
      startupReports.stage('autoplay-blocked');
      if (!video.muted) {
        // The browser rejected sound, not the Play request. Start with sound off
        // and offer a direct gesture to enable it.
        video.muted = true;
        autoplayMutedPlayer = video;
        try {
          await video.play();
          if (current()) startupReports.stage('autoplay-muted');
          return;
        } catch (mutedError) {
          if (!current()) return;
          video.muted = false;
          autoplayMutedPlayer = null;
          if (mutedError?.name !== 'NotAllowedError') return;
        }
      }
      playbackNeedsAction = true;
      settlePlaybackWarmup();
    } finally {
      if (automaticPlaybackAttempt === attempt) automaticPlaybackAttempt = null;
    }
  }
  async function playPreparedVideo() {
    if (!player) return;
    playbackNeedsAction = false; seekPaused = false;
    try { await player.play(); }
    catch { playbackNeedsAction = true; }
  }
  function offerPlaybackRecovery(message, sourceUnavailable = false, reason = '') {
    startupReports.finish('failed', { message, reason });
    if (playback?.mode === 'cached' && reason === 'buffering-timeout') {
      clearTimeout(interruptionTimer); settlePlaybackWarmup(); playing = false;
      playbackRecovery = { message: 'The downloaded video stopped making progress. You can retry from the same place.', cached: true, position: currentPlaybackPosition() };
      void savePlaybackProgress(true);
      return;
    }
    if (!canUseFallback(playback)) { playback = { ...playback, status: 'error', message: 'The prepared video could not be played by this browser. Try a different release or check this browser’s codec support.' }; return; }
    clearTimeout(interruptionTimer); settlePlaybackWarmup(); playing = false;
    playbackRecovery = { message, sourceUnavailable, position: currentPlaybackPosition() };
    void savePlaybackProgress(true);
  }
  function clearBufferedSourceRecovery(keepSession = false) {
    const pending = pendingBufferedRecovery;
    if (!pending) return;
    pendingBufferedRecovery = null;
    pending.controller.abort();
    clearInterval(pending.timer);
    if (pending.session && !keepSession) void fetch(`${pending.session.sessionUrl}/stop`, { method: 'POST', keepalive: true }).catch(() => {});
  }
  function completeBufferedSourceRecovery(pending) {
    if (pendingBufferedRecovery !== pending) return;
    if (playback?.id !== pending.jobId || streamAttempt !== pending.attempt) { clearBufferedSourceRecovery(); return; }
    if (pending.session && Date.now() - (pending.lastHeartbeat || 0) > 30000) {
      pending.lastHeartbeat = Date.now();
      void fetch(`${pending.session.sessionUrl}/heartbeat`, { method: 'POST', keepalive: true, headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => {});
    }
    if (!pending.session && !pending.error) return;
    if (player?.paused && !player?.ended && !buffering) return;
    if (currentPlaybackPosition() < pending.start - 0.15 && !player?.ended && !buffering) return;
    if (pending.session) {
      const session = pending.session, position = pending.start;
      clearBufferedSourceRecovery(true);
      playbackTrace.event('buffered-source-handoff', { position });
      restartStream(position, session);
    } else {
      const error = pending.error;
      clearBufferedSourceRecovery();
      if (error?.code === 'PLAYBACK_BUSY' || error?.code === 'PLAYBACK_STORAGE_LIMIT') handlePlaybackInterruption('media-error', error.message, { code: error.code });
      else void fallback();
    }
  }
  function prepareBufferedSourceRecovery(excludeSessionUrl) {
    if (pendingBufferedRecovery || !playback?.hlsUrl || !player) return;
    const start = bufferedRecoveryTarget(player.buffered, player.currentTime, resumeStreamOffset);
    if (start === null) { restartStream(currentPlaybackPosition()); return; }
    const pending = { jobId: playback.id, attempt: streamAttempt, start, controller: new AbortController(), session: null, error: null, timer: null, lastHeartbeat: Date.now() };
    pendingBufferedRecovery = pending;
    playbackTrace.event('buffered-source-recovery', { position: currentPlaybackPosition(), handoff: start });
    pending.timer = setInterval(() => completeBufferedSourceRecovery(pending), 250);
    void (async () => {
      try {
        const response = await fetch(playback.hlsUrl, {
          method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/x-ndjson' },
          body: JSON.stringify({ start, audioTrack: selectedAudioTrack, frameInterpolation: interpolationDisabled ? false : undefined, excludeSessionUrl }),
          signal: AbortSignal.any([pending.controller.signal, AbortSignal.timeout(120000)])
        });
        const session = await readPlaybackSetup(response);
        if (!response.ok) throw Object.assign(new Error(session.error || 'No replacement source is available.'), { code: session.code });
        if (pendingBufferedRecovery !== pending) {
          void fetch(`${session.sessionUrl}/stop`, { method: 'POST', keepalive: true }).catch(() => {});
          return;
        }
        pending.session = session;
      } catch (error) { if (pendingBufferedRecovery === pending) pending.error = error; }
      completeBufferedSourceRecovery(pending);
    })();
  }
  function restartStream(position, session = null) {
    clearBufferedSourceRecovery();
    preparedSession = session;
    stopBackgroundPlayback();
    clearTimeout(interruptionTimer); clearTimeout(startupStableTimer);
    playbackTrace.event('stream-restart', { position });
    bufferedRanges = [];
    streamStart = hasGrowingStreamDuration(playback?.mode) ? Math.max(0, position || 0) : 0;
    resumeStreamOffset = streamStart;
    playerPosition = 0;
    if (session) updatePlaybackSession(session);
    if (playback?.mode === 'cached') recoveryPosition = Math.max(0, position || 0);
    lastAdvancedPosition = Math.max(0, position || 0);
    audioFrameSample = null;
    streamAttempt++;
    beginPlaybackWarmup(true);
  }
  function traceSource() { return `${playback?.id}:${streamAttempt}:${resumeStreamOffset}`; }
  function traceSample() {
    return playbackTraceSample(player, hasGrowingStreamDuration(playback?.mode) ? resumeStreamOffset : 0);
  }
  function handlePlaybackInterruption(reason, message, evidence = {}) {
    // A media error and an HLS error can describe the same failed source.
    // Keep one recovery request in flight rather than replacing its token.
    if (fallbackPending && playbackRequests.isCurrent(fallbackPending)) return;
    if (playback?.status !== 'ready') return;
    if (pendingBufferedRecovery) return;
    bufferingReports.finish('interrupted', { reason, message, evidence });
    if (connectionLost && playback?.mode !== 'cached' && (reason === 'buffering-timeout' || reason === 'media-error')) {
      interruptedWhileOffline ||= reason === 'media-error' && !playback?.hlsUrl;
      buffering = true;
      return;
    }
    if (playback.frameInterpolation && !interpolationDisabled && (reason === 'buffering-timeout' || evidence.code === 'INTERPOLATION_TOO_SLOW')) {
      interpolationDisabled = true;
      playerControlError = 'Frame interpolation could not sustain playback. Continuing at the original frame rate for this episode.';
      playbackTrace.event('interpolation-fallback', { reason, position: currentPlaybackPosition() });
      restartStream(currentPlaybackPosition());
      return;
    }
    if (['PLAYBACK_BUSY', 'PLAYBACK_STORAGE_LIMIT', 'INVALID_AUDIO_TRACK'].includes(evidence.code)) { playback = { ...playback, status: 'error', message }; return; }
    if (playbackSessionUrl) {
      excludeSessionUrl = playbackSessionUrl;
      void fetch(`${playbackSessionUrl}/stop?discard=1`, { method: 'POST', keepalive: true }).catch(() => {});
    }
    const torrent = playback.sourceKind === 'torrent';
    if (evidence.code === 'SOURCE_REJECTED' && !torrent) {
      prepareBufferedSourceRecovery(evidence.sessionUrl || excludeSessionUrl);
      return;
    }
    const action = torrent || ['SOURCE_UNAVAILABLE', 'PLAYBACK_SEGMENT_TIMEOUT', 'PLAYBACK_TIMEOUT'].includes(evidence.code) ? 'offer' : streamInterruptionAction(playback, automaticStreamRetries, 3, reason);
    if (playbackDiagnostics) {
      interruptionHistory = playbackTrace.interrupt(traceSource(), {
        reason, message, evidence, action, retriesBefore: automaticStreamRetries,
        attempt: action === 'retry' ? automaticStreamRetries + 1 : null,
        jobId: playback?.id, mode: playback?.mode, release: playback?.diagnostics?.release,
        media: { title: currentMedia?.title, season: currentMedia?.season, episode: currentMedia?.episode },
        browser: navigator.userAgent
      }, traceSample());
    }
    if (action === 'offer' && (torrent || canUseFallback(playback))) {
      // During a failed seek, the retained media may still report the old
      // currentTime. Retry the requested offset, not that time plus the offset.
      void fallback(torrent && (resumeStarting || streamRestarting) ? streamStart : null);
      return;
    }
    if (action !== 'retry') { offerPlaybackRecovery(message, evidence.code === 'SOURCE_UNAVAILABLE', reason); return; }
    automaticStreamRetries++;
    restartStream(currentPlaybackPosition());
  }
  function retryDirectStream() {
    if (!playbackRecovery) return;
    const position = playbackRecovery.position;
    playbackRecovery = null; automaticStreamRetries = 0;
    restartStream(position);
  }
  async function fallback(position = null) {
    if (fallbackPending && playbackRequests.isCurrent(fallbackPending)) return;
    const torrent = playback?.sourceKind === 'torrent';
    if (!torrent && !canUseFallback(playback)) { playback = { ...playback, status: 'error', message: 'The prepared video could not be played by this browser. The download is complete; try a different release or check this browser’s codec support.' }; return; }
    const requestToken = playbackRequests.begin(), id = playback.id;
    fallbackPending = requestToken;
    currentPlaybackRequestToken = requestToken;
    clearTimeout(interruptionTimer); clearTimeout(startupStableTimer);
    recoveryPosition = Number.isFinite(position) ? Math.max(0, position) : playbackRecovery?.position ?? currentPlaybackPosition();
    playbackRecovery = null; playbackNeedsAction = false;
    resumePlayback = recoveryPosition > 0;
    continuePlaybackOnReady = true;
    // Deactivate the old action before dropping its prepared session, otherwise
    // that key change can start another converter for the stalled torrent.
    if (torrent) playback = { ...playback, status: 'selecting', message: 'Finding another playable torrent…' };
    clearBufferedSourceRecovery(); preparedSession = null;
    try {
      await savePlaybackProgress(true);
      if (!playbackRequests.isCurrent(requestToken)) return;
      stopBackgroundPlayback();
      const job = torrent
        ? await api.post(`/api/play/${id}/retry-source`, { start: recoveryPosition })
        : await api.post(`/api/play/${id}/fallback`);
      if (!playbackRequests.isCurrent(requestToken)) return;
      playback = job;
      void poll(job.id, requestToken, 0);
    } catch (e) {
      if (playbackRequests.isCurrent(requestToken)) playback = { id, status: 'error', message: e.message, progress: 0 };
    } finally { if (fallbackPending === requestToken) fallbackPending = false; }
  }
  function beginUpNextCountdown(reason) {
    if (!autoPlayNext || !nextMedia) return;
    showUpNext = true;
    upNextReason ||= reason;
    if (!upNextStartedAt) upNextStartedAt = Date.now();
    tickUpNextCountdown();
  }
  function tickUpNextCountdown() {
    clearTimeout(upNextTimer);
    if (!showUpNext || !autoPlayNext || !upNextStartedAt) return;
    const countdown = upNextCountdown(upNextStartedAt);
    upNextSeconds = countdown.seconds;
    if (countdown.elapsed && upNextReason === 'End credits detected') { playNextEpisode(); return; }
    if (!countdown.elapsed) upNextTimer = setTimeout(tickUpNextCountdown, 1000);
  }
  function cancelUpNext() {
    autoPlayNext = false; showUpNext = false; upNextStartedAt = 0; upNextReason = ''; clearTimeout(upNextTimer);
    cancelNextPreparation();
  }
  function playNextEpisode() {
    if (!autoPlayNext || !nextMedia) return;
    clearTimeout(upNextTimer); autoPlayNext = false;
    void setWatched(currentMedia, true);
    void startPlayback(nextMedia, false, true);
  }
  function sampleForEndCredits(timeline) {
    const detectionInput = () => ({ enabled: smartAutoplay, autoPlayNext, playing, hasNextEpisode: Boolean(nextMedia), position: timeline.position, duration: timeline.duration, sample: lastCreditSample, consecutiveMatches: likelyCreditFrames, sampleCount: creditSampleCount, detected: showUpNext && upNextReason === 'End credits detected', error: creditSamplingError });
    creditDiagnostics = creditDetectionStatus(detectionInput());
    if (!creditDiagnostics.eligible || showUpNext) return;
    const now = performance.now();
    if (!canAttemptCreditFrameSample(player)) {
      creditSamplingError = 'Video player is not available for frame sampling';
      creditDiagnostics = creditDetectionStatus(detectionInput());
      return;
    }
    if (now - lastCreditSampleAt < 2000) return;
    lastCreditSampleAt = now;
    try {
      creditCanvas ||= document.createElement('canvas');
      const width = 160, height = 90, context = creditCanvas.getContext('2d', { willReadFrequently: true });
      creditCanvas.width = width; creditCanvas.height = height;
      context.drawImage(player, 0, 0, width, height);
      const pixels = context.getImageData(0, 0, width, height).data;
      const analysis = analyzeCreditFrame(pixels, width, height);
      const sampledAt = Date.now();
      lastCreditSample = { ...analysis.metrics, likely: analysis.likely, confidence: analysis.confidence, profile: analysis.profile, at: sampledAt };
      creditSamplingError = '';
      const evidence = updateCreditEvidence(creditEvidence, analysis, sampledAt);
      creditEvidence = evidence.samples;
      likelyCreditFrames = evidence.matches;
      creditSampleCount = evidence.sampleCount;
      if (evidence.detected) beginUpNextCountdown('End credits detected');
      creditDiagnostics = creditDetectionStatus(detectionInput());
    } catch (error) {
      likelyCreditFrames = 0; creditSampleCount = 0; creditEvidence = [];
      creditSamplingError = error?.message || 'Video frame sampling failed';
      creditDiagnostics = creditDetectionStatus(detectionInput());
    }
  }
  function updateBufferedRanges() {
    const ranges = player?.buffered;
    bufferedRanges = ranges ? Array.from({ length: ranges.length }, (_, index) => ({ start: ranges.start(index), end: ranges.end(index) })) : [];
  }
  function observeStartupFrames() {
    if (!player?.requestVideoFrameCallback) return;
    const video = player, requestToken = currentPlaybackRequestToken, jobId = playback?.id;
    video.requestVideoFrameCallback((_, first) => {
      if (player !== video || playback?.id !== jobId || !playbackRequests.isCurrent(requestToken)) return;
      video.requestVideoFrameCallback((_, next) => {
        if (player === video && playback?.id === jobId && playbackRequests.isCurrent(requestToken) && !video.paused && !video.seeking && next.mediaTime > first.mediaTime) {
          startupReports.finish('playing', { measurement: 'video-frame' });
        }
      });
    });
  }
  function handleTimeUpdate() {
    updateBufferedRanges();
    const advancedPosition = currentPlaybackPosition();
    if (!player?.requestVideoFrameCallback && !player?.paused && !player?.seeking && advancedPosition > lastAdvancedPosition + 0.1) startupReports.finish('playing', { measurement: 'playhead' });
    if (advancedPosition > lastAdvancedPosition + 0.1) {
      if (buffering) playbackTrace.event('buffering-end', { source: traceSource() });
      bufferingReports.finish('recovered');
      if (firstAdvancedSource !== traceSource()) { firstAdvancedSource = traceSource(); playbackTrace.event('advancing-frame', { source: traceSource(), position: advancedPosition }); }
      clearTimeout(interruptionTimer); interruptionTimer = null; buffering = false; lastAdvancedPosition = advancedPosition; }
    playerPosition = Number.isFinite(player?.currentTime) ? player.currentTime : 0;
    playerDuration = Number.isFinite(player?.duration) ? player.duration : 0;
    restorePlaybackProgress();
    const timeline = controlTimeline();
    if (nextMedia && autoPlayNext && seekPreview === null && !player?.seeking) warmNextEpisode(timeline);
    monitorAudioPlayback(timeline);
    if (shouldShowUpNext(autoPlayNext && Boolean(nextMedia), timeline.position, timeline.duration)) beginUpNextCountdown('Episode ending');
    sampleForEndCredits(timeline);
    void savePlaybackProgress();
    captureVideoDiagnostics('time update');
  }

  function monitorAudioPlayback(timeline) {
    if (!player || !hasGrowingStreamDuration(playback?.mode)) return;
    const audioBytes = Number(player.webkitAudioDecodedByteCount);
    if (!Number.isFinite(audioBytes)) return;
    const quality = player.getVideoPlaybackQuality?.();
    const videoFrames = Number(quality?.totalVideoFrames ?? player.webkitDecodedFrameCount);
    const health = audioPlaybackHealth({ at: performance.now(), position: timeline.position, audioBytes, videoFrames: Number.isFinite(videoFrames) ? videoFrames : null, playing, muted: player.muted, volume: player.volume }, audioFrameSample);
    const previousAudioSample = audioFrameSample;
    audioFrameSample = health.sample;
    if (!health.stalled) return;
    handlePlaybackInterruption('audio-stall', 'The direct stream stopped decoding audio.', { previousAudioSample, currentAudioSample: health.sample });
  }
  function handleEnded() {
    playing = false;
    captureVideoDiagnostics('ended');
    if (pendingBufferedRecovery) { completeBufferedSourceRecovery(pendingBufferedRecovery); return; }
    const timeline = controlTimeline();
    // The end of an HLS fragment or interrupted conversion is not necessarily
    // the end of the episode. Preserve this episode and use bounded recovery.
    if (hasGrowingStreamDuration(playback?.mode) && timeline.duration > 0 && timeline.duration - timeline.position > 30) {
      handlePlaybackInterruption('premature-end', 'The stream ended before the episode was complete.', { position: timeline.position, duration: timeline.duration });
      return;
    }
    stopBackgroundPlayback(true);
    if (autoPlayNext && currentMedia?.type === 'tv') {
      if (nextMedia) playNextEpisode();
      else {
        autoPlayNext = false;
        void setWatched(currentMedia, true);
        if (nextMedia === undefined) void playAdjacentEpisode(1, true);
      }
    }
    else if (shouldMarkWatched(timeline.position, timeline.duration)) void setWatched(currentMedia, true);
    else if (player && playback?.mode === 'direct' && currentPlaybackPosition() >= 30) void setWatched(currentMedia, true);
    else void savePlaybackProgress(true);
  }

  function controlTimeline() {
    const entry = progressFor(currentMedia);
    const timeline = playbackTimeline(playback?.mode, playerPosition, resolvedMediaDuration(sourceDuration, currentMedia?.durationHint, entry?.duration), playerDuration, resumeStreamOffset);
    return { ...timeline, position: seekPreview ?? timeline.position };
  }
  function captureVideoDiagnostics(event) {
    if (!player) return;
    const at = performance.now();
    if (event === 'time update' && at - lastDiagnosticAt < 1000) return;
    lastDiagnosticAt = at;
    playbackTrace.sample(traceSource(), { ...traceSample(), event });
    if (!playbackDiagnostics) return;
    const ranges = [];
    for (let index = 0; index < player.buffered.length; index++) ranges.push(`${player.buffered.start(index).toFixed(1)}–${player.buffered.end(index).toFixed(1)}s`);
    const quality = player.getVideoPlaybackQuality?.();
    const totalFrames = Number(quality?.totalVideoFrames ?? player.webkitDecodedFrameCount);
    const droppedFrames = Number(quality?.droppedVideoFrames ?? player.webkitDroppedFrameCount);
    let frameStats = {};
    if (Number.isFinite(totalFrames) && Number.isFinite(droppedFrames)) {
      if (player.paused || player.seeking) { videoFrameSample = null; measuredFrameStats = null; }
      const stats = videoPlaybackStats({ at, total: totalFrames, dropped: droppedFrames }, videoFrameSample);
      if (!player.paused && !player.seeking && stats.sample !== videoFrameSample) {
        videoFrameSample = stats.sample;
        measuredFrameStats = { fps: stats.fps, recentDroppedFrames: stats.recentDropped, recentDroppedFramePercent: stats.recentDroppedPercent, frameSampleSeconds: stats.sampleMs / 1000 };
      }
      frameStats = { ...measuredFrameStats, totalFrames: stats.total, droppedFrames: stats.dropped, droppedFramePercent: stats.droppedPercent };
    }
    const audioBytes = Number(player.webkitAudioDecodedByteCount);
    videoDiagnostics = { event, readyState: player.readyState, networkState: player.networkState, paused: player.paused, currentTime: player.currentTime, duration: player.duration, videoWidth: player.videoWidth, videoHeight: player.videoHeight, buffered: ranges.join(', '), ...(Number.isFinite(audioBytes) ? { audioDecodedBytes: audioBytes } : {}), error: player.error ? `MediaError ${player.error.code}${player.error.message ? `: ${player.error.message}` : ''}` : '', ...frameStats };
  }
  function togglePlayback() { if (!player) return; seekPaused = false; if (player.paused) void playPreparedVideo(); else player.pause(); }
  function hidePlayerControls() {
    const focused = document.activeElement;
    const keyboardFocusedControl = focused instanceof HTMLElement && focused !== player && Boolean(playerShell?.contains(focused)) && focused.matches(':focus-visible');
    if (playing && !keyboardFocusedControl) controlsVisible = false;
  }
  function schedulePlayerControlsHide() { clearTimeout(controlHideTimer); if (playing) controlHideTimer = setTimeout(hidePlayerControls, 2500); }
  function showPlayerControls() { controlsVisible = true; schedulePlayerControlsHide(); }
  function previewSeek(event) { const position = Number(event.currentTarget.value); if (Number.isFinite(position)) seekPreview = position; }
  function commitSeek(event) { seekToPosition(Number(event.currentTarget.value)); }
  function seekToPosition(position) {
    if (!player || !Number.isFinite(position)) return;
    const target = Math.min(Math.max(0, controlTimeline().duration - 0.25), Math.max(0, position));
    seekPreview = null;
    if (hasGrowingStreamDuration(playback?.mode)) {
      const relative = target - resumeStreamOffset;
      // EVENT playlists retain produced segments even after the browser evicts
      // them from its buffer. Reload those local segments instead of converting
      // the same position again. Keep a margin at the unfinished playlist edge.
      for (const ranges of [player.buffered, player.seekable]) {
        for (let i = 0; i < (ranges?.length || 0); i++) {
          if (relative >= ranges.start(i) && relative < ranges.end(i) - 0.25) {
            clearTimeout(seekTimer); seekTimer = null;
            player.currentTime = relative;
            return;
          }
        }
      }
      void savePlaybackProgress(true);
      clearBufferedSourceRecovery();
      const paused = seekTimer ? seekPaused : player.paused;
      seekPaused = paused;
      clearTimeout(seekTimer);
      seekPreview = target;
      seekTimer = setTimeout(() => {
        seekTimer = null; seekPreview = null; preparedSession = null;
        streamStart = target;
        resumeStreamOffset = target;
        streamAttempt++;
        playerPosition = 0; bufferedRanges = [];
        videoFrameSample = null; measuredFrameStats = null;
        beginPlaybackWarmup(true);
        if (!paused) continuePlaybackOnReady = true;
      }, 150);
    } else player.currentTime = target;
  }
  function seekBy(seconds) { const timeline = controlTimeline(); if (timeline.duration) seekToPosition(timeline.position + seconds); }
  function setVolume(event) { if (!player) return; const volume = Number(event.currentTarget.value); if (!Number.isFinite(volume)) return; player.volume = volume; player.muted = volume === 0; autoplayMutedPlayer = null; }
  function toggleMute() {
    if (!player) return;
    player.muted = !player.muted;
    if (!player.muted) autoplayMutedPlayer = null;
  }
  async function loadCachedTracks() {
    const id = playback?.id; if (!id) return;
    try { const value = await api.get(`/api/play/${id}/tracks`, { signal: AbortSignal.timeout(10000) }); if (playback?.id === id) updatePlaybackTracks(value); } catch {}
  }
  function updatePlaybackTracks(value) {
    if (!value.tracks) return;
    audioTracks = value.tracks.filter(track => track.type === 'audio');
    captionTracks = value.tracks.filter(track => track.type === 'captions');
    captionsAvailable = value.captionsAvailable;
    playback = { ...playback, selectedAudioTrack: value.selectedAudioTrack };
    // Leave the default implicit so metadata arrival does not restart the source.
  }
  function selectAudioTrack(event) {
    const index = Number(event.currentTarget.value);
    if (!audioTracks.some(track => track.index === index)) return;
    clearBufferedSourceRecovery(); preparedSession = null;
    seekPaused = player?.paused || false;
    streamStart = currentPlaybackPosition();
    resumeStreamOffset = streamStart;
    playerPosition = 0;
    selectedAudioTrack = index;
    if (!playback.hlsUrl) playback = { ...playback, mode: 'cached-convert', hlsUrl: `/api/play/${playback.id}/hls` };
    beginPlaybackWarmup(true);
  }
  function enableCaptions() { if (player) for (const track of player.textTracks) track.mode = 'showing'; }
  function selectCaptionTrack(event) { selectedCaptionTrack = event.currentTarget.value; }
  async function useDownloadedCopy() { await savePlaybackProgress(true); await startPlayback(currentMedia, true, true); }
  async function togglePictureInPicture() {
    try { if (document.pictureInPictureElement) await document.exitPictureInPicture(); else await player?.requestPictureInPicture(); } catch { playerControlError = 'Picture in picture is unavailable for this video.'; }
  }
  async function toggleFullscreen() {
    if (!playerShell) return;
    try { if (document.fullscreenElement) await document.exitFullscreen(); else if (playerShell.requestFullscreen) await playerShell.requestFullscreen(); else player?.webkitEnterFullscreen?.(); } catch { playerControlError = 'Fullscreen is unavailable in this browser.'; }
  }
  async function toggleGuide(open = !guideOpen) {
    if (open && document.fullscreenElement) await document.exitFullscreen();
    if (open) diagnosticsOpen = false;
    guideOpen = open;
  }
  async function returnToHero() {
    cancelNextPreparation();
    startupReports.finish('cancelled', { reason: 'cancelled-by-user' });
    if (document.fullscreenElement) await document.exitFullscreen();
    await savePlaybackProgress(true);
    player?.pause();
    stopBackgroundPlayback(true);
    if (playback?.id && playback.status !== 'ready') void api.post(`/api/play/${playback.id}/cancel`).catch(() => {});
    playbackRequests.cancel(); readinessController?.abort();
    clearTimeout(seekTimer); seekTimer = null;
    clearTimeout(pollTimer); clearTimeout(diagnosticPollTimer); clearTimeout(startupStableTimer); clearTimeout(startupFallbackTimer); clearTimeout(interruptionTimer); clearTimeout(controlHideTimer); clearTimeout(upNextTimer);
    clearTimeout(playerRevealTimer); playerRevealing = false;
    playback = null; nextMedia = undefined; showUpNext = false; playing = false; controlsVisible = true; guideOpen = false; diagnosticsOpen = false; playbackNeedsAction = false; playbackRecovery = null; resumeStarting = false; streamRestarting = false; continuePlaybackOnReady = false; videoDiagnostics = null; creditDiagnostics = null;
    const heroUrl = new URL(page.url);
    heroUrl.searchParams.delete('play');
    heroUrl.searchParams.delete('resume');
    replaceState(`${heroUrl.pathname}${heroUrl.search}`, page.state);
  }
  function handleFullscreenChange() { fullscreen = Boolean(document.fullscreenElement); showPlayerControls(); }
  function handleWatchShortcut(event) {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target;
    const editing = target instanceof HTMLElement && (target.matches('input, textarea, select') || target.isContentEditable);
    const interactive = target instanceof HTMLElement && target.matches('button, a');
    if (editing) return;
    const key = event.key.toLowerCase();
    if (event.key === 'Escape') {
      event.preventDefault();
      if (diagnosticsOpen) diagnosticsOpen = false;
      else if (guideOpen) guideOpen = false;
      else if (document.fullscreenElement) void document.exitFullscreen();
      else if (playback?.status === 'ready') void returnToHero();
      else if (history.length > 1) history.back();
      else void goto('/');
    }
    else if ((event.key === ' ' || key === 'k') && !interactive) { event.preventDefault(); if (player) togglePlayback(); else if (!playback) playSelectedMedia(); }
    else if (event.key === 'ArrowLeft' && player) { event.preventDefault(); seekBy(-10); }
    else if (event.key === 'ArrowRight' && player) { event.preventDefault(); seekBy(10); }
    else if (key === 'm' && player) { event.preventDefault(); toggleMute(); }
    else if (key === 'f' && playerShell) { event.preventDefault(); void toggleFullscreen(); }
  }
</script>

<svelte:window onpagehide={flushPlaybackProgress} onfullscreenchange={handleFullscreenChange} onkeydown={handleWatchShortcut} />

<svelte:head><title>{media.title ? `${media.title} · Watchhouse` : 'Watch · Watchhouse'}</title></svelte:head>

{#snippet watchToolbar(inPlayer)}
  <div class="player-toolbar watch-toolbar-bridge" class:hero-player-toolbar={!inPlayer} class:player-toolbar-hidden={inPlayer && playback?.status === 'ready' && !controlsVisible && !guideOpen && !diagnosticsOpen} aria-label="Watch actions">
    {#if inPlayer}
      <button class="player-toolbar-button player-toolbar-back" onclick={() => void returnToHero()} aria-label="Back to title" title="Back to title"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="m15 18-6-6 6-6" /></svg></button>
    {:else}
      <a class="player-toolbar-button player-toolbar-back" href="/" aria-label="Back to discover" title="Back to discover"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="m15 18-6-6 6-6" /></svg></a>
    {/if}
    <div class="player-toolbar-actions">
      <button class="player-toolbar-button" class:player-toolbar-button-active={isInLibrary()} onclick={toggleLibrary} aria-label={isInLibrary() ? 'Remove from library' : 'Add to library'} title={isInLibrary() ? 'Remove from library' : 'Add to library'}>
      {#if isInLibrary()}<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M6 3.75A1.75 1.75 0 0 1 7.75 2h8.5A1.75 1.75 0 0 1 18 3.75v17.1a.75.75 0 0 1-1.17.62L12 18.17l-4.83 3.3A.75.75 0 0 1 6 20.85V3.75Z" /></svg>{:else}<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M6.75 3.5h10.5v16.75L12 16.7l-5.25 3.55V3.5Z" /><path d="M12 7v6M9 10h6" /></svg>{/if}
      </button>
      {#if !offlineMode}
      {#if activeDownload(media)}
        <a class="player-toolbar-button" href="/downloads" aria-label={`Download ${Math.round(activeDownload(media).progress || 0)} percent complete`} title={`Downloading · ${Math.round(activeDownload(media).progress || 0)}%`}><span class="loading loading-spinner loading-xs"></span></a>
      {:else if media.type === 'tv'}
        <button class="player-toolbar-button" onclick={() => void downloadForOffline(media)} aria-label="Download series" title="Download series"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M12 3v12m-4-4 4 4 4-4M5 19h14" /></svg>{#if downloaded(media).count}<span class="player-toolbar-badge">{downloaded(media).count}</span>{/if}</button>
      {:else if downloaded(media).available}
        <a class="player-toolbar-button player-toolbar-button-active" href="/downloads" aria-label="Open downloaded movie" title="Downloaded"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M12 3v12m-4-4 4 4 4-4M5 19h14" /><path d="m8.5 8 2 2 4-4" /></svg></a>
      {:else}
        <button class="player-toolbar-button" onclick={() => void downloadForOffline(media)} aria-label="Download movie" title="Download movie"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M12 3v12m-4-4 4 4 4-4M5 19h14" /></svg></button>
      {/if}
      {/if}
      <button class="player-toolbar-button" class:player-toolbar-button-active={isWatched()} onclick={toggleWatched} disabled={media.type === 'tv' && !selectedEpisode} aria-label={isWatched() ? 'Mark unwatched' : 'Mark watched'} title={isWatched() ? 'Mark unwatched' : 'Mark watched'}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><circle cx="12" cy="12" r="8.5" />{#if isWatched()}<path d="m8.25 12.15 2.45 2.45 5.05-5.2" />{/if}</svg></button>
      {#if !offlineMode}
        <button class="player-toolbar-button" onclick={() => void clearPlaybackCache(inPlayer)} disabled={cacheClearing || media.type === 'tv' && !(inPlayer ? currentMedia?.episode : selectedEpisode)} aria-label={media.type === 'tv' ? 'Clear episode cache' : 'Clear movie cache'} title={media.type === 'tv' ? 'Clear episode cache' : 'Clear movie cache'}>
          {#if cacheClearing}<span class="loading loading-spinner loading-xs"></span>{:else}<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><ellipse cx="12" cy="5" rx="7" ry="2.5" /><path d="M5 5v6c0 1.4 3.1 2.5 7 2.5 1.1 0 2.2-.1 3.1-.3M5 11v6c0 1.4 3.1 2.5 7 2.5" /><path d="m16.5 16.5 4 4m0-4-4 4" /></svg>{/if}
        </button>
      {/if}
      {#if playbackDiagnostics && (playback || interruptionHistory.length)}
        <button class="player-toolbar-button" class:player-toolbar-button-active={diagnosticsOpen} aria-expanded={diagnosticsOpen} aria-controls="player-diagnostics" onclick={() => { diagnosticsOpen = !diagnosticsOpen; if (diagnosticsOpen) guideOpen = false; showPlayerControls(); }} aria-label="Playback diagnostics" title="Playback diagnostics"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M4 19V9m5 10V5m5 14v-7m5 7V3" /><path d="M2.5 19.5h19" /></svg></button>
      {/if}
      {#if media.type === 'tv'}
        <button class="player-toolbar-button" class:player-toolbar-button-active={guideOpen} aria-expanded={guideOpen} aria-controls="watch-guide" onclick={() => void toggleGuide()} aria-label="Episodes" title="Episodes"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M9 6h10M9 12h10M9 18h10" /><path d="m4.5 4.75 2 1.25-2 1.25V4.75Zm0 6 2 1.25-2 1.25v-2.5Zm0 6 2 1.25-2 1.25v-2.5Z" /></svg></button>
      {/if}
    </div>
  </div>
{/snippet}

{#snippet diagnosticsPanel()}
  <aside id="player-diagnostics" class="player-diagnostics-panel" aria-label="Playback diagnostics">
    <div class="player-diagnostics-header"><div><p class="player-eyebrow">Live technical data</p><h2>Playback diagnostics</h2></div><button class="player-diagnostics-close" onclick={() => { diagnosticsOpen = false; }} aria-label="Close playback diagnostics">×</button></div>
    <PlaybackDiagnostics {playback} report={diagnosticReport()} video={{ ...videoDiagnostics, frameTiming: frameTimingStats }} credits={creditDiagnostics} interruptions={interruptionHistory} embedded />
  </aside>
{/snippet}

{#snippet heroPreparation(message, progress = 0, status = '', indeterminate = false)}
  {@const setup = resumeStarting && status === 'ready' && setupProgress}
  {@const downloading = status === 'downloading'}
  {@const stage = playbackPreparationStage(status)}
  {@const transfer = playbackDownloadProgress(playback?.download)}
  {@const shownProgress = setup ? setup.percent : playbackPreparationProgress(status, progress, playback?.download)}
  {@const unknown = shownProgress === null || indeterminate && !setup}
  <div class="hero-preparation" class:hero-preparation-error={status === 'error'} aria-live="polite">
    <div class="hero-preparation-heading">
      <span class="hero-preparation-mark" aria-hidden="true">{status === 'error' ? '!' : '▶'}</span>
      <span class="hero-preparation-copy"><strong>{status === 'error' ? 'Playback unavailable' : stage?.title || (heroLaunching && !playback ? 'Opening' : 'Preparing playback')}</strong><small>{setup ? `${setup.completed}/${setup.total} steps complete · ${setup.message}` : stage?.message || message || `Opening ${currentMedia?.episodeTitle || media.title}…`}{#if downloading}<span class="hero-download-detail">{transfer.detail}</span>{:else if setup?.detail}<span class="mt-1 block text-white/55">{setup.detail}</span>{/if}</small></span>
      {#if status !== 'error' && (downloading || detailedPlaybackProgress) && !unknown && !setup}<span class="hero-preparation-percent">{Math.round(shownProgress || 0)}%</span>{/if}
      {#if status !== 'error'}<button class="hero-preparation-retry" onclick={() => void returnToHero()}>Cancel</button>{/if}
      {#if status === 'error' && playback?.id}<button class="hero-preparation-retry" onclick={retryPlayback}>Try again</button>{/if}
      {#if status === 'error' && !offlineMode && currentMedia}<button class="hero-preparation-retry" onclick={() => void chooseAnotherRelease()}>Choose release</button>{/if}
    </div>
    {#if status !== 'error'}
      <div class="hero-preparation-track" role="progressbar" aria-label={stage?.title || 'Preparing playback'} aria-valuenow={unknown ? undefined : Math.round(shownProgress || 0)} aria-valuetext={downloading ? `${unknown ? 'Starting download' : `${shownProgress}% downloaded`}, ${transfer.detail}` : setup ? `${setup.completed} of ${setup.total} preparation steps complete${setup.detail ? `, ${setup.detail}` : ''}` : undefined} aria-valuemin="0" aria-valuemax="100">
        <span class:hero-preparation-indeterminate={unknown} style={`width: ${Math.min(100, Math.max(0, shownProgress || 0))}%`}></span>
      </div>
    {/if}
  </div>
{/snippet}

<section class="watch-page">
  {#if cacheError || cacheMessage}
    <div class="watch-toast-stack" aria-live="polite" aria-atomic="true">
      {#if cacheError}<div class="alert alert-error"><span>{cacheError}</span><button class="btn btn-sm btn-ghost" aria-label="Dismiss cache error" onclick={() => { cacheError = ''; }}>Dismiss</button></div>{/if}
      {#if cacheMessage}<div class="alert alert-success"><span>{cacheMessage}</span><button class="btn btn-sm btn-ghost" aria-label="Dismiss cache message" onclick={() => { cacheMessage = ''; }}>Dismiss</button></div>{/if}
    </div>
  {/if}
  <div class="watch-hero" class:watch-hero-playing={playbackUi.inPlayer} class:watch-hero-revealing={playerRevealing}>
    <div class="watch-hero-art" aria-hidden="true">
      {#if titleDetails.backdrop || titleDetails.poster || media.poster}<img src={titleDetails.backdrop || titleDetails.poster || media.poster} alt="" />{/if}
    </div>
    <div class="watch-hero-shade" aria-hidden="true"></div>
    {#if playback?.status !== 'ready'}
      {@render watchToolbar(playbackUi.inPlayer)}
    {/if}

    {#if downloadError || bulkError}<div class="watch-hero-alerts">{#if downloadError}<div class="alert alert-error"><span>{downloadError}</span><button class="btn btn-sm btn-ghost" onclick={() => { downloadError = ''; }}>Dismiss</button></div>{/if}{#if bulkError}<div class="alert alert-error"><span>{bulkError}</span><button class="btn btn-sm btn-ghost" aria-label="Dismiss bulk update error" onclick={() => { bulkError = ''; }}>Dismiss</button></div>{/if}</div>{/if}

    {#if playbackUi.showIdentity}
      <div class="watch-identity" class:watch-identity-departing={playerRevealing}>
        <p class="page-eyebrow text-white/55">{media.type === 'tv' ? 'Series' : 'Film'}{media.year ? ` · ${media.year}` : ''}{#if media.type === 'tv' && selectedSeason && selectedEpisode} · S{String(selectedSeason).padStart(2, '0')}E{String(selectedEpisode).padStart(2, '0')}{/if}</p>
        <h1>{media.title || 'Watch'}</h1>
        {#if currentMedia?.episodeTitle}<p class="watch-episode-name">{currentMedia.episodeTitle}</p>{/if}
        {#if titleDetails.overview}<p class="watch-overview">{titleDetails.overview}</p>{/if}
        <div class="hero-action-slot" class:hero-action-slot-detailed={resumeStarting && setupProgress?.detail} class:hero-action-slot-download={playback?.status === 'downloading'}>
          {#if playback || heroLaunching}
            {@render heroPreparation(resumeStarting ? (resumeStreamOffset > 0 ? `Opening the stream and restoring your position at ${formatPosition(resumeStreamOffset)}…` : 'Opening the video stream and preparing the first frames…') : playback?.message, playback?.progress, playback?.status, resumeStarting || heroLaunching && !playback || playback?.status === 'extracting' || playback?.status === 'optimizing')}
          {:else}
            <button class="hero-identity-play" onclick={playSelectedMedia} aria-label={`Play ${media.type === 'tv' ? episodes.find(episode => String(episode.number) === selectedEpisode)?.name || media.title : media.title}`}><span aria-hidden="true">▶</span><span>Play{currentMedia?.episodeTitle ? ` ${currentMedia.episodeTitle}` : ''}</span></button>
          {/if}
        </div>
      </div>
    {/if}
    {#if playerControlError}<div class="alert alert-info" role="status">{playerControlError}<button onclick={() => { playerControlError = ''; }}>Dismiss</button></div>{/if}
    {#if playback && (playback.status === 'ready' || player)}
      <div class:hidden={playback.status !== 'ready'} class="watch-stage" class:watch-stage-warming={playbackUi.warming} class:watch-stage-revealing={playerRevealing}>
      {#if currentMedia}
        <div class="player-shell cinema-player group/player relative aspect-video overflow-hidden bg-black" class:player-shell-warming={playbackUi.warming} bind:this={playerShell} role="group" aria-label="Video player" onpointermove={showPlayerControls} onpointerleave={schedulePlayerControlsHide} onfocusin={showPlayerControls} onfocusout={schedulePlayerControlsHide}>
          {@render watchToolbar(true)}
          {#if playbackDiagnostics && diagnosticsOpen && playback?.status === 'ready'}{@render diagnosticsPanel()}{/if}
          <!-- Keep the video element through episode preparation so browser playback permission survives. -->
          <!-- svelte-ignore a11y_media_has_caption -->
          <video class="h-full w-full bg-black object-contain transition-opacity focus:outline-none" class:opacity-0={playbackUi.hideVideo} class:cursor-none={playing && !controlsVisible} bind:this={player} tabindex={playbackUi.hideVideo ? -1 : 0} aria-hidden={playbackUi.hideVideo} aria-label={`${media.title} video player`} playsinline preload="auto" use:frameTiming={{ key: `${playback?.id}:${streamAttempt}:${streamStart}:${selectedAudioTrack}`, onSample: sample => { frameTimingStats = sample; const { intervals, ...summary } = sample; playbackTrace.event('frame-timing', summary); } }} use:playbackSource={{ active: playback?.status === 'ready', attempt: streamAttempt, url: playbackStreamUrl(), hlsUrl: playback?.hlsUrl, start: streamStart, preparedSession, excludeSessionUrl, audioTrack: selectedAudioTrack, frameInterpolation: interpolationDisabled ? false : undefined, onSession: updatePlaybackSession, onTracks: updatePlaybackTracks, onEvent: (type, details) => playbackTrace.event(type, details), onError: (message, evidence) => handlePlaybackInterruption('media-error', message, evidence), onProgress: updateSetupProgress, onDuration: value => { sourceDuration = value; } }} onclick={togglePlayback} onerror={() => { captureVideoDiagnostics('error'); if (!playback?.hlsUrl) handlePlaybackInterruption('media-error', 'The direct stream encountered a playback error.'); }} onprogress={updateBufferedRanges} onseeking={() => { videoFrameSample = null; measuredFrameStats = null; captureVideoDiagnostics('seeking'); }} onloadstart={() => { bufferedRanges = []; }} onemptied={() => { bufferedRanges = []; }} onloadedmetadata={() => { if (!playback?.hlsUrl) void loadCachedTracks(); updateBufferedRanges(); restorePlaybackProgress(); playerDuration = Number.isFinite(player?.duration) ? player.duration : 0; captureVideoDiagnostics('metadata loaded'); }} oncanplay={handleCanPlay} ondurationchange={() => { updateBufferedRanges(); playerDuration = Number.isFinite(player?.duration) ? player.duration : 0; captureVideoDiagnostics('duration changed'); }} ontimeupdate={handleTimeUpdate} onplay={() => { playing = true; captureVideoDiagnostics('play'); }} onplaying={handlePlaying} onwaiting={handleStartupBuffering} onstalled={handleStartupBuffering} onpause={handlePause} onvolumechange={() => { playerVolume = player?.volume ?? 1; playerMuted = player?.muted ?? false; }} onended={handleEnded}>
            {#if selectedCaptionTrack !== 'off'}<track kind="subtitles" label="Captions" src={`/api/play/${playback.id}/captions/${selectedCaptionTrack}.vtt?start=${resumeStreamOffset}`} default onload={enableCaptions} onerror={() => { playerControlError = 'Could not load captions. Try another caption track.'; }} />{/if}
          </video>
          {#if playback?.status === 'ready'}
            {@const timeline = controlTimeline()}
            {#if (buffering || connectionLost) && playbackSettled && !playbackUi.showSeekStatus}
              <div class="buffering-indicator pointer-events-none absolute left-1/2 top-8 z-10 -translate-x-1/2" role="status" aria-label={connectionLost ? 'Connection lost. Waiting to reconnect' : 'Buffering playback'}>
                <span class="buffering-ring" aria-hidden="true"></span>
              </div>
            {/if}
            {#if connectionLost && playbackSettled}<div class="pointer-events-none absolute left-1/2 top-24 z-10 -translate-x-1/2 rounded-full bg-black/70 px-4 py-2 text-center text-xs text-white" role="status">Connection lost. Waiting to reconnect…</div>{/if}
            {#if buffering && downloaded(currentMedia).available}<button class="absolute right-3 top-16 z-20 rounded bg-black/70 px-3 py-2 text-sm text-white" onclick={useDownloadedCopy}>Use downloaded copy</button>{/if}
            {#if playbackSettled && autoplayMutedPlayer === player && playerMuted && !playbackRecovery}
              <button class="absolute left-3 top-16 z-20 rounded bg-black/80 px-3 py-2 text-sm font-semibold text-white focus-visible:outline-2 focus-visible:outline-white" onclick={toggleMute}>Enable sound</button>
            {/if}
            {#if playbackUi.showSeekStatus}
              <div class="pointer-events-none absolute inset-0 z-10 grid place-items-center bg-black/30 text-white" role="status">
                <div class="flex items-center gap-3 rounded-full border border-white/15 bg-black/70 px-5 py-3 text-sm shadow-2xl backdrop-blur-md"><span class="loading loading-spinner loading-sm"></span><span>Seeking to {formatPosition(resumeStreamOffset)}…{#if setupProgress}<small class="mt-1 block text-xs text-white/60">{setupProgress.completed}/{setupProgress.total} steps complete · {setupProgress.message}{#if setupProgress.detail}<span class="mt-0.5 block text-white/50">{setupProgress.detail}</span>{/if}</small>{/if}</span></div>
              </div>
            {/if}
            {#if playbackRecovery}
              <div class="player-modal absolute inset-0 z-30 text-white">
                <div class="player-modal-panel player-modal-panel-alert"><p class="player-eyebrow">Stream interrupted</p><h2>How would you like to continue?</h2><p>{playbackRecovery.message}</p><div class="player-modal-actions"><!-- A rejected source cannot be repaired by retrying or downloading the same file. -->{#if !playbackRecovery.sourceUnavailable}<button class="player-popup-button player-popup-button-primary" onclick={retryDirectStream}>{playbackRecovery.cached ? 'Retry video' : 'Retry stream'}</button>{/if}{#if !playbackRecovery.cached}<button class="player-popup-button" onclick={() => void fallback()}>{playbackRecovery.sourceUnavailable ? 'Download another release' : 'Download & resume'}</button>{/if}</div></div>
              </div>
            {:else if playbackNeedsAction}
              <div class="player-modal absolute inset-0 z-30 text-white">
                <div class="player-modal-panel"><p class="player-eyebrow">Stream ready</p><h2>{currentMedia?.episodeTitle || media.title}</h2><p>Your browser blocked automatic playback.</p><div class="player-modal-actions"><button class="player-popup-button player-popup-button-primary" onclick={() => void playPreparedVideo()}><span aria-hidden="true">▶</span> Start watching</button></div></div>
              </div>
            {:else if !playbackUi.showControls}
              <div class="absolute inset-0" aria-hidden="true"></div>
            {:else}<div class="player-controls absolute inset-x-0 bottom-0 px-3 pb-3 pt-12 text-white transition-opacity duration-200 sm:px-5 sm:pb-5" class:pointer-events-none={!controlsVisible} class:opacity-0={!controlsVisible}>
            <BufferedSeekBar position={timeline.position} duration={timeline.duration} buffered={bufferedPlaybackRanges(playback?.mode, bufferedRanges, timeline.duration, resumeStreamOffset)} oninput={previewSeek} onchange={commitSeek} valueText={`${formatPosition(timeline.position)} of ${formatPosition(timeline.duration)}`} />
            <div class="mt-3 flex flex-wrap items-center gap-2 sm:gap-3">
              {#if media.type === 'tv'}<button class="player-control grid size-9 place-items-center transition focus-visible:outline-2 focus-visible:outline-white disabled:opacity-35" onclick={() => void playAdjacentEpisode(-1)} disabled={!canNavigateEpisode(-1)} aria-label="Previous episode"><svg class="size-5" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path d="M4 4h2v12H4zm12.2.3a1 1 0 0 1 1.55.83v9.74a1 1 0 0 1-1.55.83L9.4 10.83a1 1 0 0 1 0-1.66z" /></svg></button>{/if}
              <button class="player-control player-control-primary grid size-9 place-items-center transition focus-visible:outline-2 focus-visible:outline-white" onclick={togglePlayback} aria-label={playing ? 'Pause' : 'Play'}>
                {#if playing}<svg class="size-5" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path d="M4.5 3.5h4v13h-4zm7 0h4v13h-4z" /></svg>{:else}<svg class="size-5 translate-x-px" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path d="M5 3.7a1 1 0 0 1 1.54-.84l9 6.3a1 1 0 0 1 0 1.68l-9 6.3A1 1 0 0 1 5 16.3z" /></svg>{/if}
              </button>
              {#if media.type === 'tv'}<button class="player-control grid size-9 place-items-center transition focus-visible:outline-2 focus-visible:outline-white disabled:opacity-35" onclick={() => void playAdjacentEpisode(1)} disabled={!canNavigateEpisode(1)} aria-label="Next episode"><svg class="size-5" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path d="M16 4h-2v12h2zM3.8 4.3a1 1 0 0 0-1.55.83v9.74a1 1 0 0 0 1.55.83l6.8-4.87a1 1 0 0 0 0-1.66z" /></svg></button>{/if}
              <button class="player-control grid size-9 place-items-center text-[10px] font-semibold transition focus-visible:outline-2 focus-visible:outline-white" onclick={() => seekBy(-10)} aria-label="Rewind 10 seconds">−10</button>
              <button class="player-control grid size-9 place-items-center text-[10px] font-semibold transition focus-visible:outline-2 focus-visible:outline-white" onclick={() => seekBy(10)} aria-label="Forward 10 seconds">+10</button>
              <span class="min-w-24 text-xs tabular-nums text-white/80">{formatPosition(timeline.position)} / {formatPosition(timeline.duration)}</span>
              <div class="ml-auto hidden items-center gap-2 sm:flex">
                <button class="player-control grid size-9 place-items-center transition focus-visible:outline-2 focus-visible:outline-white" onclick={toggleMute} aria-label={playerMuted ? 'Unmute' : 'Mute'}>
                  {#if playerMuted || playerVolume === 0}<svg class="size-5" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M3 8h3l4-3v10l-4-3H3zM13 8l4 4m0-4-4 4" /></svg>{:else}<svg class="size-5" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M3 8h3l4-3v10l-4-3H3zM13 7a4 4 0 0 1 0 6m2-8a7 7 0 0 1 0 10" /></svg>{/if}
                </button>
                <label class="sr-only" for="playback-volume">Volume</label><input id="playback-volume" class="range range-xs w-24" type="range" min="0" max="1" step="0.05" value={playerMuted ? 0 : playerVolume} oninput={setVolume} />
              </div>
              {#if audioTracks.length > 1}
                <div class="player-control player-track-control relative grid size-9 place-items-center transition">
                  <svg class="size-5" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 11V9a7 7 0 0 1 14 0v2" /><rect x="3" y="10" width="3" height="6" rx="1" /><rect x="14" y="10" width="3" height="6" rx="1" /></svg>
                  <select id="audio-track" class="player-track-select" aria-label="Audio track" title="Audio track" value={selectedAudioTrack ?? playback.selectedAudioTrack ?? audioTracks[0]?.index} onchange={selectAudioTrack}>{#each audioTracks as track}<option value={track.index}>{track.label}</option>{/each}</select>
                </div>
              {/if}
              <div class="player-control player-track-control relative grid size-9 place-items-center transition" class:player-track-active={selectedCaptionTrack !== 'off'}>
                <svg class="size-5" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="4" width="16" height="12" rx="2" /><path d="M8 8a2 2 0 1 0 0 4m7-4a2 2 0 1 0 0 4" /></svg>
                <select id="caption-track" class="player-track-select" aria-label="Captions" title={selectedCaptionTrack === 'off' ? 'Captions: off' : 'Captions: on'} value={selectedCaptionTrack} onchange={selectCaptionTrack}><option value="off">CC Off</option>{#each captionTracks as track}<option value={String(track.index)} disabled={!track.supported || !captionsAvailable}>{track.label}{!track.supported ? ' (image captions)' : !captionsAvailable ? ' (after download)' : ''}</option>{/each}</select>
              </div>
              {#if pictureInPictureAvailable}<button class="player-control grid size-9 place-items-center transition focus-visible:outline-2 focus-visible:outline-white" onclick={togglePictureInPicture} aria-label="Picture in picture" title="Picture in picture"><svg class="size-5" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="4" width="16" height="12" rx="1" /><path d="M10 10h6v4h-6z" fill="currentColor" stroke="none" /></svg></button>{/if}
              <button class="player-control grid size-9 place-items-center transition focus-visible:outline-2 focus-visible:outline-white" onclick={toggleFullscreen} aria-label={fullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}>
                {#if fullscreen}<svg class="size-5" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M8 3v5H3m9-5v5h5M8 17v-5H3m9 5v-5h5" /></svg>{:else}<svg class="size-5" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M3 8V3h5m4 0h5v5M3 12v5h5m4 0h5v-5" /></svg>{/if}
              </button>
            </div>
            </div>{/if}
          {:else}
            <div class="absolute inset-0 z-20"><PlaybackPreparation title={preparationTitle()} message={playback?.message} progress={playback?.progress} download={playback?.download} status={playback?.status} detailed={detailedPlaybackProgress} error={playback?.status === 'error'} artwork={titleDetails.backdrop || titleDetails.poster || media.poster} indeterminate={playback?.status === 'extracting' || playback?.status === 'optimizing'} /></div>
          {/if}
          {#if showUpNext && nextMedia}<div class="up-next-panel absolute inset-x-3 bottom-24 z-30 sm:left-auto sm:right-5 sm:w-[27rem]"><div class="up-next-countdown"><span>{upNextSeconds}</span><small>SEC</small></div><div class="min-w-0 flex-1"><p class="player-eyebrow">Up next · Episode {nextMedia.episode}</p><p class="up-next-title">{nextMedia.episodeTitle}</p><p class="up-next-detail">{upNextReason}</p></div><div class="up-next-actions"><button class="player-popup-button player-popup-button-primary" onclick={playNextEpisode} aria-label="Play next episode">▶</button><button class="player-popup-button" onclick={cancelUpNext}>Cancel</button></div></div>{/if}
        </div>
      {:else}
        <div class="aspect-video"><PlaybackPreparation title={preparationTitle()} message={playback?.message} progress={playback?.progress} download={playback?.download} status={playback?.status} detailed={detailedPlaybackProgress} error={playback?.status === 'error'} artwork={titleDetails.backdrop || titleDetails.poster || media.poster} indeterminate={playback?.status === 'extracting' || playback?.status === 'optimizing'} /></div>
      {/if}
      {#if playback?.status === 'error'}<div class="alert alert-error mt-4"><span>{playback.message}</span>{#if playback.id}<button class="btn btn-sm" onclick={retryPlayback}>Resume</button>{/if}{#if !offlineMode && currentMedia}<button class="btn btn-sm" onclick={() => void chooseAnotherRelease()}>Choose release</button>{/if}</div>{/if}
      </div>
    {/if}

    {#if playbackDiagnostics && playback && playback.status !== 'ready' && diagnosticsOpen}
      {@render diagnosticsPanel()}
    {/if}

    {#if guideOpen && (media.type === 'tv' || releaseChoices.length)}
      <button class="watch-drawer-scrim" aria-label="Close episodes" onclick={() => { guideOpen = false; }}></button>
      <div id="watch-guide" class="episode-panel watch-drawer" role="dialog" aria-modal="true" aria-label={releaseChoices.length ? 'Playback choices' : 'Episode guide'}>
      <div class="watch-drawer-handle" aria-hidden="true"></div>
      <button class="watch-drawer-close" aria-label="Close episodes" onclick={() => { guideOpen = false; }}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg></button>
      {#if media.type === 'tv'}
        <div class="episode-guide-header">
          <div><p class="page-eyebrow">Series guide</p><h2 class="episode-title mt-2">Episodes</h2><p class="mt-1 text-xs text-base-content/45">{episodes.length ? `${episodes.length} episodes` : 'Choose a season'}</p></div>
          <div class="episode-guide-controls">
            <label class="episode-season-control">
              <span class="sr-only">Choose season</span>
              <select class="episode-season-select" disabled={!seasons.length} aria-busy={!seasons.length && playback?.status !== 'error'} onchange={chooseSeasonFromSelect}>
                {#if !seasons.length}<option selected>{playback?.status === 'error' ? 'Seasons unavailable' : 'Loading seasons…'}</option>{/if}
                {#each seasons as season}<option value={season.number} selected={String(season.number) === selectedSeason}>{season.name} · {season.episodeCount} EP</option>{/each}
              </select>
            </label>
            <details class="dropdown dropdown-end episode-bulk-menu" class:pointer-events-none={!episodes.length || bulkUpdating}>
              <summary class="episode-guide-icon" class:opacity-50={!episodes.length || bulkUpdating} aria-label="Episode actions" title="Episode actions" aria-disabled={!episodes.length || bulkUpdating}><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.5" /><circle cx="12" cy="12" r="1.5" /><circle cx="19" cy="12" r="1.5" /></svg></summary>
              <ul class="editorial-menu menu dropdown-content z-30 mt-2 w-56 border border-base-300 bg-base-100 p-1" aria-label="Bulk episode actions">
                <li><button onclick={(event) => runBulkAction(event, toggleSeasonWatched)}>{isSeasonWatched() ? 'Mark season unwatched' : 'Mark season watched'}</button></li>
                <li><button onclick={(event) => runBulkAction(event, () => void toggleSeriesWatched())}>{isSeriesWatched() ? 'Mark series unwatched' : 'Mark series watched'}</button></li>
                {#if !offlineMode}<li><button onclick={(event) => runBulkAction(event, () => void downloadForOffline({ ...media, season: Number(selectedSeason) }))}>Download season {selectedSeason}</button></li>{/if}
              </ul>
            </details>
          </div>
        </div>
        {#if episodes.length}
          <div class="episode-list mt-5 max-h-[34rem] divide-y divide-base-300 overflow-y-auto border-y border-base-300">
            {#each episodes as episode}
              {@const episodeMedia = { ...media, season: Number(selectedSeason), episode: episode.number, episodeTitle: episode.name }}
              {@const episodeWatched = isWatched(episodeMedia)}
              {@const downloadState = episodeDownloadState(episodeMedia)}
              <div
                class="episode-row group flex w-full items-center text-left transition-colors hover:bg-base-200"
                class:bg-base-200={String(episode.number) === selectedEpisode}
              >
                <button class="episode-play flex min-w-0 flex-1 items-center gap-3 py-3 pl-3 pr-2 text-left focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-primary" aria-current={String(episode.number) === selectedEpisode ? 'true' : undefined} aria-label={`Play episode ${episode.number}, ${episode.name}`} onclick={() => playEpisodeNumber(episode.number)}>
                  <span class="episode-marker grid h-9 w-9 shrink-0 place-items-center border border-base-300 text-xs font-semibold text-base-content/55 transition-colors group-hover:border-primary group-hover:bg-primary group-hover:text-primary-content">
                    {#if currentMedia?.type === 'tv' && currentMedia.season === Number(selectedSeason) && currentMedia.episode === episode.number && playback?.status === 'ready'}<span class="episode-now">NOW</span>{:else}<span class="episode-number">{String(episode.number).padStart(2, '0')}</span><svg class="episode-play-icon h-3.5 w-3.5 translate-x-px" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path d="M5.5 3.9a1 1 0 0 1 1.52-.85l9.1 6.1a1 1 0 0 1 0 1.7l-9.1 6.1a1 1 0 0 1-1.52-.85V3.9Z" /></svg>{/if}
                  </span>
                  <span class="min-w-0 flex-1"><span class="truncate text-sm font-medium group-hover:text-primary">{episode.name}</span>{#if episode.airDate}<span class="mt-1 block text-[11px] text-base-content/45">{formatAirDate(episode.airDate)}</span>{/if}</span>
                </button>
                {#if !offlineMode}
                  <button class="episode-watched grid size-9 shrink-0 place-items-center hover:bg-base-300 hover:text-primary focus-visible:outline-2 focus-visible:outline-primary" disabled={!['available', 'error'].includes(downloadState.status)} aria-label={downloadState.status === 'ready' ? `Episode ${episode.number} is downloaded` : downloadState.status === 'error' ? `Retry download for episode ${episode.number}` : `Download episode ${episode.number}`} title={downloadState.status === 'ready' ? 'Downloaded' : downloadState.status === 'error' ? 'Retry download' : 'Download episode'} onclick={() => void downloadForOffline(episodeMedia)}>
                    {#if ['selecting', 'downloading', 'extracting', 'optimizing'].includes(downloadState.status)}<span class="loading loading-spinner loading-xs"></span>{:else if downloadState.status === 'ready'}<svg class="size-4" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M4 13.5v2h12v-2M10 3v9m-3-3 3 3 3-3" /></svg>{:else if downloadState.status === 'error'}<span aria-hidden="true">↻</span>{:else}<span aria-hidden="true">↓</span>{/if}
                  </button>
                {/if}
                <button class="episode-watched mr-2 grid size-9 shrink-0 place-items-center text-sm hover:bg-base-300 hover:text-primary focus-visible:outline-2 focus-visible:outline-primary" class:text-primary={episodeWatched} aria-label={episodeWatched ? `Mark episode ${episode.number} unwatched` : `Mark episode ${episode.number} watched`} aria-pressed={episodeWatched} onclick={() => void setWatched(episodeMedia, !episodeWatched)}>{episodeWatched ? '✓' : '○'}</button>
              </div>
            {/each}
          </div>
        {:else if playback?.status === 'selecting'}
          <div class="mt-4 space-y-1 border-y border-base-300 py-2" aria-label="Loading episodes">
            {#each Array(4) as _}<div class="flex animate-pulse items-center gap-4 py-3 pl-4 pr-2"><span class="h-10 w-10 bg-base-300"></span><span class="h-4 w-2/3 bg-base-300"></span></div>{/each}
          </div>
        {/if}
      {/if}
      {#if releaseChoices.length}<div class="release-picker mt-8 border-t border-base-300 pt-6" bind:this={releasePicker} tabindex="-1" aria-labelledby="release-picker-title"><p class="page-eyebrow" id="release-picker-title">Choose a release</p><p class="mt-2 text-xs text-base-content/55">Audio marked unverified may be non-English. Check the audio tracks after playback starts.</p><div class="mt-4 divide-y divide-base-300 border-y border-base-300">{#each releaseChoices as release}<button class="release-option flex w-full items-start justify-between gap-3 py-4 text-left hover:text-primary" onclick={() => void startPlayback({ ...pendingMedia, releaseId: release.id }, pendingResume)}><span class="min-w-0"><span class="block truncate text-sm font-medium">{release.title}</span><span class="mt-1 block text-xs text-base-content/45">{release.readiness.label} · {release.category} · {release.audioStatus === 'unverified' ? 'Audio unverified' : 'English audio indicated'}</span>{#if release.quality?.summary}<span class="mt-1 block text-xs text-base-content/65">{release.quality.summary}</span>{/if}</span>{#if release.size}<span class="shrink-0 text-xs text-base-content/45">{release.size}</span>{/if}</button>{/each}</div></div>{/if}
      </div>
    {/if}
  </div>
</section>

<style>
  .player-track-select {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    opacity: 0;
    cursor: pointer;
  }
  .player-track-control:focus-within {
    outline: 2px solid white;
    border-color: rgb(255 255 255 / 28%);
    background: rgb(255 255 255 / 8%);
    color: white;
  }
  .player-track-active { color: white; border-bottom-color: white; }

  .buffering-indicator { display: grid; width: 3.5rem; height: 3.5rem; place-items: center; border: 1px solid rgb(255 255 255 / 16%); border-radius: 50%; background: rgb(0 0 0 / 68%); box-shadow: 0 8px 28px rgb(0 0 0 / 35%); backdrop-filter: blur(12px); animation: show-buffering 150ms 600ms both; }
  .buffering-ring { width: 1.7rem; height: 1.7rem; border: 2px solid rgb(255 255 255 / 22%); border-top-color: var(--color-primary); border-radius: 50%; animation: spin-buffering .9s linear infinite; }
  @keyframes show-buffering { from { opacity: 0; } to { opacity: 1; } }
  @keyframes spin-buffering { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) { .buffering-indicator, .buffering-ring { animation: none; } }

  .player-shell:fullscreen {
    width: 100vw;
    height: 100vh;
    aspect-ratio: auto;
    border: 0;
    box-shadow: none;
  }
</style>
