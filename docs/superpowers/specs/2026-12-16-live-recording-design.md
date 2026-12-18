# Live recording: short design

**Intent:** let the user record the camera's live video from the app and keep it as a video file. What the recordings are for was asked but not stated.

**Goals**
- A Record button on the Live video tab, usable once the video is live. Clicking again ends the recording; live view continues.
- Silent MP4 at live-view quality, saved automatically in `<Videos>/Desk Camera/camera-YYYY-MM-DD-HH-MM-SS.mp4`.
- Show elapsed time while recording, then the saved file name with a "Show in folder" button.
- Stopping live view, changing camera, or closing the app ends the recording and keeps the file.
- If the connection drops, keep what was recorded and continue in a new file when the video returns.
- If the file cannot be written, stop recording with a clear message. Live view must keep playing.

**Non-goals:** sound, scheduled or motion-triggered recording, several cameras at once.

**Constraints:** no second connection to the camera; no new dependencies; must work on macOS, Windows and Linux.

**Approaches**
1. Save the MP4 pieces the main process already receives from ffmpeg (chosen). No extra camera load or re-encoding. A recording started midway needs the MP4 header kept in memory and must begin at a keyframe.
2. A second ffmpeg reading the camera. Simple files, but a second camera connection, and possibly a second conversion.
3. MediaRecorder in the window. Re-encodes the video, loses quality, and depends on the window staying responsive.

The user approved the proposal built on approach 1.

**Left to the builder:** module boundaries, how keyframes are found, whether the file is tidied up with ffmpeg at the end.

## Added requirement: a recording is never corrupt

The user asked that the file is playable at any point, and that a lost camera connection keeps everything up to the last connection.

- The newest piece is held back, and dropped if the connection is lost: ffmpeg passes on a half-received last picture.
- Pieces are self-contained, so the file plays even if the app is killed. It is synced to disk about every 2 seconds.
- After a write error, the file is cut back to its last whole piece.
- When the app starts, recordings cut off by a crash are repaired and half-made copies are removed.
- The seekable copy replaces the original only once it is complete and on disk.
