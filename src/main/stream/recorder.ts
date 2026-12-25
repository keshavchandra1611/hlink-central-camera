import fs from 'node:fs';
import path from 'node:path';
import type { RecordingStatus } from '../../shared/types';

// Saves the live view to a file. It uses the same fragmented MP4 pieces the live view gets, so the camera is not asked twice.
// The stream holds the picture and, when the camera has a microphone, its sound.
// The sound can be left out, from any moment on: it is then cut out of each piece before the piece is written.
//
// The file must be playable at every moment, whatever happens:
// - it is written as fragmented MP4: each piece is complete in itself and nothing at the end of the file is needed to play it
// - camera gone: the newest piece may hold half a picture, so it is only written once the next one proves it was whole
// - app crash, power cut, full disk: at most the piece being written is cut off, and repair() removes that
// - the seekable copy is made next to the file and replaces it only when it is complete and on the disk

const MAX_UNWRITTEN_BYTES = 64 * 1024 * 1024;
const SYNC_EVERY_MS = 2000; // at most this much video is lost in a power cut
const RECORDING = /^camera-\d{4}(-\d\d){5}(-\d+)?\.mp4$/;
const LEFTOVER = /^camera-[\d-]+\.mp4\.\d+\.tmp$/;
const HEADER = 8; // every MP4 box starts with a 4-byte size and a 4-byte type

/** Collects pieces cut anywhere and calls onBox with each complete top-level MP4 box (header included). */
export function createBoxSplitter(onBox: (type: string, box: Buffer) => void): (chunk: Buffer) => void {
  let buf: Buffer = Buffer.alloc(0);
  return (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= HEADER) {
      const size = buf.readUInt32BE(0);
      if (size < HEADER) { buf = Buffer.alloc(0); return; } // not MP4 (ffmpeg never writes this)
      if (buf.length < size) return;
      const box = buf.subarray(0, size);
      buf = buf.subarray(size);
      onBox(box.toString('latin1', 4, 8), box);
    }
  };
}

/** The boxes directly inside a box. */
function* children(box: Buffer): Generator<{ type: string; box: Buffer }> {
  for (let at = HEADER; at + HEADER <= box.length;) {
    const size = box.readUInt32BE(at);
    if (size < HEADER || at + size > box.length) return;
    yield { type: box.toString('latin1', at + 4, at + 8), box: box.subarray(at, at + size) };
    at += size;
  }
}

/** Finds a box by its path inside another box, e.g. ['mdia', 'mdhd'] in a trak. */
function find(box: Buffer, [type, ...rest]: string[]): Buffer | null {
  for (const child of children(box)) {
    if (child.type === type) return rest.length ? find(child.box, rest) : child.box;
  }
  return null;
}

/** One track of the stream: the picture, or the sound of the camera's microphone. */
interface Track {
  /** how many time units a second this track counts in */
  timescale: bigint;
  picture: boolean;
}

/** Reads the tracks from the header of the stream (the moov box), by track number. */
function readTracks(moov: Buffer): Map<number, Track> {
  const tracks = new Map<number, Track>();
  for (const { type, box } of children(moov)) {
    if (type !== 'trak') continue;
    const tkhd = find(box, ['tkhd']);
    const mdhd = find(box, ['mdia', 'mdhd']);
    const hdlr = find(box, ['mdia', 'hdlr']);
    if (!tkhd || !mdhd || !hdlr || hdlr.length < 20) continue;
    // version 1 of these boxes has 64-bit dates in front of the number we want
    const id = tkhd.readUInt32BE(tkhd[8] === 1 ? 28 : 20);
    const timescale = BigInt(mdhd.readUInt32BE(mdhd[8] === 1 ? 28 : 20));
    if (timescale > 0n) tracks.set(id, { timescale, picture: hdlr.toString('latin1', 16, 20) === 'vide' });
  }
  return tracks;
}

/** The part of a moof that belongs to one track. */
interface Run { id: number; tfhd: Buffer; tfdt: Buffer | null; trun: Buffer | null }

function runs(moof: Buffer): Run[] {
  const out: Run[] = [];
  for (const { type, box } of children(moof)) {
    if (type !== 'traf') continue;
    const tfhd = find(box, ['tfhd']);
    if (tfhd && tfhd.length >= 16) out.push({ id: tfhd.readUInt32BE(12), tfhd, tfdt: find(box, ['tfdt']), trun: find(box, ['trun']) });
  }
  return out;
}

