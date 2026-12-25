import fs from 'node:fs';
import path from 'node:path';
import childProcess from 'node:child_process';
import type { ChildProcess } from 'node:child_process';

const live = new Set<ChildProcess>();
process.on('exit', () => {
  for (const child of live) {
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
  }
});

// Looks for the copy that ships with the app (the ffmpeg-static / ffprobe-static packages), if installed.
function bundledBinary(name: string): string | null {
  try {
    const found: unknown = name === 'ffprobe' ? require('ffprobe-static').path : require('ffmpeg-static');
    if (typeof found !== 'string' || !fs.existsSync(found)) return null;
    // Inside a packaged app the real file sits next to app.asar, not inside it.
    return found.replace('app.asar' + path.sep, 'app.asar.unpacked' + path.sep);
  } catch {
    return null; // package not installed
  }
}

// Order: a copy installed on this computer (known to work), then the one that ships with the app, then PATH.
export function resolveBinary(name: string): string {
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  for (const dir of ['/opt/homebrew/bin', '/usr/local/bin']) {
    const p = `${dir}/${exe}`;
    if (fs.existsSync(p)) return p;
  }
  const bundled = bundledBinary(name);
  if (bundled && fs.existsSync(bundled)) return bundled;
  return exe; // fall back to PATH
}

// Only copy when the camera is known to send H.264; HEVC (and unknown) is transcoded
// because Chromium MSE cannot be relied on to play HEVC.
// H.264 encoders to try, best first. libx264 is the usual one; the others are for computers whose ffmpeg was built without it.
export const ENCODERS = ['libx264', 'h264_videotoolbox', 'h264_nvenc', 'h264_qsv', 'h264_amf', 'h264_mf', 'libopenh264', 'h264_v4l2m2m'] as const;
export type Encoder = (typeof ENCODERS)[number];

/** Reads the output of `ffmpeg -encoders` and returns the first H.264 encoder from ENCODERS that is listed, or null. */
export function pickEncoder(listing: string): Encoder | null {
  const names = new Set(listing.split('\n').map((l) => /^\s*[VAS][\w.]{5}\s+(\S+)/.exec(l)?.[1]).filter(Boolean));
  return ENCODERS.find((e) => names.has(e)) ?? null;
}

const GOP = ['-g', '10']; // a keyframe every 0.5 s so the player can start and recover quickly

function encodeArgs(encoder: Encoder): string[] {
  const scale = ['-vf', 'scale=-2:720'];
  switch (encoder) {
    case 'libx264':
      return ['-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', ...scale, '-pix_fmt', 'yuv420p', '-profile:v', 'high', '-level', '4.0', ...GOP];
    case 'h264_videotoolbox':
      return ['-c:v', encoder, '-realtime', '1', '-b:v', '3M', ...scale, '-pix_fmt', 'yuv420p', ...GOP];
    case 'h264_amf':
      return ['-c:v', encoder, '-usage', 'ultralowlatency', '-b:v', '3M', ...scale, '-pix_fmt', 'yuv420p', ...GOP];
    default: // h264_nvenc, h264_qsv, h264_mf, libopenh264, h264_v4l2m2m (Linux boards)
      return ['-c:v', encoder, '-b:v', '3M', ...scale, '-pix_fmt', 'yuv420p', ...GOP];
  }
}

let encoderCache: Promise<Encoder | null> | null = null;
/** Asks this computer's ffmpeg which H.264 encoder it has. Asked once, then remembered. */
export function detectEncoder(): Promise<Encoder | null> {
  encoderCache ??= new Promise((resolve) => {
    let out = '';
    let child: ChildProcess;
    const done = () => resolve(pickEncoder(out));
    try {
      child = childProcess.spawn(resolveBinary('ffmpeg'), ['-hide_banner', '-encoders'], { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch { return resolve(null); }
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } done(); }, 10000);
    child.stdout!.on('data', (d: Buffer) => { out += d; });
    child.on('error', () => { clearTimeout(timer); resolve(null); });
    child.on('exit', () => { clearTimeout(timer); done(); });
  });
  return encoderCache;
}

export function buildFfmpegArgs(url: string, { codec, encoder = 'libx264' }: { codec?: string | null; encoder?: Encoder } = {}): string[] {
  const args = [
    '-hide_banner', '-nostdin', '-loglevel', 'error',
    '-rtsp_transport', 'tcp',
    '-timeout', '5000000',
    '-fflags', 'nobuffer',
    '-flags', 'low_delay',
    '-i', url,
  ];
  if (codec === 'h264') {
    args.push('-c:v', 'copy');
  } else {
    args.push(...encodeArgs(encoder));
  }
  // Send a small piece every ~50 ms instead of one per keyframe (that made the video arrive in 1.5 s bursts).
  // The camera's microphone, if it has one, as AAC: MP4 cannot hold the phone-style sound (G.711) cameras send.
  // The sound is for recordings, and for the live view when its Sound button is on.
  args.push(
    '-c:a', 'aac', '-ar', '48000', '-ac', '1', '-b:a', '64k', '-flush_packets', '1', '-muxdelay', '0', '-muxpreload', '0', '-frag_duration', '50000',
    '-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', 'pipe:1',
  );
  return args;
}

export function classifyStderr(text: string): 'auth-required' | 'not-found' | null {
  if (/401|unauthorized/i.test(text)) return 'auth-required';
  if (/404|not found/i.test(text)) return 'not-found';
  return null;
}

