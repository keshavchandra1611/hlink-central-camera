# Live Recording Implementation Plan

**Goal:** record the live view to an MP4 from the Live video tab.

**Architecture:** ffmpeg already hands the main process a fragmented MP4. `main.ts` wraps `startFfmpeg` so each piece also goes to a recorder. The recorder keeps the header, begins at the next keyframe, shifts timestamps to zero and writes the file. When it ends, `ffmpeg -c copy` turns it into a normal seekable MP4; if that fails, the raw (still playable) file stays.

**Spec:** docs/superpowers/specs/2026-12-16-live-recording-design.md

## Global Constraints
- No second camera connection, no new dependencies, no sound.
- A recording failure must never stop live view.

## Review Focus
- Record pressed mid-stream: the file starts at a keyframe, at time zero.
- Connection drop: first file kept, second file started.
- Disk write failure: clear message, no crash.
- Two recordings in the same second: neither overwrites the other.
- Tidy-up fails or yields a short file: original kept.

## Tasks
- [x] 1. `src/main/stream/recorder.ts`: `createBoxSplitter`, `startsWithKeyframe`, `createRecorder({ dir, send, tidy })` with `start, stop, newStream, push, endStream, busy, lastFile`. Test: `test/recorder.test.ts`, including real ffmpeg output.
- [x] 2. `tidyMp4(src, dst)` in `src/main/stream/ffmpeg.ts`.
- [x] 3. `RecordingStatus` and `Api.recording` in shared types; IPC, stream wiring and quit handling in `main.ts`; preload and events.
- [x] 4. Record button, timer, saved line in `LiveVideoTab.tsx`.
- [x] 5. Tests, typecheck, build, then drive the real app against a local test stream.
