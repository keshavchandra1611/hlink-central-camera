import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createBoxSplitter, createRecorder, repairRecordings, startsWithKeyframe } from '../src/main/stream/recorder';
import { buildFfmpegArgs, resolveBinary, tidyMp4 } from '../src/main/stream/ffmpeg';
import { hasAacSound } from '../src/renderer/lib/player';
import type { RecordingStatus } from '../src/shared/types';

const box = (type: string, ...parts: Buffer[]) => {
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length + 8, 0);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, body]);
};
const u32 = (...n: number[]) => { const b = Buffer.alloc(n.length * 4); n.forEach((v, i) => b.writeUInt32BE(v, i * 4)); return b; };
const INIT = Buffer.concat([box('ftyp', u32(1)), box('moov', u32(2))]);
const frag = (time: number, key: boolean, data = 'x') => Buffer.concat([
  box('moof', box('mfhd', u32(0, 1)), box('traf',
    box('tfhd', u32(0x020020, 1, 0x01010000)),
    box('tfdt', u32(0x01000000, 0, time)),
    box('trun', u32(0x000005, 1, 0, key ? 0x02000000 : 0x01010000)))),
  box('mdat', Buffer.from(data)),
]);

function setup(t: { after(fn: () => void): void }, tidy: (a: string, b: string) => Promise<boolean> = async () => false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const seen: RecordingStatus[] = [];
  const rec = createRecorder({ dir: path.join(dir, 'out'), send: (s) => seen.push(s), tidy });
  const files = () => (fs.existsSync(path.join(dir, 'out')) ? fs.readdirSync(path.join(dir, 'out')).sort() : []);
  const read = (f: string) => fs.readFileSync(path.join(dir, 'out', f));
  return { dir, rec, seen, files, read };
}

test('the splitter rebuilds whole boxes from pieces cut anywhere', () => {
  const all = Buffer.concat([INIT, frag(0, true)]);
  for (const size of [1, 7, 1000]) {
    const types: string[] = [];
    const out: Buffer[] = [];
    const feed = createBoxSplitter((type, b) => { types.push(type); out.push(b); });
    for (let i = 0; i < all.length; i += size) feed(all.subarray(i, i + size));
    assert.deepStrictEqual(types, ['ftyp', 'moov', 'moof', 'mdat']);
    assert.ok(Buffer.concat(out).equals(all));
  }
});

test('startsWithKeyframe reads the flags of the first sample', () => {
  assert.strictEqual(startsWithKeyframe(frag(0, true)), true);
  assert.strictEqual(startsWithKeyframe(frag(0, false)), false);
});

test('a recording started midway begins at the next keyframe and at time zero', async (t) => {
  const { rec, files, read, seen } = setup(t);
  rec.newStream();
  rec.push(INIT);
  rec.push(frag(100, true, 'old'));
  rec.start();
  rec.push(frag(200, false, 'skipped'));
  rec.push(frag(300, true, 'one'));
  rec.push(frag(400, false, 'two'));
  await rec.stop();
  rec.push(frag(500, true, 'after'));
  assert.strictEqual(files().length, 1);
  assert.match(files()[0], /^camera-\d{4}(-\d\d){5}\.mp4$/);
  assert.ok(read(files()[0]).equals(Buffer.concat([INIT, frag(0, true, 'one'), frag(100, false, 'two')])));
  assert.strictEqual(seen.at(-1)!.recording, false);
  assert.strictEqual(seen.at(-1)!.file, files()[0]);
});

test('the pieces passed on to live view are not changed by recording', async (t) => {
  const { rec } = setup(t);
  rec.newStream();
  rec.push(INIT);
  rec.start();
  const piece = frag(300, true);
  const before = Buffer.from(piece);
  rec.push(piece);
  await rec.stop();
  assert.ok(piece.equals(before));
});

test('a dropped connection keeps the first file and continues in a second one', async (t) => {
  const { rec, files, seen } = setup(t);
  rec.newStream(); rec.push(INIT); rec.start(); rec.push(frag(0, true, 'a'));
  rec.endStream();
  assert.strictEqual(seen.at(-1)!.recording, true);
  rec.newStream(); rec.push(INIT); rec.push(frag(0, true, 'b'));
  await rec.stop();
  assert.strictEqual(files().length, 2); // same second: neither overwrote the other
});