/**
 * True when the first picture of this moof can be shown on its own (a keyframe).
 * `isPicture` says which tracks hold pictures; without it every track counts (a stream with no sound).
 */
export function startsWithKeyframe(moof: Buffer, isPicture: (trackId: number) => boolean = () => true): boolean {
  const NOT_KEY = 0x00010000;
  const run = runs(moof).find((x) => isPicture(x.id));
  if (!run || !run.trun) return false;
  const { trun, tfhd } = run;
  const tr = trun.readUInt32BE(8) & 0xffffff;
  const firstSample = 16 + (tr & 0x1 ? 4 : 0);
  if (tr & 0x4) return !(trun.readUInt32BE(firstSample) & NOT_KEY);
  if (tr & 0x400) return !(trun.readUInt32BE(firstSample + (tr & 0x100 ? 4 : 0) + (tr & 0x200 ? 4 : 0)) & NOT_KEY);
  const tf = tfhd.readUInt32BE(8) & 0xffffff;
  if (!(tf & 0x20)) return false;
  const at = 16 + (tf & 0x1 ? 8 : 0) + (tf & 0x2 ? 4 : 0) + (tf & 0x8 ? 4 : 0) + (tf & 0x10 ? 4 : 0);
  return !(tfhd.readUInt32BE(at) & NOT_KEY);
}

/**
 * Takes the sound out of one piece (a moof with its mdat): the sound's part of the moof and its bytes in the mdat are
 * removed, and the picture is told where its bytes are now. Returns null when the piece has no sound in it or is not
 * laid out the way this understands (then it is left as it is), and 'nothing' when only sound was in it.
 */
export function withoutSound(moof: Buffer, mdat: Buffer, isSound: (trackId: number) => boolean): [Buffer, Buffer] | 'nothing' | null {
  const BASE_IS_MOOF = 0x020000;
  /** where one run of samples lies, counted from the start of the moof, and where in the moof that is written down */
  interface Span { sound: boolean; start: number; length: number; offsetField: number }
  const spans: Span[] = [];
  const cut: Array<[from: number, to: number]> = []; // the parts of the moof that go
  const kept: Buffer[] = [];
  let tracksKept = 0;
  for (const { type, box } of children(moof)) {
    const from = box.byteOffset - moof.byteOffset;
    if (type !== 'traf') { kept.push(box); continue; }
    const tfhd = find(box, ['tfhd']);
    if (!tfhd || tfhd.length < 16) return null;
    const tf = tfhd.readUInt32BE(8) & 0xffffff;
    if (tf & 0x1 || !(tf & BASE_IS_MOOF)) return null; // places are not counted from the moof
    const sound = isSound(tfhd.readUInt32BE(12));
    const defaultSize = tf & 0x10 ? tfhd.readUInt32BE(16 + (tf & 0x2 ? 4 : 0) + (tf & 0x8 ? 4 : 0)) : null;
    for (const child of children(box)) {
      if (child.type !== 'trun') continue;
      const trun = child.box;
      const tr = trun.readUInt32BE(8) & 0xffffff;
      const count = trun.readUInt32BE(12);
      if (!(tr & 0x1)) return null;
      let length = 0;
      if (tr & 0x200) {
        const step = (tr & 0x100 ? 4 : 0) + 4 + (tr & 0x400 ? 4 : 0) + (tr & 0x800 ? 4 : 0);
        let at = 20 + (tr & 0x4 ? 4 : 0) + (tr & 0x100 ? 4 : 0);
        if (count && at + (count - 1) * step + 4 > trun.length) return null; // sizes would run past the box
        for (let i = 0; i < count; i++, at += step) length += trun.readUInt32BE(at);
      } else if (defaultSize !== null) length = defaultSize * count;
      else return null;
      spans.push({ sound, start: trun.readInt32BE(16), length, offsetField: trun.byteOffset - moof.byteOffset + 16 });
    }
    if (sound) cut.push([from, from + box.length]);
    else { kept.push(box); tracksKept++; }
  }
  if (!cut.length) return null;
  if (!tracksKept) return 'nothing';
  // Every run must lie inside this mdat, and no two may share bytes.
  const dataStart = moof.length + HEADER;
  const ordered = [...spans].sort((a, b) => a.start - b.start);
  for (let i = 0; i < ordered.length; i++) {
    const s = ordered[i];
    if (s.start < dataStart || s.start + s.length > moof.length + mdat.length) return null;
    if (i && s.start < ordered[i - 1].start + ordered[i - 1].length) return null;
  }
  const head = Buffer.alloc(HEADER);
  moof.copy(head, 0, 0, HEADER);
  const newMoof = Buffer.concat([head, ...kept]);
  newMoof.writeUInt32BE(newMoof.length, 0);
  const data: Buffer[] = [];
  let at = dataStart; // in the old piece
  let removed = 0;
  for (const s of ordered) {
    data.push(mdat.subarray(at - moof.length, s.start - moof.length)); // bytes no run claims stay
    if (s.sound) removed += s.length;
    else {
      data.push(mdat.subarray(s.start - moof.length, s.start + s.length - moof.length));
      const field = s.offsetField - cut.filter(([, to]) => to <= s.offsetField).reduce((n, [from, to]) => n + to - from, 0);
      newMoof.writeInt32BE(s.start - removed - (moof.length - newMoof.length), field);
    }
    at = s.start + s.length;
  }
  data.push(mdat.subarray(at - moof.length));
  const body = Buffer.concat(data);
  const mdatHead = Buffer.alloc(HEADER);
  mdatHead.writeUInt32BE(body.length + HEADER, 0);
  mdatHead.write('mdat', 4, 'latin1');
  return [newMoof, Buffer.concat([mdatHead, body])];
}