export function redact(text: unknown): string {
  return String(text).replace(/(\w+):\/\/[^@\s/]*@/g, '$1://***@');
}

export interface ExitInfo {
  code: number | null;
  signal?: NodeJS.Signals | null;
  reason?: 'auth-required' | 'not-found' | null;
  missing?: boolean;
  /** this computer's ffmpeg cannot convert video (no H.264 encoder) and the camera video is not known to be H.264 */
  noEncoder?: boolean;
  message: string;
}

export interface StartOptions {
  spawn?: typeof childProcess.spawn;
  onData?: (chunk: Buffer) => void;
  onExit?: (info: ExitInfo) => void;
  codec?: string | null;
  /** the H.264 encoder to convert with; null means this computer has none */
  encoder?: Encoder | null;
}

export interface FfmpegHandle { stop(): void }

export function startFfmpeg(url: string, { spawn = childProcess.spawn, onData, onExit, codec, encoder }: StartOptions = {}): FfmpegHandle {
  let stopped = false;
  let reported = false;
  let exited = false;
  let stderr = '';
  let child: ChildProcess;

  const report = (info: ExitInfo) => {
    if (reported || stopped) return;
    reported = true;
    if (onExit) onExit(info);
  };

  if (codec !== 'h264' && encoder === null) {
    setImmediate(() => report({ code: null, noEncoder: true, message: "This computer's ffmpeg has no H.264 encoder, so it cannot convert the camera video. Set the camera's video to H.264 (Video tab), or install a full ffmpeg (on Linux: sudo apt install ffmpeg)." }));
    return { stop() { stopped = true; } };
  }
  try {
    child = spawn(resolveBinary('ffmpeg'), buildFfmpegArgs(url, { codec, encoder: encoder ?? undefined }), { stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    setImmediate(() => report({ code: null, message: `Could not start ffmpeg: ${redact((err as Error).message)}` }));
    return { stop() { stopped = true; } };
  }
  live.add(child);

  child.stdout!.on('data', (chunk: Buffer) => { if (!stopped && onData) onData(chunk); });
  child.stderr!.on('data', (d: Buffer) => { stderr = (stderr + d.toString()).slice(-4000); });
  child.on('error', (err: NodeJS.ErrnoException) => {
    exited = true;
    live.delete(child);
    const missing = err && err.code === 'ENOENT';
    report({
      code: null,
      missing,
      message: missing ? 'ffmpeg was not found on this computer and the copy that ships with the app is missing. Run npm install in the app folder, or install ffmpeg.' : `ffmpeg failed: ${redact(err.message)}`,
    });
  });
  child.on('exit', (code, signal) => {
    exited = true;
    live.delete(child);
    // The last video can still be in the pipe: hand it over before saying that ffmpeg is gone.
    if (child.stdout!.readableEnded) { describeExit(code, signal); return; }
    const t = setTimeout(() => describeExit(code, signal), 500);
    child.stdout!.once('end', () => { clearTimeout(t); describeExit(code, signal); });
  });

  function describeExit(code: number | null, signal: NodeJS.Signals | null): void {
    // Converting failed in ffmpeg itself: it cannot decode the camera's codec (Fedora's ffmpeg-free has no HEVC decoder),
    // or the encoder it lists will not open (h264_nvenc with no NVIDIA card). Report it like "no encoder" so the camera
    // is switched to H.264 and the video is copied instead.
    if (codec !== 'h264' && /no decoder found|error while opening encoder|could not open encoder/i.test(stderr)) {
      report({ code, signal, noEncoder: true, message: "This computer's ffmpeg cannot convert the camera video. Set the camera's video to H.264 (Video tab), or install a full ffmpeg." });
      return;
    }
    const lines = stderr.split('\n').map((l) => l.trim()).filter(Boolean);
    report({
      code,
      signal,
      reason: classifyStderr(stderr),
      message: redact(lines.at(-1) || `ffmpeg exited (code ${code}${signal ? `, ${signal}` : ''})`),
    });
  }

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      if (exited) return;
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      const t = setTimeout(() => {
        if (!exited) { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
      }, 2000);
      if (t.unref) t.unref();
    },
  };
}

/** Copies a recording into a normal MP4 (index at the front, no re-encoding), so players can seek in it. Never rejects. */
export function tidyMp4(src: string, dst: string): Promise<boolean> {
  return new Promise((resolve) => {
    const args = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', '-i', src, '-c', 'copy', '-movflags', '+faststart', '-f', 'mp4', dst];
    const child = childProcess.spawn(resolveBinary('ffmpeg'), args, { stdio: 'ignore' });
    live.add(child);
    const finish = (ok: boolean) => { live.delete(child); resolve(ok); };
    child.on('error', () => finish(false));
    child.on('exit', (code) => finish(code === 0));
  });
}

// Runs ffprobe and resolves { ok, stdout }. Never rejects.
export function runFfprobe(args: string[], { spawn = childProcess.spawn, killAfterMs = 10000 }: { spawn?: typeof childProcess.spawn; killAfterMs?: number } = {}): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    let child: ChildProcess | undefined;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ok, stdout: out.trim() });
    };
    const timer: NodeJS.Timeout = setTimeout(() => { try { child?.kill('SIGKILL'); } catch { /* ignore */ } finish(false); }, killAfterMs);
    try {
      child = spawn(resolveBinary('ffprobe'), args, { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      finish(false);
      return;
    }
    child.stdout!.on('data', (d: Buffer) => { out += d; });
    child.on('error', () => finish(false));
    child.on('exit', (code) => finish(code === 0));
  });
}

