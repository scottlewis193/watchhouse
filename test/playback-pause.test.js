import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { parse } from 'svelte/compiler';
import { createBufferingReporter } from '../src/lib/buffering-reports.js';
import { createStartupReporter } from '../src/lib/startup-reports.js';

// Run the actual page handlers with controlled media events and timers.
const source = await readFile(new URL('../src/routes/watch/[type]/[id]/+page.svelte', import.meta.url), 'utf8');
const ast = parse(source);
const names = ['handlePause', 'handleStartupBuffering', 'updateSetupProgress', 'attemptAutomaticPlayback', 'refreshDiagnostics', 'handleTimeUpdate'];
const handlers = ast.instance.content.body.filter(node => node.type === 'FunctionDeclaration' && names.includes(node.id.name)).map(node => source.slice(node.start, node.end)).join('\n');
function playerState() {
  const timers = new Map(), startupReports = []; let next = 0;
  const state = {
    player: { paused: false, play: async () => { state.plays++; } },
    plays: 0, interruptions: 0, playing: true, playbackSettled: true,
    streamAttempt: 0, automaticPlaybackAttempt: null, autoplayMutedPlayer: null,
    playback: { mode: 'direct', status: 'ready' }, playbackNeedsAction: false, playbackRecovery: null, pendingBufferedRecovery: null, setupProgress: null,
    continuePlaybackOnReady: false, resumeStarting: false,
    interruptionTimer: null, startupStableTimer: null, controlHideTimer: null,
    controlsVisible: false, stopBackgroundPlayback() {}, captureVideoDiagnostics() {},
    savePlaybackProgress: async () => {}, controlTimeline: () => ({ position: 111 }), currentPlaybackPosition: () => 111,
    handlePlaybackInterruption: () => { state.interruptions++; },
    settlePlaybackWarmup() {},
    setTimeout: callback => { timers.set(++next, callback); return next; },
    clearTimeout: id => timers.delete(id)
  };
  Object.assign(state, { bufferingReports: { start() {}, finish() {} }, seekPaused: false, seekTimer: null, buffering: false, connectionLost: false, statusFailures: 0, lastAdvancedPosition: 0, lastDiagnosticAt: 0, AbortSignal, playbackTrace: { event() {} }, traceSource: () => 'fixture', firstAdvancedSource: '' });
  state.startupReports = createStartupReporter({
    capture: () => ({ jobId: state.playback?.id }), send: report => startupReports.push(report),
    schedule: state.setTimeout, cancel: state.clearTimeout
  });
  runInNewContext(handlers, state);
  return { state, timers, startupReports };
}

test('a stalled event after pause does not restart the stream as a seek', () => {
  const { state, timers } = playerState();
  state.player.paused = true;
  state.handlePause();
  state.handleStartupBuffering({ type: 'stalled' });
  for (const callback of timers.values()) callback();
  assert.equal(state.interruptions, 0);
});

test('a pending buffering timeout checks whether playback has since paused', () => {
  const { state, timers } = playerState();
  state.handleStartupBuffering({ type: 'waiting' });
  state.player.paused = true;
  for (const callback of timers.values()) callback();
  assert.equal(state.interruptions, 0);
});

test('an offline stall does not arm the buffering watchdog', () => {
  const { state, timers } = playerState();
  state.connectionLost = true;
  state.handleStartupBuffering({ type: 'waiting' });
  assert.equal(state.buffering, true);
  assert.equal(timers.size, 0);
  state.connectionLost = false;
  state.handleStartupBuffering({ type: 'online' });
  assert.equal(timers.size, 1);
});

test('deep archive preparation keeps the browser watchdog off until HLS segments are ready', () => {
  for (const settled of [false, true]) {
    const { state, timers } = playerState();
    state.playback.hlsUrl = '/hls';
    state.playbackSettled = settled;
    state.setupProgress = { completed: 1 };
    state.handleStartupBuffering({ type: 'waiting' });
    assert.equal(timers.size, 0, 'archive extraction still owns the preparation deadline');
    state.updateSetupProgress({ completed: 2 });
    assert.equal(timers.size, 1, 'the watchdog starts when the first segment is ready');
    for (const callback of timers.values()) callback();
    assert.equal(state.interruptions, 1);
  }
});

test('canplay after established playback does not undo pause', async () => {
  const { state } = playerState();
  state.player.paused = true;
  state.handlePause();
  await state.attemptAutomaticPlayback();
  assert.equal(state.plays, 0);
});

test('initial autoplay and recovery from a real playback stall still work', async () => {
  const { state, timers } = playerState();
  state.handleStartupBuffering({ type: 'waiting' });
  for (const callback of timers.values()) callback();
  assert.equal(state.interruptions, 1);
  state.playbackSettled = false;
  state.player.paused = true;
  await state.attemptAutomaticPlayback();
  assert.equal(state.plays, 1);
});


