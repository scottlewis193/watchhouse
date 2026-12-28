import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ffmpegArgs } from '../src/lib/server/streamer.js';

const run = promisify(execFile);

test('standard fallback converts incompatible video to browser-compatible H.264 at its original resolution', { timeout: 15000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'standard-conversion-'));
  try {
    const source = join(root, 'source.mkv'), output = join(root, 'output.mp4');
    await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=1', '-c:v', 'ffv1', source]);
    await run('ffmpeg', ffmpegArgs('transcode', source, output, false, 0, 1, true));
    const { stdout } = await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,pix_fmt,width,height', '-of', 'json', output]);
    assert.deepEqual(JSON.parse(stdout).streams, [{ codec_name: 'h264', width: 320, height: 180, pix_fmt: 'yuv420p' }]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('remux preserves H.264 video packets without another lossy encode', { timeout: 15000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'quality-video-copy-'));
  try {
    const source = join(root, 'source.mkv'), output = join(root, 'output.mp4');
    await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=24:duration=1', '-c:v', 'libx264', source]);
    await run('ffmpeg', ffmpegArgs('remux', source, output, false, 0, 1, true));
    const packets = async path => JSON.parse((await run('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_packets', '-show_data_hash', 'sha256', '-of', 'json', path])).stdout).packets.map(packet => packet.data_hash);
    assert.deepEqual(await packets(output), await packets(source));
  } finally { await rm(root, { recursive: true, force: true }); }
});