test('a file that cannot be written ends the recording with a message and does not throw', async (t) => {
  const { rec, dir, seen } = setup(t);
  fs.writeFileSync(path.join(dir, 'out'), 'a file where the folder should be');
  rec.newStream(); rec.push(INIT); rec.start();
  rec.push(frag(0, true));
  await rec.stop();
  assert.ok(seen.some((s) => !s.recording && /could not/i.test(s.error ?? '')));
});

test('the write error stays visible after the part that was written is saved', async (t) => {
  const { rec, files, seen } = setup(t);
  rec.newStream(); rec.push(INIT); rec.start(); rec.push(frag(0, true, 'kept'));
  rec.push(frag(50, false, 'x'.repeat(65 * 1024 * 1024))); // more than the disk can take at once
  rec.push(frag(100, false, 'next'));
  await rec.stop();
  assert.strictEqual(files().length, 1);
  assert.strictEqual(seen.at(-1)!.file, files()[0]);
  assert.match(seen.at(-1)!.error ?? '', /could not write/i);
});

test('stopping before any picture arrived says nothing was recorded', async (t) => {
  const { rec, files, seen } = setup(t);
  rec.newStream(); rec.push(INIT); rec.start();
  await rec.stop();
  assert.deepStrictEqual(files(), []);
  assert.match(seen.at(-1)!.error ?? '', /nothing was recorded/i);
});

test('record without live video is refused', (t) => {
  const { rec, seen } = setup(t);
  rec.start();
  assert.strictEqual(seen.at(-1)!.recording, false);
  assert.match(seen.at(-1)!.error ?? '', /live video/i);
});

test('a tidied copy that is too short is thrown away and the original kept', async (t) => {
  const { rec, files, read } = setup(t, async (_src, dst) => { fs.writeFileSync(dst, 'x'); return true; });
  rec.newStream(); rec.push(INIT); rec.start(); rec.push(frag(0, true, 'long enough'));
  await rec.stop();
  assert.strictEqual(files().length, 1);
  assert.ok(read(files()[0]).includes('long enough'));
});

test('when the connection is lost the newest piece, which may hold half a picture, is left out', async (t) => {
  const { rec, files, read } = setup(t);
  rec.newStream(); rec.push(INIT); rec.start();
  rec.push(frag(0, true, 'whole')); rec.push(frag(50, false, 'half'));
  rec.endStream(true);
  await rec.stop();
  assert.ok(read(files()[0]).equals(Buffer.concat([INIT, frag(0, true, 'whole')])));
});

test('a connection lost before one whole piece arrived leaves no empty file behind', async (t) => {
  const { rec, files } = setup(t);
  rec.newStream(); rec.push(INIT); rec.start(); rec.push(frag(0, true, 'half'));
  rec.endStream(true);
  await rec.stop();
  assert.deepStrictEqual(files(), []);
});

test('after a crash: the cut-off end is removed, the file tidied, finished files and leftovers handled', async (t) => {
  const { dir } = setup(t);
  const whole = Buffer.concat([INIT, frag(0, true, 'one'), frag(50, false, 'two')]);
  const finished = Buffer.concat([INIT, box('mdat', Buffer.from('finished'))]);
  const put = (f: string, b: Buffer) => fs.writeFileSync(path.join(dir, f), b);
  put('camera-2026-01-01-00-00-01.mp4', Buffer.concat([whole, frag(100, false, 'three').subarray(0, 60)]));
  put('camera-2026-01-01-00-00-02.mp4', finished);
  put('camera-2026-01-01-00-00-03.mp4', INIT.subarray(0, 14)); // nothing in it yet
  put('camera-2026-01-01-00-00-01.mp4.99.tmp', Buffer.from('half a copy'));
  put('holiday.mp4', whole); // not ours
  const tidied: string[] = [];
  await repairRecordings(dir, async (src) => { tidied.push(path.basename(src)); return false; }, 10);
  assert.ok(fs.readFileSync(path.join(dir, 'camera-2026-01-01-00-00-01.mp4')).equals(whole));
  assert.ok(fs.readFileSync(path.join(dir, 'camera-2026-01-01-00-00-02.mp4')).equals(finished));
  assert.deepStrictEqual(tidied, ['camera-2026-01-01-00-00-01.mp4']);
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['camera-2026-01-01-00-00-01.mp4', 'camera-2026-01-01-00-00-02.mp4', 'holiday.mp4']);
});

test('repair leaves a file alone that is still being written', async (t) => {
  const { dir } = setup(t);
  const f = path.join(dir, 'camera-2026-01-01-00-00-01.mp4');
  fs.writeFileSync(f, Buffer.concat([INIT, frag(0, true), Buffer.from('par')]));
  const job = repairRecordings(dir, async () => false, 60);
  setTimeout(() => fs.appendFileSync(f, 'tial'), 20);
  await job;
  assert.ok(fs.readFileSync(f).toString('latin1').endsWith('partial'));
});