// The start time of one track's part of a moof (tfdt box), as 64 or 32 bits depending on its version.
const getTime = (tfdt: Buffer): bigint => (tfdt[8] === 1 ? tfdt.readBigUInt64BE(12) : BigInt(tfdt.readUInt32BE(12)));
const setTime = (tfdt: Buffer, time: bigint): void => {
  if (tfdt[8] === 1) tfdt.writeBigUInt64BE(time, 12);
  else tfdt.writeUInt32BE(Number(time), 12);
};

type Tidy = (src: string, dst: string) => Promise<boolean>;

interface Contents {
  /** raw: as it was recorded. finished: a normal MP4. empty: no video in it. unknown: not something this app wrote. */
  kind: 'raw' | 'finished' | 'empty' | 'unknown';
  /** where the last whole piece ends */
  goodLength: number;
  mediaBytes: number;
}

/** Walks over the boxes of a file on disk to see what is in it. */
async function inspect(file: string): Promise<Contents> {
  const fh = await fs.promises.open(file, 'r');
  try {
    const { size: length } = await fh.stat();
    const head = Buffer.alloc(HEADER);
    const result: Contents = { kind: 'empty', goodLength: 0, mediaBytes: 0 };
    let previous = '';
    for (let at = 0; at + HEADER <= length;) {
      await fh.read(head, 0, HEADER, at);
      const size = head.readUInt32BE(0);
      const type = head.toString('latin1', 4, 8);
      if (at === 0 && type !== 'ftyp') return { ...result, kind: 'unknown' };
      if (type === 'mdat' && previous !== 'moof' && !result.goodLength) return { ...result, kind: 'finished' };
      if (size < HEADER || at + size > length) break;
      at += size;
      if (type === 'mdat' && previous === 'moof') {
        result.kind = 'raw';
        result.goodLength = at;
        result.mediaBytes += size - HEADER;
      }
      previous = type;
    }
    return result;
  } finally {
    await fh.close();
  }
}

/** Replaces the file with a normal, seekable MP4, but only when that copy is complete and safely on the disk. */
async function tidyInPlace(file: string, mediaBytes: number, tidy: Tidy): Promise<void> {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    // A copy smaller than the video that went in lost something (for example a full disk): keep the original then.
    if (await tidy(file, tmp) && fs.statSync(tmp).size >= mediaBytes) {
      const fh = await fs.promises.open(tmp, 'r+');
      try { await fh.sync(); } finally { await fh.close(); }
      fs.renameSync(tmp, file);
    }
  } catch { /* the original file is still there and plays */ }
  fs.rmSync(tmp, { force: true });
}

/** Makes a recording whole again whose writing was cut off. Returns false when there was no video in it (it is removed). */
async function repair(file: string, tidy: Tidy): Promise<boolean> {
  const { kind, goodLength, mediaBytes } = await inspect(file);
  if (kind === 'empty') { fs.rmSync(file); return false; }
  if (kind !== 'raw') return true;
  await fs.promises.truncate(file, goodLength);
  await tidyInPlace(file, mediaBytes, tidy);
  return true;
}

