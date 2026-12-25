import test from 'node:test';
import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import WebSocket from 'ws';
import { buildRtspUrl, PROBE_PATHS, probePath } from '../src/main/stream/rtsp';
import { buildFfmpegArgs, startFfmpeg, classifyStderr } from '../src/main/stream/ffmpeg';
import { createStreamServer } from '../src/main/stream/server';
import { createStreamController } from '../src/main/stream/controller';

function fakeSpawn() {
  const calls = [];
  const spawn = (cmd, args) => {
    const child: any = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.kill = (sig) => {
      child.killed = true;
      child.sig = sig;
      setImmediate(() => child.emit('exit', null, sig || 'SIGTERM'));
      return true;
    };
    calls.push({ cmd, args, child });
    return child;
  };
  return { spawn, calls };
}

test('buildRtspUrl with no creds is rtsp://ip:554/11', () => {
  assert.strictEqual(buildRtspUrl({ ip: '10.0.0.7' }), 'rtsp://10.0.0.7:554/11');
});

test('buildRtspUrl percent-encodes @ and : in password', () => {
  const url = buildRtspUrl({ ip: '10.0.0.7', path: '/12', user: 'ad:min', pass: 'p@ss:w/rd' });
  assert.strictEqual(url, 'rtsp://ad%3Amin:p%40ss%3Aw%2Frd@10.0.0.7:554/12');
});

test('PROBE_PATHS matches the Global Constraints list', () => {
  assert.deepStrictEqual(PROBE_PATHS, ['11', '12', 'onvif1', 'onvif2', 'live/ch0', 'stream1', 'h264', 'Streaming/Channels/101']);
});

test('buildFfmpegArgs contains -rtsp_transport tcp and -fflags nobuffer and ends with pipe:1', () => {
  const args = buildFfmpegArgs('rtsp://10.0.0.7:554/11');
  const i = args.indexOf('-rtsp_transport');
  assert.strictEqual(args[i + 1], 'tcp');
  assert.strictEqual(args[args.indexOf('-fflags') + 1], 'nobuffer');
  assert.strictEqual(args[args.indexOf('-flags') + 1], 'low_delay');
  assert.strictEqual(args[args.length - 1], 'pipe:1');
  assert.strictEqual(args[args.indexOf('-i') + 1], 'rtsp://10.0.0.7:554/11');
});

test('buildFfmpegArgs copies h264 and converts the sound to AAC', () => {
  const args = buildFfmpegArgs('rtsp://x/11', { codec: 'h264' });
  assert.strictEqual(args[args.indexOf('-c:v') + 1], 'copy');
  assert.ok(!args.includes('-an'));
  assert.strictEqual(args[args.indexOf('-c:a') + 1], 'aac');
  assert.ok(args.join(' ').includes('frag_keyframe+empty_moov+default_base_moof'));
});

test('buildFfmpegArgs transcodes hevc to h264 instead of copying', () => {
  const args = buildFfmpegArgs('rtsp://x/11', { codec: 'hevc' });
  assert.strictEqual(args[args.indexOf('-c:v') + 1], 'libx264');
  assert.ok(args.includes('ultrafast') && args.includes('zerolatency'));
  assert.ok(!args.includes('copy'));
  assert.strictEqual(args[args.length - 1], 'pipe:1');
});

test('buildFfmpegArgs sends small pieces often so video is not bursty', () => {
  for (const codec of ['h264', 'hevc']) {
    const args = buildFfmpegArgs('rtsp://x/11', { codec });
    assert.strictEqual(args[args.indexOf('-frag_duration') + 1], '50000');
    assert.strictEqual(args[args.indexOf('-flush_packets') + 1], '1');
  }
  assert.strictEqual(buildFfmpegArgs('rtsp://x/11', { codec: 'hevc' })[buildFfmpegArgs('rtsp://x/11', { codec: 'hevc' }).indexOf('-g') + 1], '10');
});

test('buildFfmpegArgs transcodes when codec is unknown', () => {
  assert.strictEqual(buildFfmpegArgs('rtsp://x/11', {}).includes('copy'), false);
});