test('repair without a recordings folder does nothing', async () => {
  await repairRecordings(path.join(os.tmpdir(), 'no-such-folder-here'), async () => true, 1);
});

// A stream with picture (track 1, 1000 ticks a second) and sound (track 2, 48000 ticks a second).
const trak = (id: number, timescale: number, kind: string) => box('trak',
  box('tkhd', u32(0, 0, 0, id)),
  box('mdia', box('mdhd', u32(0, 0, 0, timescale)), box('hdlr', u32(0, 0), Buffer.from(kind, 'latin1'))));
const AV_INIT = Buffer.concat([box('ftyp', u32(1)), box('moov', trak(1, 1000, 'vide'), trak(2, 48000, 'soun'))]);
const traf = (id: number, time: number, key: boolean) => box('traf',
  box('tfhd', u32(0x020000, id)),
  box('tfdt', u32(0x01000000, 0, time)),
  box('trun', u32(0x000005, 1, 0, key ? 0x02000000 : 0x01010000)));
const avFrag = (tracks: Array<[id: number, time: number, key?: boolean]>, data = 'x') => Buffer.concat([
  box('moof', box('mfhd', u32(0, 1)), ...tracks.map(([id, time, key]) => traf(id, time, key ?? true))),
  box('mdat', Buffer.from(data)),
]);

test('with sound: starts at a picture keyframe, and picture and sound are shifted by the same amount', async (t) => {
  const { rec, files, read } = setup(t);
  rec.newStream(); rec.push(AV_INIT); rec.start();
  rec.push(avFrag([[2, 96000]], 'sound only'));                // sound alone cannot start a video
  rec.push(avFrag([[2, 144000], [1, 3020, false]], 'no key')); // picture, but not a keyframe (the sound flags must not count)
  rec.push(avFrag([[1, 5000, true], [2, 239040]], 'start'));   // picture at 5.000 s, sound at 4.980 s
  rec.push(avFrag([[2, 242112]], 'more sound'));
  rec.push(avFrag([[1, 5050, false], [2, 245184]], 'next'));
  rec.push(avFrag([[2, 248256]], 'held back'));
  await rec.stop();
  assert.ok(read(files()[0]).equals(Buffer.concat([
    AV_INIT,
    avFrag([[1, 20, true], [2, 0]], 'start'), // the sound began 20 ms before the picture, and still does
    avFrag([[2, 3072]], 'more sound'),
    avFrag([[1, 70, false], [2, 6144]], 'next'),
    avFrag([[2, 9216]], 'held back'),
  ])));
});

test('with sound: a sound track that only begins later is lined up with the picture', async (t) => {
  const { rec, files, read } = setup(t);
  rec.newStream(); rec.push(AV_INIT); rec.start();
  rec.push(avFrag([[1, 5000, true]]));
  rec.push(avFrag([[1, 5050, false], [2, 242400]])); // 5.050 s
  await rec.stop();
  assert.ok(read(files()[0]).equals(Buffer.concat([AV_INIT, avFrag([[1, 0, true]]), avFrag([[1, 50, false], [2, 2400]])])));
});

const ffmpeg = resolveBinary('ffmpeg');
const hasFfmpeg = spawnSync(ffmpeg, ['-version']).status === 0;
test('real ffmpeg video recorded midway becomes a normal MP4 of the right length', { skip: !hasFfmpeg }, async (t) => {
  const { rec, dir, files } = setup(t, tidyMp4);
  // Same output settings as the live view. Keyframe every second, 6 seconds.
  const r = spawnSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=10:duration=6', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-bf', '0', '-g', '10',
    '-an', '-frag_duration', '50000', '-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', 'pipe:1'], { maxBuffer: 1 << 28 });
  if (r.status !== 0) { t.skip('this ffmpeg has no libx264'); return; }
  const pieces: Buffer[] = [];
  createBoxSplitter((_type, b) => pieces.push(b))(r.stdout);
  rec.newStream();
  const mid = Math.floor(pieces.length / 2);
  pieces.slice(0, mid).forEach((p) => rec.push(p));
  rec.start();
  pieces.slice(mid).forEach((p) => rec.push(p));
  await rec.stop();
  assert.strictEqual(files().length, 1);
  const file = path.join(dir, 'out', files()[0]);
  const types: string[] = [];
  createBoxSplitter((type) => types.push(type))(fs.readFileSync(file));
  assert.ok(types.includes('moov') && !types.includes('moof'), types.join());
  const info = spawnSync(resolveBinary('ffprobe'), ['-v', 'error', '-show_entries', 'format=start_time,duration', '-of', 'json', file]);
  const { start_time, duration } = JSON.parse(info.stdout.toString()).format;
  assert.ok(Math.abs(Number(start_time)) < 0.1, start_time);
  assert.ok(Number(duration) > 1.9 && Number(duration) < 3.2, duration);
  assert.strictEqual(spawnSync(ffmpeg, ['-v', 'error', '-i', file, '-f', 'null', '-']).stderr.toString(), '');
});

