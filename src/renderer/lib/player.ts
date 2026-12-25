// MSE player for the fragmented-MP4 WebSocket stream.
const FALLBACK_CODEC = 'avc1.640029';
const MAX_BUFFER_S = 20;

const hex = (b: number) => b.toString(16).padStart(2, '0');

// Reads the avcC box of the init segment to build the codec string, e.g. avc1.64001f.
export function codecFromInit(bytes: Uint8Array): string | null {
  const tag = [0x61, 0x76, 0x63, 0x43]; // 'avcC'
  for (let i = 0; i + 8 < bytes.length; i++) {
    if (bytes[i] === tag[0] && bytes[i + 1] === tag[1] && bytes[i + 2] === tag[2] && bytes[i + 3] === tag[3]) {
      return `avc1.${hex(bytes[i + 5])}${hex(bytes[i + 6])}${hex(bytes[i + 7])}`;
    }
  }
  for (const t of ['hvc1', 'hev1']) {
    const needle = Array.from(t, (c) => c.charCodeAt(0));
    for (let i = 0; i + 4 < bytes.length; i++) {
      if (needle.every((v, k) => bytes[i + k] === v)) return 'hevc';
    }
  }
  return null;
}

/** True when the stream also carries AAC sound (an mp4a box in the init segment). */
export function hasAacSound(bytes: Uint8Array): boolean {
  const tag = [0x6d, 0x70, 0x34, 0x61]; // 'mp4a'
  for (let i = 0; i + 4 <= bytes.length; i++) {
    if (tag.every((v, k) => bytes[i + k] === v)) return true;
  }
  return false;
}

interface Session { ws: WebSocket; video: HTMLVideoElement }
let current: Session | null = null;

export function stop(): void {
  if (!current) return;
  const c = current;
  current = null;
  try { c.ws.close(); } catch { /* ignore */ }
  try { if (c.video.src) URL.revokeObjectURL(c.video.src); } catch { /* ignore */ }
  c.video.removeAttribute('src');
  c.video.load();
}

export interface PlayOptions {
  video: HTMLVideoElement;
  port: number;
  token: string;
  onStatus: (status: string) => void;
}

export function play({ video, port, token, onStatus }: PlayOptions): void {
  stop();
  if (!window.MediaSource) { onStatus('error: Media Source Extensions unavailable'); return; }
  onStatus('connecting');
  const mediaSource = new MediaSource();
  const queue: Uint8Array<ArrayBuffer>[] = [];
  let sb: SourceBuffer | null = null;
  let live = false;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/?t=${encodeURIComponent(token)}`);
  ws.binaryType = 'arraybuffer';
  const me: Session = { ws, video };
  current = me;
  video.src = URL.createObjectURL(mediaSource);

  const fail = (msg: string) => { if (current === me) onStatus(`error: ${msg}`); };

  function pump(): void {
    if (!sb || sb.updating || !queue.length || mediaSource.readyState !== 'open') return;
    try {
      sb.appendBuffer(queue.shift()!);
    } catch (err) {
      if ((err as DOMException).name === 'QuotaExceededError') trim(true);
      else fail((err as Error).message);
    }
  }

  function trim(force: boolean): void {
    if (!sb || sb.updating || !sb.buffered.length) return;
    const start = sb.buffered.start(0);
    const end = sb.buffered.end(sb.buffered.length - 1);
    if (force || end - start > MAX_BUFFER_S) {
      try { sb.remove(start, Math.max(start, end - 5)); } catch { /* ignore */ }
    }
  }

  // Stay close to live without visible jumps: speed up a little when behind, jump only if far behind.
  function keepLive(): void {
    if (!sb || !sb.buffered.length) return;
    const end = sb.buffered.end(sb.buffered.length - 1);
    const lag = end - video.currentTime;
    if (lag > 2) { video.currentTime = end - 0.2; video.playbackRate = 1; }
    else if (lag > 0.6) video.playbackRate = 1.15;
    else if (lag < 0.25) video.playbackRate = 1;
  }

  function openBuffer(first: Uint8Array): boolean {
    const detected = codecFromInit(first);
    if (detected === 'hevc') { fail('camera sent HEVC, which this player cannot decode'); return false; }
    const type = `video/mp4; codecs="${detected || FALLBACK_CODEC}${hasAacSound(first) ? ', mp4a.40.2' : ''}"`;
    if (!MediaSource.isTypeSupported(type)) { fail(`unsupported codec ${type}`); return false; }
    const buffer = mediaSource.addSourceBuffer(type);
    sb = buffer;
    buffer.addEventListener('updateend', () => {
      trim(false);
      keepLive();
      pump();
    });
    buffer.addEventListener('error', () => fail('video decode error'));
    return true;
  }

  ws.onmessage = (ev: MessageEvent<ArrayBuffer>) => {
    if (current !== me) return;
    const data = new Uint8Array(ev.data);
    if (!sb) {
      if (mediaSource.readyState !== 'open') { queue.push(data); return; }
      if (!openBuffer(data)) return;
    }
    queue.push(data);
    pump();
    if (!live) {
      live = true;
      onStatus('live');
      video.play().catch(() => {});
    }
  };
  ws.onerror = () => fail('could not connect to the local stream');
  ws.onclose = () => { if (current === me && !live) onStatus('connecting'); };
  mediaSource.addEventListener('sourceopen', () => {
    if (!sb && queue.length) {
      const first = queue.shift()!;
      if (openBuffer(first)) { queue.unshift(first); pump(); }
    }
  });
}