test('probePath returns first path whose runProbe is true', async () => {
  const tried = [];
  const p = await probePath('10.0.0.7', { runProbe: async (url) => { tried.push(url); return url.endsWith('/onvif1'); } });
  assert.strictEqual(p, 'onvif1');
  assert.deepStrictEqual(tried.map((u) => u.split('/').pop()), ['11', '12', 'onvif1']);
});

test('probePath returns null when none work', async () => {
  assert.strictEqual(await probePath('10.0.0.7', { runProbe: async () => false }), null);
});

test('ffmpeg spawn error (ENOENT) is reported via onExit with a message, not thrown', async () => {
  const spawn = () => {
    const child: any = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
    setImmediate(() => child.emit('error', Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' })));
    return child;
  };
  const exit = await new Promise<any>((resolve) => startFfmpeg('rtsp://x/11', { spawn: spawn as any, onData() {}, onExit: resolve }));
  assert.match(exit.message, /ffmpeg/i);
  assert.strictEqual(exit.missing, true);
});

test('synchronous spawn throw is reported via onExit', async () => {
  const exit = await new Promise<any>((resolve) => startFfmpeg('rtsp://x/11', { spawn: () => { throw new Error('nope'); }, onData() {}, onExit: resolve }));
  assert.match(exit.message, /nope/);
});

test('401 stderr text maps to status "auth-required"', async () => {
  assert.strictEqual(classifyStderr('method DESCRIBE failed: 401 Unauthorized'), 'auth-required');
  assert.strictEqual(classifyStderr('method DESCRIBE failed: 404 Not Found'), 'not-found');
  assert.strictEqual(classifyStderr('whatever'), null);
  const { spawn, calls } = fakeSpawn();
  const exit = new Promise<any>((resolve) => startFfmpeg('rtsp://x/11', { spawn: spawn as any, onData() {}, onExit: resolve }));
  calls[0].child.stderr.write('[rtsp @ 0x1] method DESCRIBE failed: 401 Unauthorized\n');
  await new Promise((r) => setImmediate(r));
  calls[0].child.emit('exit', 1, null);
  assert.strictEqual((await exit).reason, 'auth-required');
});

test('stderr in messages has credentials redacted', async () => {
  const { spawn, calls } = fakeSpawn();
  const exit = new Promise<any>((resolve) => startFfmpeg('rtsp://u:secret@x/11', { spawn: spawn as any, onData() {}, onExit: resolve }));
  calls[0].child.stderr.write('Error opening rtsp://u:secret@x/11 : Connection refused\n');
  await new Promise((r) => setImmediate(r));
  calls[0].child.emit('exit', 1, null);
  assert.ok(!(await exit).message.includes('secret'));
});

test('video still in the pipe when ffmpeg exits is delivered before the exit is reported', async () => {
  const { spawn, calls } = fakeSpawn();
  const order: string[] = [];
  const done = new Promise<void>((resolve) => startFfmpeg('rtsp://x/11', { spawn: spawn as any, onData: (c) => order.push(String(c)), onExit: () => { order.push('exit'); resolve(); } }));
  calls[0].child.emit('exit', 0, null);
  setTimeout(() => calls[0].child.stdout.end('tail'), 10);
  await done;
  assert.deepStrictEqual(order, ['tail', 'exit']);
});

test('stop kills the child and does not report an exit', async () => {
  const { spawn, calls } = fakeSpawn();
  let exits = 0;
  const h = startFfmpeg('rtsp://x/11', { spawn: spawn as any, onData() {}, onExit: () => exits++ });
  h.stop();
  h.stop();
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(calls[0].child.killed, true);
  assert.strictEqual(exits, 0);
});

test('server.stop kills ffmpeg and is safe to call twice', async () => {
  let stops = 0;
  const server = createStreamServer({ startFfmpeg: () => ({ stop: () => stops++ }) });
  const { port, token } = await server.start('rtsp://x/11');
  assert.ok(port > 0 && token);
  server.stop();
  server.stop();
  assert.strictEqual(stops, 1);
});

test('server forwards chunks (including ones produced before the client connected) and rejects bad tokens', async () => {
  let cb;
  const server = createStreamServer({ startFfmpeg: (url, o) => { cb = o; return { stop() {} }; } });
  const { port, token } = await server.start('rtsp://x/11');
  cb.onData(Buffer.from('init'));
  const bad = new WebSocket(`ws://127.0.0.1:${port}/?t=wrong`);
  await new Promise((resolve) => { bad.on('error', resolve); bad.on('close', resolve); });
  const ws = new WebSocket(`ws://127.0.0.1:${port}/?t=${token}`);
  const got = [];
  ws.on('message', (d: any) => got.push(Buffer.from(d).toString()));
  await new Promise((r) => ws.on('open', r));
  cb.onData(Buffer.from('more'));
  await new Promise((r) => setTimeout(r, 50));
  assert.deepStrictEqual(got, ['init', 'more']);
  ws.close();
  server.stop();
});

test('server reports ffmpeg exit through onExit', async () => {
  let cb;
  const seen = [];
  const server = createStreamServer({ startFfmpeg: (url, o) => { cb = o; return { stop() {} }; }, onExit: (e) => seen.push(e) });
  await server.start('rtsp://x/11');
  cb.onExit({ message: 'bye' });
  assert.deepStrictEqual(seen, [{ message: 'bye' }]);
  server.stop();
});

function fakeServer() {
  const s: any = { starts: [], stops: 0, onExit: null, onData: null };
  s.server = {
    start: async (url, opts?) => { s.starts.push(url); (s.opts ||= []).push(opts); return { port: 1000 + s.starts.length, token: 't' }; },
    stop: () => { s.stops++; },
  };
  return s;
}

test('controller: 401 emits auth-required and does not retry', async () => {
  const fs_ = fakeServer();
  const events = [];
  const c = createStreamController({
    makeServer: (hooks) => { Object.assign(fs_, hooks); return fs_.server; },
    send: (e) => events.push(e),
    getCredentials: () => null,
    sleep: async () => {},
    discover: async () => ({ cameras: [] }),
  });
  await c.start({ ip: '10.0.0.7' });
  fs_.onExit({ reason: 'auth-required', message: '401' });
  assert.strictEqual(events.at(-1).state, 'auth-required');
  assert.strictEqual(fs_.starts.length, 1);
});

test('controller: unexpected exit -> reconnecting, retries up to 3 times then errors', async () => {
  const fs_ = fakeServer();
  const events = [];
  let discovers = 0;
  const c = createStreamController({
    makeServer: (hooks) => { Object.assign(fs_, hooks); return fs_.server; },
    send: (e) => events.push(e),
    getCredentials: () => null,
    sleep: async () => {},
    discover: async () => { discovers++; return { cameras: [] }; },
  });
  await c.start({ ip: '10.0.0.7' });
  for (let i = 0; i < 4; i++) {
    fs_.onExit({ message: 'dropped' });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
  }
  assert.strictEqual(fs_.starts.length, 4); // initial + 3 retries
  assert.strictEqual(discovers, 1);
  assert.ok(events.some((e) => e.state === 'reconnecting'));
  assert.strictEqual(events.at(-1).state, 'error');
});

test('controller: ambiguous discovery never switches ip; single new camera does', async () => {
  for (const [cams, expected] of [
    [[{ ip: '10.0.0.8' }, { ip: '10.0.0.9' }], '10.0.0.7'],
    [[{ ip: '10.0.0.8' }], '10.0.0.8'],
  ]) {
    const fs_ = fakeServer();
    const saved: any = {};
    const c = createStreamController({
      makeServer: (hooks) => { Object.assign(fs_, hooks); return fs_.server; },
      send() {},
      getCredentials: () => null,
      saveIp: (ip) => { saved.ip = ip; },
      sleep: async () => {},
      discover: async () => ({ cameras: cams as any }),
    });
    await c.start({ ip: '10.0.0.7' });
    fs_.onExit({ message: 'dropped' });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.ok(fs_.starts[1].includes(expected), `${fs_.starts[1]} should include ${expected}`);
  }
});

test('controller: stop stops the server and suppresses retries', async () => {
  const fs_ = fakeServer();
  const c = createStreamController({
    makeServer: (hooks) => { Object.assign(fs_, hooks); return fs_.server; },
    send() {}, getCredentials: () => null, sleep: async () => {}, discover: async () => ({ cameras: [] }),
  });
  await c.start({ ip: '10.0.0.7' });
  c.stop();
  fs_.onExit({ message: 'late' });
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(fs_.starts.length, 1);
  assert.ok(fs_.stops >= 1);
});

test('controller: rejects a non-IPv4 ip', async () => {
  const events = [];
  const c = createStreamController({ makeServer: () => { throw new Error('should not start'); }, send: (e) => events.push(e), getCredentials: () => null });
  await c.start({ ip: 'x -i /etc/passwd' });
  assert.match(events.at(-1).state, /^error/);
});

import { pickEncoder, detectEncoder } from '../src/main/stream/ffmpeg';

const LISTING = (names: string[]) => ` Encoders:\n V..... = Video\n ------\n${names.map((n) => ` V....D ${n.padEnd(20)} some description (codec h264)`).join('\n')}\n A....D aac                  AAC\n`;

test('pickEncoder prefers libx264 and otherwise takes what this ffmpeg has', () => {
  assert.strictEqual(pickEncoder(LISTING(['h264_mf', 'libx264'])), 'libx264');
  assert.strictEqual(pickEncoder(LISTING(['mpeg4', 'h264_mf'])), 'h264_mf');
  assert.strictEqual(pickEncoder(LISTING(['h264_videotoolbox', 'h264_mf'])), 'h264_videotoolbox');
  assert.strictEqual(pickEncoder(LISTING(['mpeg4', 'libx265'])), null);
  assert.strictEqual(pickEncoder(''), null);
});

test('buildFfmpegArgs uses the chosen encoder and keeps the same output settings', () => {
  const a = buildFfmpegArgs('rtsp://x/11', { codec: 'hevc', encoder: 'h264_mf' });
  assert.strictEqual(a[a.indexOf('-c:v') + 1], 'h264_mf');
  assert.ok(!a.includes('libx264') && !a.includes('-tune'), 'x264-only options are not sent to another encoder');
  assert.strictEqual(a[a.indexOf('-g') + 1], '10');
  assert.strictEqual(a.at(-1), 'pipe:1');
  const copy = buildFfmpegArgs('rtsp://x/11', { codec: 'h264', encoder: 'h264_mf' });
  assert.strictEqual(copy[copy.indexOf('-c:v') + 1], 'copy');
});

test('startFfmpeg says so plainly when conversion is needed but no encoder exists', async () => {
  const exits: { message: string }[] = [];
  let spawned = false;
  startFfmpeg('rtsp://x/11', { codec: 'hevc', encoder: null, spawn: (() => { spawned = true; throw new Error('no'); }) as any, onExit: (i) => exits.push(i) });
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(spawned, false);
  assert.match(exits[0].message, /no H\.264 encoder/);
  exits.length = 0;
  startFfmpeg('rtsp://x/11', { codec: 'h264', encoder: null, spawn: (() => { spawned = true; throw new Error('x'); }) as any, onExit: () => {} });
  assert.strictEqual(spawned, true, 'copying needs no encoder');
});

// Real stderr from Fedora's ffmpeg-free: it has no HEVC decoder, and lists h264_nvenc on a computer with no NVIDIA card.
const CANNOT_CONVERT = {
  'no HEVC decoder': '[vist#0:0/hevc @ 0x1] Decoding requested, but no decoder found for: hevc\nError opening output file pipe:1.\nError opening output files: Invalid argument\n',
  'encoder will not open': '[h264_nvenc @ 0x1] Cannot load libcuda.so.1\n[vost#0:0/h264_nvenc @ 0x1] [enc:h264_nvenc @ 0x2] Error while opening encoder - maybe incorrect parameters such as bit_rate, rate, width or height.\n[vost#0:0/h264_nvenc @ 0x1] [enc:h264_nvenc @ 0x2] Could not open encoder before EOF\n',
};
for (const [name, stderr] of Object.entries(CANNOT_CONVERT)) {
  test(`startFfmpeg reports "cannot convert" when converting fails (${name}), so the camera gets switched to H.264`, async () => {
    const { spawn, calls } = fakeSpawn();
    const exit = new Promise<any>((resolve) => startFfmpeg('rtsp://x/11', { codec: 'hevc', encoder: 'h264_nvenc', spawn: spawn as any, onData() {}, onExit: resolve }));
    calls[0].child.stderr.write(stderr);
    await new Promise((r) => setImmediate(r));
    calls[0].child.emit('exit', 218, null);
    const info = await exit;
    assert.strictEqual(info.noEncoder, true);
    assert.match(info.message, /cannot convert/);
  });
}

test('startFfmpeg does not call a copy failure "cannot convert"', async () => {
  const { spawn, calls } = fakeSpawn();
  const exit = new Promise<any>((resolve) => startFfmpeg('rtsp://x/11', { codec: 'h264', spawn: spawn as any, onData() {}, onExit: resolve }));
  calls[0].child.stderr.write('Error opening output files: Invalid argument\n');
  await new Promise((r) => setImmediate(r));
  calls[0].child.emit('exit', 1, null);
  assert.ok(!(await exit).noEncoder);
});

test('detectEncoder finds an encoder on this computer', async () => {
  const e = await detectEncoder();
  assert.ok(e === null || typeof e === 'string');
});

const tick = async () => { await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r)); };