test('real ffmpeg video with sound, recorded midway, keeps both and keeps them together', { skip: !hasFfmpeg }, async (t) => {
  const { rec, dir, files } = setup(t, tidyMp4);
  // The output part of the arguments the app really uses, fed from a test picture and a test tone.
  const out = buildFfmpegArgs('x', { codec: 'hevc' });
  const r = spawnSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=10:duration=6', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=8000:duration=6',
    ...out.slice(out.indexOf('x') + 1)], { maxBuffer: 1 << 28 });
  if (r.status !== 0) { t.skip(`this ffmpeg cannot make the test video: ${r.stderr}`); return; }
  const pieces: Buffer[] = [];
  createBoxSplitter((_type, b) => pieces.push(b))(r.stdout);
  rec.newStream();
  const mid = Math.floor(pieces.length / 2);
  pieces.slice(0, mid).forEach((p) => rec.push(p));
  rec.start();
  pieces.slice(mid).forEach((p) => rec.push(p));
  await rec.stop();
  const file = path.join(dir, 'out', files()[0]);
  const info = spawnSync(resolveBinary('ffprobe'), ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,start_time,duration', '-of', 'json', file]);
  const streams = JSON.parse(info.stdout.toString()).streams as Array<{ codec_type: string; codec_name: string; start_time: string; duration: string }>;
  const video = streams.find((x) => x.codec_type === 'video')!;
  const audio = streams.find((x) => x.codec_type === 'audio')!;
  assert.strictEqual(video.codec_name, 'h264');
  assert.strictEqual(audio.codec_name, 'aac');
  for (const x of [video, audio]) {
    assert.ok(Number(x.start_time) >= 0 && Number(x.start_time) < 0.15, `${x.codec_type} starts at ${x.start_time}`);
    assert.ok(Number(x.duration) > 1.8 && Number(x.duration) < 3.3, `${x.codec_type} lasts ${x.duration}`);
  }
  const end = (x: typeof video) => Number(x.start_time) + Number(x.duration);
  assert.ok(Math.abs(end(video) - end(audio)) < 0.2, `picture ends at ${end(video)}, sound at ${end(audio)}`);
  assert.strictEqual(spawnSync(ffmpeg, ['-v', 'error', '-i', file, '-f', 'null', '-']).stderr.toString(), '');
});

