import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createBoxSplitter, createRecorder, repairRecordings, startsWithKeyframe } from '../src/main/stream/recorder';
import { resolveBinary, tidyMp4 } from '../src/main/stream/ffmpeg';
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
