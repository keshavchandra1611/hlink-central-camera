# Session context

**Session id:** `bb97832b-735d-422e-b169-16b874e80e1a`

Resume this conversation from the project folder:

```
claude --resume bb97832b-735d-422e-b169-16b874e80e1a
```

Last updated: 2026-12-25.

## Where things stand

Project folder: `/Users/keshav1611/My_Data/PW/Projects/Camera Project/Central` (moved from `PW_PlatformIO/HlinkCamera/Electron`).

Only one branch exists, `main`, locally and on GitHub. Everything is committed and pushed.
The repository is now `https://github.com/keshavchandra1611/hlink-central-camera` (the local origin still uses the old `hlink-camera` address, which redirects).

Commits on `main` from this session:
- record the live video to an MP4 that stays playable whatever happens
- connect to a camera by typing its IP in the Find on network panel
- record the camera's microphone, with **Listen** and **Mic in recording** buttons (both off by default)

Checks at last run (before the folder moved): typecheck clean, 158 tests pass, build succeeds.
`node_modules` is missing in the moved folder: run `npm install` before `npm start` or `npm test`.

## What was built

- **Recording** (`src/main/stream/recorder.ts`): saves the same fragmented MP4 pieces the live view receives, so the camera is not asked twice. Starts at a video keyframe, shifts picture and sound by the same amount, and makes a seekable copy with `ffmpeg -c copy` when the recording ends.
- **Never corrupt**: the newest piece is held back and dropped if the connection is lost; the file is synced to disk about every 2 seconds; recordings cut off by a crash are repaired when the app starts.
- **Connect by IP** (`checkCamera` in `src/main/discovery/index.ts`): checks one typed address and selects it.
- Recordings go to `~/Movies/Desk Camera/camera-YYYY-MM-DD-HH-MM-SS.mp4`.

Design notes: `docs/superpowers/specs/2026-12-16-live-recording-design.md`.

## Facts about the camera (measured 2026-12-18)

- Address `172.18.19.204`, RTSP path `11`.
- Sends HEVC 2560x1440 video and G.711 A-law 8 kHz mono sound.
- The app converts the video to 1280x720 H.264 for the live view; recordings are that converted video.
- Recordings used about 3.1 to 3.3 GB per hour in three samples from 2026-12-18.

## Open points

- A camera disconnect while sound is being recorded has not been tested. The last piece can be sound-only, so a half picture just before it might be kept. Low risk for this camera because its video is converted.
- Listen and Mic in recording have not been tried in the running app, only in automated tests.
- The layout of the Connect field in the Find on network panel has not been looked at on screen.
- `~/Movies/Desk Camera/camera-2026-12-18-11-54-28.mp4` is a 10-second test recording; delete it if unwanted.

## How the user wants work done

- Only the requested change, verified with typecheck, tests and build.
- No deleting files in the user's folders, no stress tests, no extra app windows unless agreed.
- Ask before anything that removes files.
- Commits carry only the user's name: no Co-Authored-By line for Claude.