/**
 * Run when the app starts: repairs recordings that were cut off by a crash or power cut, and removes half-made copies.
 * Files that change within `quietMs` are left alone, because another copy of the app is still writing them.
 */
export async function repairRecordings(dir: string, tidy: Tidy, quietMs = 15000): Promise<void> {
  const look = (f: string) => { const s = fs.statSync(path.join(dir, f), { throwIfNoEntry: false }); return s ? `${s.size} ${s.mtimeMs}` : ''; };
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return; } // no recordings yet
  const before = new Map(names.filter((f) => RECORDING.test(f) || LEFTOVER.test(f)).map((f) => [f, look(f)]));
  if (!before.size) return;
  await new Promise((resolve) => setTimeout(resolve, quietMs));
  for (const [name, was] of before) {
    const file = path.join(dir, name);
    if (!was || look(name) !== was) continue;
    try {
      if (LEFTOVER.test(name)) fs.rmSync(file);
      else await repair(file, tidy);
    } catch { /* go on with the next file */ }
  }
}

interface OpenFile {
  path: string;
  out: fs.WriteStream;
  /** resolves when the file is closed, whether or not writing worked */
  closed: Promise<void>;
  /** The moment the file begins, counted in one track's time units. Every track is shifted back by this same moment, so picture and sound stay together. */
  origin: { time: bigint; timescale: bigint } | null;
  /** how much is taken off the times of each track (by track number) */
  shift: Map<number, bigint>;
  mediaBytes: number;
  startedAt: number;
  /** the newest piece, not written yet (see the top of this file) */
  held: Buffer | null;
  syncedAt: number;
  failed: boolean;
}

export interface RecorderOptions {
  /** folder for the recordings, created when needed */
  dir: string;
  send: (status: RecordingStatus) => void;
  /** Copies a recording into a normal MP4 that players can seek in. Resolves false if it did not work. */
  tidy: Tidy;
}

