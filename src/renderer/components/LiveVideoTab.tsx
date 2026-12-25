import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useCamera } from '../CameraContext';
import { onRecordingStatus, onStreamStatus } from '../lib/events';
import * as Player from '../lib/player';
import type { RecordingStatus } from '../../shared/types';

/** 75 seconds -> "01:15", one hour and more -> "1:00:00" */
function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const two = (n: number) => String(n).padStart(2, '0');
  const h = Math.floor(s / 3600);
  return `${h ? `${h}:` : ''}${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
}

export function LiveVideoTab() {
  const { selected } = useCamera();
  const ip = selected?.ip ?? null;
  const video = useRef<HTMLVideoElement>(null);
  const [running, setRunning] = useState(false);
  const [needsLogin, setNeedsLogin] = useState(false);
  const [status, setStatus] = useState('');
  const [isError, setIsError] = useState(false);
  const [user, setUser] = useState('');
  const [pass, setPass] = useState('');
  const [playing, setPlaying] = useState(false);
  const [rec, setRec] = useState<RecordingStatus>({ recording: false, saving: false, sound: false });
  const [now, setNow] = useState(0);
  // Sound of the camera's microphone in the live view. Off until asked for: a camera next to the speakers would howl.
  const [sound, setSound] = useState(false);
  useEffect(() => { window.api.settings.get<boolean>('liveSound').then((on) => setSound(on === true)).catch(() => {}); }, []);
  function toggleSound() {
    const on = !sound;
    setSound(on);
    window.api.settings.set('liveSound', on).catch(() => {});
  }

  useEffect(() => onRecordingStatus((s) => { setNow(Date.now()); setRec(s); }), []);
  useEffect(() => {
    if (!rec.startedAt) return;
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [rec.startedAt]);

  const say = (text: string, error = false) => { setStatus(text); setIsError(error); };

  // The selected camera changed or was removed: the old live view no longer applies.
  const lastIp = useRef(ip);
  useEffect(() => {
    if (lastIp.current === ip) return;
    lastIp.current = ip;
    Player.stop();
    window.api.stream.stop().catch(() => {});
    setRunning(false);
    setPlaying(false);
    setNeedsLogin(false);
    say('');
  }, [ip]);

  useEffect(() => onStreamStatus((ev) => {
    if (ev.state !== 'live') setPlaying(false); // until the player says the video is live (again)
    if (ev.port && ev.token) {
      if (video.current) Player.play({ video: video.current, port: ev.port, token: ev.token, onStatus: (s) => { setPlaying(s === 'live'); say(s, s.startsWith('error')); } });
      return;
    }
    switch (ev.state) {
      case 'auth-required':
        Player.stop();
        setNeedsLogin(true);
        setRunning(false);
        say('This camera needs a username and password.', true);
        break;
      case 'reconnecting':
        say('reconnecting');
        break;
      case 'error':
        Player.stop();
        setRunning(false);
        say(`error: ${ev.message || 'unknown'}`, true);
        break;
      case 'live':
        break; // the player reports live once video data actually arrives
      default:
        say(ev.message || ev.state);
    }
  }), []);

  useEffect(() => () => { Player.stop(); }, []);

  async function start() {
    if (!ip) { say('Select a camera in the discovery panel first.', true); return; }
    setRunning(true);
    setNeedsLogin(false);
    say('connecting');
    try {
      await window.api.stream.start(ip);
    } catch (err) {
      say(`error: ${(err as Error).message}`, true);
      setRunning(false);
    }
  }

  function stop() {
    Player.stop();
    window.api.stream.stop().catch(() => {});
    setRunning(false);
    setPlaying(false);
    setNeedsLogin(false);
    say('');
  }

  // The microphone in the recording, off until asked for. Separate from the Listen button, which is only for listening.
  useEffect(() => { window.api.settings.get<boolean>('recordSound').then((on) => setRec((r) => ({ ...r, sound: on === true }))).catch(() => {}); }, []);
  function toggleRecordSound() {
    const on = !rec.sound;
    setRec((r) => ({ ...r, sound: on }));
    window.api.recording.setSound(on).catch((err: Error) => setRec((r) => ({ ...r, error: err.message })));
  }

  function toggleRecording() {
    const call = rec.recording ? window.api.recording.stop() : window.api.recording.start();
    call.catch((err: Error) => setRec((r) => ({ ...r, error: err.message })));
  }

  // Full screen for the video. Esc leaves it. Needs a click (a user gesture) to start.
  function fullscreen() {
    const v = video.current;
    if (!v) return;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else v.requestFullscreen().catch((err: Error) => say(`Could not go full screen: ${err.message}`, true));
  }

  async function saveLogin(e: FormEvent) {
    e.preventDefault();
    try {
      await window.api.settings.setCredentials(user, pass);
      setPass('');
      await start();
    } catch (err) {
      say(`error: ${(err as Error).message}`, true);
    }
  }

  return (
    <div className="live-body">
      <div className="row">
        <button id="live-start" disabled={running} onClick={start}>Start</button>
        <button id="live-stop" disabled={!running} onClick={stop}>Stop</button>
        <button id="live-record" className={rec.recording ? 'danger' : undefined} disabled={!rec.recording && !playing} onClick={toggleRecording} title="Save the live video to a file, with the sound of the camera's microphone">{rec.recording ? '■ Stop recording' : '● Record'}</button>
        <button id="live-record-sound" aria-pressed={rec.sound} onClick={toggleRecordSound} title="Put the camera's microphone in the recording. You can switch this while recording: the file has no sound for the time it was off.">{rec.sound ? '🎙 Mic in recording: on' : '🎙 Mic in recording: off'}</button>
        <button id="live-sound" aria-pressed={sound} onClick={toggleSound} title="Hear the camera's microphone in the live view">{sound ? '🔊 Listen: on' : '🔇 Listen: off'}</button>
        <button id="live-full" onClick={fullscreen} title="Show the video full screen (Esc to leave, or double-click the video)">Full screen</button>
        <span id="live-camera" className="muted">{ip ? `Camera: ${ip}` : 'No camera selected'}</span>
      </div>
      {needsLogin && (
        <form id="live-auth" className="row" onSubmit={saveLogin}>
          <input placeholder="Username" autoComplete="off" value={user} onChange={(e) => setUser(e.target.value)} />
          <input type="password" placeholder="Password" autoComplete="off" value={pass} onChange={(e) => setPass(e.target.value)} />
          <button type="submit">Save and retry</button>
        </form>
      )}
      <video id="live-video" ref={video} muted={!sound} autoPlay playsInline onDoubleClick={fullscreen} />
      <p id="live-status" className={`muted${isError ? ' error' : ''}`} role="status">{status}</p>
      {(rec.recording || rec.saving || rec.file || rec.error) && (
        <div id="live-recording" className="row">
          {rec.recording && <span className="error">{rec.startedAt ? `● Recording ${clock(now - rec.startedAt)}${rec.sound ? '' : ' · without sound'}` : '● Waiting for video…'}</span>}
          {rec.saving && <span className="muted">Saving the recording…</span>}
          {rec.error && <span className="error" role="alert">{rec.error}</span>}
          {rec.file && <span className="muted">Saved: {rec.file}</span>}
          {rec.file && <button id="live-reveal" onClick={() => { window.api.recording.reveal().catch(() => {}); }}>Show in folder</button>}
        </div>
      )}
    </div>
  );
}
