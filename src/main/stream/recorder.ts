import fs from 'node:fs';
import path from 'node:path';
import type { RecordingStatus } from '../../shared/types';

// Saves the live view to a file. It uses the same fragmented MP4 pieces the live view gets, so the camera is not asked twice.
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

/** Finds a box by its path inside another box, e.g. ['traf', 'tfdt'] in a moof. */
function find(box: Buffer, [type, ...rest]: string[]): Buffer | null {
  for (let at = HEADER; at + HEADER <= box.length;) {
    const size = box.readUInt32BE(at);
    if (size < HEADER) return null;
    if (box.toString('latin1', at + 4, at + 8) === type) {
      const inner = box.subarray(at, at + size);
      return rest.length ? find(inner, rest) : inner;
    }
    at += size;
  }
  return null;
}

/** True when the first picture of this moof can be shown on its own (a keyframe). */
export function startsWithKeyframe(moof: Buffer): boolean {
  const NOT_KEY = 0x00010000;
  const trun = find(moof, ['traf', 'trun']);
  const tfhd = find(moof, ['traf', 'tfhd']);
  if (!trun || !tfhd) return false;
  const tr = trun.readUInt32BE(8) & 0xffffff;
  const firstSample = 16 + (tr & 0x1 ? 4 : 0);
  if (tr & 0x4) return !(trun.readUInt32BE(firstSample) & NOT_KEY);
  if (tr & 0x400) return !(trun.readUInt32BE(firstSample + (tr & 0x100 ? 4 : 0) + (tr & 0x200 ? 4 : 0)) & NOT_KEY);
  const tf = tfhd.readUInt32BE(8) & 0xffffff;
  if (!(tf & 0x20)) return false;
  const at = 16 + (tf & 0x1 ? 8 : 0) + (tf & 0x2 ? 4 : 0) + (tf & 0x8 ? 4 : 0) + (tf & 0x10 ? 4 : 0);
  return !(tfhd.readUInt32BE(at) & NOT_KEY);
}

// The start time of a moof (tfdt box), as 64 or 32 bits depending on its version.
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
  startTime: bigint;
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
  let streaming = false;
  let wroteAny = false;
  let init: Buffer[] = [];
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

  function openFile(startTime: bigint): void {
    fs.mkdirSync(dir, { recursive: true });
    const now = new Date();
    const two = (n: number) => String(n).padStart(2, '0');
    const name = `camera-${now.getFullYear()}-${[now.getMonth() + 1, now.getDate(), now.getHours(), now.getMinutes(), now.getSeconds()].map(two).join('-')}`;
    let target = path.join(dir, `${name}.mp4`);
    for (let n = 2; fs.existsSync(target); n++) target = path.join(dir, `${name}-${n}.mp4`);
    fs.closeSync(fs.openSync(target, 'wx')); // take the name now, so the next recording cannot pick it too
    const out = fs.createWriteStream(target, { flush: true }); // flush: on the disk before it counts as closed
    const mine: OpenFile = { path: target, out, startTime, mediaBytes: 0, startedAt: now.getTime(), held: null, syncedAt: Date.now(), failed: false, closed: new Promise((resolve) => { out.once('close', resolve); }) };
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

  function writeFragment(head: Buffer, data: Buffer): void {
    const copy = Buffer.from(head); // the times are changed below
    const tfdt = find(copy, ['traf', 'tfdt']);
    if (!tfdt) return;
    if (!file) {
      if (!startsWithKeyframe(copy)) return; // a video can only begin at a keyframe
      openFile(getTime(tfdt));
    }
    const f = file!;
    setTime(tfdt, getTime(tfdt) - f.startTime);
    writeHeld(f);
    f.held = Buffer.concat([copy, data]);
    if (f.out.writableLength > MAX_UNWRITTEN_BYTES) fail(new Error('the disk is too slow'));
  }

  function onBox(type: string, box: Buffer): void {
    if (type === 'ftyp' || type === 'moov') init.push(Buffer.from(box));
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
    busy: (): boolean => wanted || saving.size > 0,
    lastFile: (): string | null => last,
  };
}