export function createRecorder({ dir, send, tidy }: RecorderOptions) {
  let wanted = false; // the user pressed Record and has not ended it
  let sound = true; // put the microphone's sound in the file; can be changed while recording
  let streaming = false;
  let wroteAny = false;
  let init: Buffer[] = [];
  let tracks = new Map<number, Track>();
  let moof: Buffer | null = null;
  let feed: (chunk: Buffer) => void = () => {};
  let file: OpenFile | null = null;
  let last: string | null = null;
  let error: string | undefined; // kept until the next recording starts
  const saving = new Set<Promise<void>>();

  const tell = () => send({
    recording: wanted,
    startedAt: file?.startedAt,
    saving: saving.size > 0,
    sound,
    file: last ? path.basename(last) : undefined,
    error,
  });

  const writeError = (err: Error) => `Recording stopped: could not write the video file (${err.message}).`;

  function fail(err: Error): void {
    wanted = false;
    error = writeError(err);
    closeFile();
    tell();
  }

  function openFile(): void {
    fs.mkdirSync(dir, { recursive: true });
    const now = new Date();
    const two = (n: number) => String(n).padStart(2, '0');
    const name = `camera-${now.getFullYear()}-${[now.getMonth() + 1, now.getDate(), now.getHours(), now.getMinutes(), now.getSeconds()].map(two).join('-')}`;
    let target = path.join(dir, `${name}.mp4`);
    for (let n = 2; fs.existsSync(target); n++) target = path.join(dir, `${name}-${n}.mp4`);
    fs.closeSync(fs.openSync(target, 'wx')); // take the name now, so the next recording cannot pick it too
    const out = fs.createWriteStream(target, { flush: true }); // flush: on the disk before it counts as closed
    const mine: OpenFile = { path: target, out, origin: null, shift: new Map(), mediaBytes: 0, startedAt: now.getTime(), held: null, syncedAt: Date.now(), failed: false, closed: new Promise((resolve) => { out.once('close', resolve); }) };
    out.on('error', (err) => {
      mine.failed = true;
      if (file === mine) fail(err);
      else { error = writeError(err); tell(); }
    });
    file = mine;
    wroteAny = true;
    out.write(Buffer.concat(init));
    tell();
  }

  function writeHeld(f: OpenFile): void {
    if (!f.held) return;
    f.out.write(f.held);
    f.mediaBytes += f.held.length - f.held.readUInt32BE(0) - HEADER; // without the moof and the mdat header
    f.held = null;
    if (Date.now() - f.syncedAt > SYNC_EVERY_MS && typeof (f.out as unknown as { fd: unknown }).fd === 'number') {
      f.syncedAt = Date.now();
      fs.fdatasync((f.out as unknown as { fd: number }).fd, () => {}); // a failing disk shows up as a write error
    }
  }

  function closeFile(lostConnection = false): void {
    if (!file) return;
    const f = file;
    file = null;
    if (!lostConnection) writeHeld(f);
    f.out.end();
    const job = finishFile(f).catch(() => {}).then(() => { saving.delete(job); tell(); });
    saving.add(job);
    tell();
  }

  async function finishFile(f: OpenFile): Promise<void> {
    await f.closed;
    if (f.failed || !f.mediaBytes) {
      if (!await repair(f.path, tidy)) return;
    } else await tidyInPlace(f.path, f.mediaBytes, tidy);
    last = f.path;
  }

  function writeFragment(head: Buffer, body: Buffer): void {
    let copy: Buffer = Buffer.from(head); // the times are changed below
    let data = body;
    const parts = runs(copy).filter((x): x is Run & { tfdt: Buffer } => x.tfdt !== null);
    if (!parts.length) return;
    if (!file) {
      // A video can only begin at a keyframe of the picture; sound alone does not start one.
      if (!startsWithKeyframe(copy, tracks.size ? (id) => tracks.get(id)?.picture === true : undefined)) return;
      openFile();
      // The file begins where the earliest track of this first piece begins.
      const f = file!;
      for (const part of parts) {
        const track = tracks.get(part.id);
        if (!track) continue;
        const time = getTime(part.tfdt);
        if (!f.origin || time * f.origin.timescale < f.origin.time * track.timescale) f.origin = { time, timescale: track.timescale };
      }
    }
    const f = file!;
    for (const part of parts) {
      const time = getTime(part.tfdt);
      let shift = f.shift.get(part.id);
      if (shift === undefined) {
        const track = tracks.get(part.id);
        // Without a header to go by, a track simply begins at zero.
        shift = track && f.origin ? (f.origin.time * track.timescale) / f.origin.timescale : time;
        f.shift.set(part.id, shift);
      }
      setTime(part.tfdt, time > shift ? time - shift : 0n);
    }
    if (!sound) {
      const stripped = withoutSound(copy, data, (id) => tracks.get(id)?.picture === false);
      if (stripped === 'nothing') return;
      if (stripped) [copy, data] = stripped;
    }
    writeHeld(f);
    f.held = Buffer.concat([copy, data]);
    if (f.out.writableLength > MAX_UNWRITTEN_BYTES) fail(new Error('the disk is too slow'));
  }

  function onBox(type: string, box: Buffer): void {
    if (type === 'ftyp' || type === 'moov') {
      init.push(Buffer.from(box));
      if (type === 'moov') tracks = readTracks(box);
    }
    else if (type === 'moof') moof = box;
    else if (type === 'mdat' && moof) {
      const head = moof;
      moof = null;
      if (wanted) writeFragment(head, box);
    }
  }

  /** The video ended or the connection dropped. A wanted recording goes on in a new file when the video is back. */
  function endStream(lostConnection = false): void {
    streaming = false;
    closeFile(lostConnection);
  }

  return {
    newStream(): void {
      endStream();
      streaming = true;
      init = [];
      tracks = new Map();
      moof = null;
      feed = createBoxSplitter(onBox);
    },
    /** Takes a piece of the live video. Never throws: a recording problem must not stop the live view. */
    push(chunk: Buffer): void {
      if (!streaming) return;
      try { feed(chunk); } catch (err) { fail(err as Error); }
    },
    endStream,
    start(): void {
      if (wanted) return;
      error = streaming ? undefined : 'Start the live video first, then record.';
      if (!streaming) { tell(); return; }
      wanted = true;
      wroteAny = false;
      last = null;
      tell();
    },
    /** Ends the recording. Resolves when every file is saved. */
    async stop(): Promise<void> {
      if (wanted) {
        wanted = false;
        if (file) closeFile();
        else {
          if (!wroteAny) error = 'Nothing was recorded: no video arrived.';
          tell();
        }
      }
      await Promise.all(saving);
    },
    /** Whether the microphone's sound goes into the file. Works at once, also in the middle of a recording. */
    setSound(on: boolean): void {
      sound = on;
      tell();
    },
    busy: (): boolean => wanted || saving.size > 0,
    lastFile: (): string | null => last,
  };
}