test('the live player is told about the sound, and only when there is some', () => {
  const make = (audio: string[]) => spawnSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=10:duration=1', ...audio,
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', 'pipe:1'], { maxBuffer: 1 << 26 });
  const withSound = make(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=8000:duration=1']);
  const silent = make([]); // a camera with no microphone: the same arguments must still work
  if (!hasFfmpeg || withSound.status !== 0) return;
  assert.strictEqual(silent.status, 0, String(silent.stderr));
  assert.strictEqual(hasAacSound(withSound.stdout), true);
  assert.strictEqual(hasAacSound(silent.stdout), false);
});

// Pieces laid out the way ffmpeg writes them: each track says where its bytes are in the mdat and how long each sample is.
function realFrag(tracks: Array<{ id: number; time: number; key?: boolean; data: string }>): Buffer {
  const build = (offsets: number[]) => box('moof', box('mfhd', u32(0, 1)), ...tracks.map((t, i) => box('traf',
    box('tfhd', u32(0x020000, t.id)),
    box('tfdt', u32(0x01000000, 0, t.time)),
    box('trun', u32(0x000205, 1, offsets[i], t.key === false ? 0x01010000 : 0x02000000, t.data.length)))));
  const moofSize = build(tracks.map(() => 0)).length;
  let at = moofSize + 8;
  const offsets = tracks.map((t) => { const here = at; at += t.data.length; return here; });
  return Buffer.concat([build(offsets), box('mdat', Buffer.from(tracks.map((t) => t.data).join('')))]);
}

test('sound can be switched off and on while recording: the sound in between is not in the file at all', async (t) => {
  const { rec, files, read, seen } = setup(t);
  rec.newStream(); rec.push(AV_INIT); rec.start();
  rec.push(realFrag([{ id: 2, time: 0, data: 'SOUND-1' }, { id: 1, time: 0, data: 'picture-1' }]));
  rec.setSound(false);
  assert.strictEqual(seen.at(-1)!.sound, false);
  rec.push(realFrag([{ id: 2, time: 2400, data: 'SECRET-2' }, { id: 1, time: 50, key: false, data: 'picture-2' }]));
  rec.push(realFrag([{ id: 2, time: 4800, data: 'SECRET-3' }])); // a piece with only sound
  rec.push(realFrag([{ id: 1, time: 100, key: false, data: 'picture-3' }, { id: 2, time: 7200, data: 'SECRET-4' }]));
  rec.setSound(true);
  rec.push(realFrag([{ id: 2, time: 9600, data: 'SOUND-5' }, { id: 1, time: 150, key: false, data: 'picture-5' }]));
  await rec.stop();
  const got = read(files()[0]);
  assert.ok(!got.includes('SECRET'));
  assert.ok(got.equals(Buffer.concat([
    AV_INIT,
    realFrag([{ id: 2, time: 0, data: 'SOUND-1' }, { id: 1, time: 0, data: 'picture-1' }]),
    realFrag([{ id: 1, time: 50, key: false, data: 'picture-2' }]),
    realFrag([{ id: 1, time: 100, key: false, data: 'picture-3' }]),
    realFrag([{ id: 2, time: 9600, data: 'SOUND-5' }, { id: 1, time: 150, key: false, data: 'picture-5' }]),
  ])));
});

test('a recording can begin with the sound switched off', async (t) => {
  const { rec, files, read } = setup(t);
  rec.setSound(false);
  rec.newStream(); rec.push(AV_INIT); rec.start();
  rec.push(realFrag([{ id: 2, time: 240000, data: 'SECRET' }, { id: 1, time: 5000, data: 'picture' }]));
  await rec.stop();
  assert.ok(read(files()[0]).equals(Buffer.concat([AV_INIT, realFrag([{ id: 1, time: 0, data: 'picture' }])])));
});

test('real ffmpeg video: sound off for the middle part leaves a clean file with a silent middle', { skip: !hasFfmpeg }, async (t) => {
  const { rec, dir, files } = setup(t, tidyMp4);
  const out = buildFfmpegArgs('x', { codec: 'hevc' });
  const r = spawnSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=10:duration=9', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=8000:duration=9',
    ...out.slice(out.indexOf('x') + 1)], { maxBuffer: 1 << 28 });
  if (r.status !== 0) { t.skip(`this ffmpeg cannot make the test video: ${r.stderr}`); return; }
  const pieces: Buffer[] = [];
  createBoxSplitter((_type, b) => pieces.push(b))(r.stdout);
  rec.newStream(); rec.start();
  const third = Math.floor(pieces.length / 3);
  pieces.slice(0, third).forEach((p) => rec.push(p));
  rec.setSound(false);
  pieces.slice(third, 2 * third).forEach((p) => rec.push(p));
  rec.setSound(true);
  pieces.slice(2 * third).forEach((p) => rec.push(p));
  await rec.stop();
  const file = path.join(dir, 'out', files()[0]);
  assert.strictEqual(spawnSync(ffmpeg, ['-v', 'error', '-i', file, '-f', 'null', '-']).stderr.toString(), '');
  const probe = (args: string[]) => spawnSync(resolveBinary('ffprobe'), ['-v', 'error', ...args, file]).stdout.toString();
  const video = JSON.parse(probe(['-select_streams', 'v', '-show_entries', 'stream=duration,nb_frames', '-of', 'json'])).streams[0];
  assert.ok(Number(video.nb_frames) >= 88, `the picture is whole: ${video.nb_frames} frames`);
  // Where there is sound: none between about second 3.5 and second 5.5, sound before and after.
  const times = probe(['-select_streams', 'a', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0']).split('\n').filter(Boolean).map(Number);
  const between = (a: number, b: number) => times.filter((x) => x >= a && x < b).length;
  assert.ok(between(0.5, 2.5) > 50 && between(6.5, 8.5) > 50, `sound before and after: ${between(0.5, 2.5)}, ${between(6.5, 8.5)}`);
  assert.strictEqual(between(3.5, 5.5), 0);
});