test('autoplay retries muted once and asks for a click only when the browser still blocks it', async () => {
  for (const allowMuted of [true, false]) {
    const { state } = playerState();
    state.playbackSettled = false;
    const video = state.player;
    const attempts = [];
    video.paused = true;
    video.muted = false;
    video.play = async () => {
      attempts.push(video.muted);
      if (!allowMuted || !video.muted) throw new DOMException('Autoplay denied', 'NotAllowedError');
      video.paused = false;
    };
    await Promise.all([state.attemptAutomaticPlayback(), state.attemptAutomaticPlayback()]);
    assert.deepEqual(attempts, [false, true]);
    assert.equal(video.paused, !allowMuted);
    assert.equal(video.muted, allowMuted);
    assert.equal(state.playbackNeedsAction, !allowMuted);
  }
});

test('server fallback leaves stale ready playback and follows download progress', async () => {
  const { state } = playerState();
  state.playback.id = 'job';
  state.playbackRequests = { isCurrent: () => true };
  state.api = { get: async () => ({ id: 'job', status: 'downloading', message: 'Downloading archive', diagnostics: {} }) };
  state.currentPlaybackPosition = () => 318;
  state.recoveryPosition = 0;
  state.resumePlayback = false;
  state.diagnosticPollTimer = null;
  const polls = [];
  state.poll = (...args) => polls.push(args);
  await state.refreshDiagnostics('job', 1);
  assert.equal(state.playback.status, 'downloading');
  assert.equal(state.recoveryPosition, 318);
  assert.equal(state.continuePlaybackOnReady, true, 'server-side fallback must retain autoplay intent');
  assert.deepEqual(polls, [['job', 1, 0]]);
});

test('status polling leaves buffered video playing while its replacement is preparing', async () => {
  const { state, timers } = playerState();
  state.playback.id = 'job';
  state.pendingBufferedRecovery = { start: 129 };
  state.playbackRequests = { isCurrent: () => true };
  state.api = { get: async () => ({ id: 'job', status: 'selecting', message: 'Checking another release' }) };
  state.poll = () => assert.fail('Preparation must not take over the active buffered player');
  await state.refreshDiagnostics('job', 1);
  assert.equal(state.playback.status, 'ready');
  assert.equal(timers.size, 1);
});


test('a transient status failure schedules another check for the same job', async () => {
  const { state, timers } = playerState();
  state.playback.id = 'job';
  state.playbackRequests = { isCurrent: () => true };
  state.api = { get: async () => { throw new Error('Temporary connection loss'); } };
  await state.refreshDiagnostics('job', 1);
  assert.equal(timers.size, 1);
  assert.equal(state.playback.status, 'ready', 'keep the established player');
});

test('stationary timeupdate does not cancel the buffering watchdog; advancing time does', () => {
  const {state,timers}=playerState(); let position=111;
  Object.assign(state, {currentPlaybackPosition:()=>position, updateBufferedRanges(){}, restorePlaybackProgress(){}, monitorAudioPlayback(){}, shouldShowUpNext:()=>false, autoPlayNext:false, nextMedia:null, sampleForEndCredits(){}, prepareNextEpisode(){}, playerPosition:0, playerDuration:0, currentMedia:{}, currentPlaybackRequestToken:1});
  state.handleStartupBuffering({type:'waiting'});
  state.handleTimeUpdate();
  assert.equal(timers.size,1);
  position=112; state.handleTimeUpdate();
  assert.equal(timers.size,0);
});
test('repeated waiting events do not postpone recovery and cached conversion has a watchdog', () => {
  const {state,timers}=playerState(); state.playback.mode='cached-convert';
  state.handleStartupBuffering({type:'waiting'}); const id=state.interruptionTimer;
  state.handleStartupBuffering({type:'waiting'});
  assert.equal(state.interruptionTimer,id); assert.equal(timers.size,1);
  for (const callback of timers.values()) callback();
  assert.equal(state.interruptions,1);
});

test('a downloaded copy that stops advancing gets a buffering watchdog', () => {
  const { state, timers } = playerState();
  state.playback.mode = 'cached';
  state.handleStartupBuffering({ type: 'waiting' });
  assert.equal(timers.size, 1);
  for (const callback of timers.values()) callback();
  assert.equal(state.interruptions, 1);
});


test('real waiting and pause handlers persist sustained buffering independently of recovery', () => {
  const { state } = playerState(); const sent = []; let timer, at = 0;
  state.bufferingReports = createBufferingReporter({
    capture: () => ({ jobId: 'silo', source: 'silo:0', snapshot: { position: 111 }, samples: [{ position: 110 }] }),
    send: value => sent.push(value), now: () => at,
    schedule: callback => { timer = callback; return 1; }, cancel() {}
  });
  state.handleStartupBuffering({ type: 'waiting' });
  at = 3000; timer();
  assert.equal(sent[0].incident.outcome, 'buffering');
  assert.equal(sent[0].incident.trigger, 'waiting');
  state.player.paused = true; at = 5000; state.handlePause();
  assert.equal(sent[1].incident.outcome, 'paused');
  assert.equal(sent[1].incident.durationMs, 5000);
  assert.equal(state.interruptions, 0, 'diagnostic persistence must not invoke recovery');
});