test('controller: no encoder -> switches the camera to H.264 once, waits, then tries again', async () => {
  const fs_ = fakeServer();
  const events: any[] = [];
  const slept: number[] = [];
  const asked: string[] = [];
  const c = createStreamController({
    makeServer: (hooks) => { Object.assign(fs_, hooks); return fs_.server; },
    send: (e) => events.push(e),
    sleep: async (ms) => { slept.push(ms); },
    useH264: async (ip) => { asked.push(ip); return 'switched'; },
  });
  await c.start({ ip: '10.0.0.7' });
  fs_.onExit({ noEncoder: true, message: 'no encoder' });
  await tick();
  assert.deepStrictEqual(asked, ['10.0.0.7']);
  assert.ok(slept.includes(5000), 'gives the camera time to restart its video');
  assert.strictEqual(fs_.starts.length, 2);
  assert.ok(events.some((e) => /set to H\.264/.test(e.message ?? '')));
  // still no encoder after that: no endless loop, a clear error
  fs_.onExit({ noEncoder: true, message: 'no encoder' });
  await tick();
  assert.strictEqual(asked.length, 1);
  assert.strictEqual(fs_.starts.length, 2);
  assert.strictEqual(events.at(-1).state, 'error');
});

test('controller: camera already H.264 -> next try copies the video without asking ffprobe', async () => {
  const fs_ = fakeServer();
  const c = createStreamController({
    makeServer: (hooks) => { Object.assign(fs_, hooks); return fs_.server; },
    send: () => {},
    sleep: async () => {},
    useH264: async () => 'already',
  });
  await c.start({ ip: '10.0.0.7' });
  assert.strictEqual(fs_.opts[0], undefined);
  fs_.onExit({ noEncoder: true, message: 'no encoder' });
  await tick();
  assert.deepStrictEqual(fs_.opts[1], { codec: 'h264' });
});

test('controller: if switching the camera fails the error says why and nothing retries', async () => {
  const fs_ = fakeServer();
  const events: any[] = [];
  const c = createStreamController({
    makeServer: (hooks) => { Object.assign(fs_, hooks); return fs_.server; },
    send: (e) => events.push(e),
    sleep: async () => {},
    useH264: async () => { throw new Error('Camera rejected the login (401).'); },
  });
  await c.start({ ip: '10.0.0.7' });
  fs_.onExit({ noEncoder: true, message: 'no encoder' });
  await tick();
  assert.strictEqual(fs_.starts.length, 1);
  assert.strictEqual(events.at(-1).state, 'error');
  assert.match(events.at(-1).message, /no encoder.*401/);
});

test('server: a known codec skips the probe', async () => {
  let probed = 0;
  let got: any;
  const server = createStreamServer({ startFfmpeg: (url, o) => { got = o; return { stop() {} }; }, probeCodec: async () => { probed++; return 'hevc'; } });
  await server.start('rtsp://x/11', { codec: 'h264' });
  assert.strictEqual(probed, 0);
  assert.strictEqual(got.codec, 'h264');
  server.stop();
});
