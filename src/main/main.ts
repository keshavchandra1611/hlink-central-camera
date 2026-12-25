import { app, BrowserWindow, ipcMain, safeStorage, nativeTheme, shell } from 'electron';
import path from 'node:path';
import { createSettings, type SettingsStore } from './settings';
import { checkCamera, discoverCameras } from './discovery';
import { createStreamController } from './stream/controller';
import { createStreamServer } from './stream/server';
import { detectEncoder, startFfmpeg, tidyMp4 } from './stream/ffmpeg';
import { createRecorder, repairRecordings } from './stream/recorder';
import { probeCodec, probePath } from './stream/rtsp';
import { createBleChooser } from './ble-chooser';
import { findCamera, searchRound } from './discovery/hds';
import { createCameraApi, PROFILES } from './camera/api';
import type { DetectionSettings, ImageSettings, Result, SetTimeRequest, SetVideoRequest, ThemeMode } from '../shared/types';

let mainWin: BrowserWindow | null = null;
let streamController: ReturnType<typeof createStreamController> | null = null;
let recorder: ReturnType<typeof createRecorder> | null = null;

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 960,
    minHeight: 640,
    title: 'Desk Camera',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.webContents.on('select-bluetooth-device', (event, deviceList, callback) => bleChooser.onSelect(event, deviceList, callback));
  mainWin = win;
  win.on('closed', () => {
    if (mainWin === win) mainWin = null;
    stopStream();
  });
  win.loadFile(path.join(__dirname, '../renderer/index.html')); // built by Vite (npm run build)
  return win;
}

ipcMain.handle('ping', () => 'pong');

const bleChooser = createBleChooser();
ipcMain.handle('ble:devices', () => bleChooser.list());
ipcMain.handle('ble:choose', (_e, id) => bleChooser.choose(id));
ipcMain.handle('ble:cancel', () => bleChooser.cancel());

let hdsRun = 0; // generation counter: a newer search/cancel stops older loops
ipcMain.handle('hds:find', async (_e, { uid, totalMs }: { uid?: string; totalMs?: number } = {}) => {
  const mine = ++hdsRun;
  const res = await findCamera({
    wantUid: uid,
    totalMs: totalMs || 90000,
    shouldStop: () => mine !== hdsRun,
    onRound: ({ round }) => {
      if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('hds:round', { round });
    },
  });
  return { device: res.device, rounds: res.rounds, cancelled: mine !== hdsRun };
});
ipcMain.handle('hds:cancel', () => { hdsRun += 1; });

ipcMain.handle('discovery:run', async () => {
  try {
    return await discoverCameras();
  } catch (err) {
    return { cameras: [], error: (err as Error).message };
  }
});

ipcMain.handle('discovery:check', async (_e, ip: unknown) => {
  try {
    return { ok: true, value: await checkCamera(ip) };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
});

let settings: SettingsStore;
function registerSettingsIpc(): void {
  settings = createSettings({ dir: app.getPath('userData'), safeStorage });
  ipcMain.handle('settings:get', (_e, key: string) => settings.get(key));
  ipcMain.handle('settings:set', (_e, key: string, value: unknown) => settings.set(key, value));
  ipcMain.handle('settings:setCredentials', (_e, user: string, pass: string) => settings.setCredentials(user, pass));
  ipcMain.handle('settings:getCredentials', () => settings.getCredentials());
  ipcMain.handle('settings:clear', () => {
    stopStream();
    hdsRun += 1; // cancel any running camera search
    const theme = settings.get('theme');
    settings.clear();
    if (recorder) recorder.setSound(false);
    if (theme) settings.set('theme', theme); // the look of the app is not camera data, keep it
  });

  // Theme: 'system' | 'light' | 'dark'. nativeTheme drives prefers-color-scheme in the window.
  const THEMES: ThemeMode[] = ['system', 'light', 'dark'];
  const savedTheme = settings.get('theme') as ThemeMode;
  nativeTheme.themeSource = THEMES.includes(savedTheme) ? savedTheme : 'system';
  ipcMain.handle('theme:get', () => nativeTheme.themeSource);
  ipcMain.handle('theme:set', (_e, mode: ThemeMode) => {
    if (!THEMES.includes(mode)) throw new Error('theme must be system, light or dark');
    nativeTheme.themeSource = mode;
    settings.set('theme', mode);
    return mode;
  });

  const recordingsDir = path.join(app.getPath('videos'), 'Desk Camera');
  void repairRecordings(recordingsDir, tidyMp4); // after a crash or power cut
  const rec = createRecorder({
    dir: recordingsDir,
    tidy: tidyMp4,
    send: (status) => {
      if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('recording:status', status);
    },
  });
  recorder = rec;
  ipcMain.handle('recording:start', () => rec.start());
  ipcMain.handle('recording:stop', () => rec.stop());
  rec.setSound(settings.get('recordSound') === true); // off until the user turns it on
  ipcMain.handle('recording:setSound', (_e, on: unknown) => {
    rec.setSound(on === true);
    settings.set('recordSound', on === true);
  });
  ipcMain.handle('recording:reveal', () => {
    const file = rec.lastFile();
    if (file) shell.showItemInFolder(file);
  });

  // The recorder gets the same video pieces as the live view.
  const startRecordable: typeof startFfmpeg = (url, opts = {}) => {
    rec.newStream();
    return startFfmpeg(url, {
      ...opts,
      onData: (chunk) => { opts.onData?.(chunk); rec.push(chunk); },
      onExit: (info) => { rec.endStream(true); opts.onExit?.(info); },
    });
  };

  streamController = createStreamController({
    makeServer: (hooks) => createStreamServer({ startFfmpeg: startRecordable, probeCodec, probeEncoder: detectEncoder, ...hooks }),
    send: (event) => {
      // The live view gave up, so the recording ends too. While reconnecting it waits and goes on in a new file.
      if (event.state === 'error' || event.state === 'auth-required') void rec.stop();
      if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('stream:status', event);
    },
    getCredentials: () => settings.getCredentials(),
    discover: discoverCameras,
    saveIp: (ip: string) => settings.set('lastCameraIp', ip),
    getPath: () => settings.get('rtspPath'),
    savePath: (p: string) => settings.set('rtspPath', p),
    probePath,
    // This computer cannot convert video: make the camera send H.264 (profile 1 = H264 main) so it can be copied as it is.
    useH264: async (ip) => {
      const creds = camCreds();
      const current = await cameraApi.getVideo(ip, creds);
      if (current.profile >= 0 && current.profile <= 2) return 'already';
      await cameraApi.setCodec(ip, { videomode: current.videomode, vinorm: current.vinorm, profile: 1 }, creds);
      return 'switched';
    },
  });
  ipcMain.handle('stream:start', async (_e, { ip }: { ip?: string } = {}) => {
    try {
      void rec.stop(); // a recording belongs to one live view
      await streamController!.start({ ip });
    } catch (err) {
      if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('stream:status', { state: 'error', message: (err as Error).message });
    }
  });
  ipcMain.handle('stream:stop', () => stopStream());

  // Camera settings (same calls as the camera's own web page). Writes only happen on an explicit Apply click.
  const cameraApi = createCameraApi();
  const camCreds = () => {
    const c = settings.getCredentials();
    return c ? { user: c.user, pass: c.pass } : { user: 'admin', pass: 'admin' }; // factory default
  };
  // Use the given/saved IP; if none is saved yet, ask the network once (UDP discovery) and remember it.
  const camIp = async (ip?: string): Promise<string> => {
    const known = ip || (settings.get('lastCameraIp') as string | null);
    if (known) return known;
    const found = (await searchRound({ durationMs: 4000 }))[0];
    if (!found || !found.ip) throw new Error('No camera selected and none answered on this network. Use the Find on network panel.');
    settings.set('lastCameraIp', found.ip);
    return found.ip;
  };
  const wrap = async <T>(fn: () => Promise<T>): Promise<Result<T>> => {
    try { return { ok: true, value: await fn() }; } catch (err) { return { ok: false, error: (err as Error).message }; }
  };
  ipcMain.handle('camera:getVideo', (_e, { ip }: { ip?: string } = {}) => wrap(async () => {
    const target = await camIp(ip);
    return { ip: target, video: await cameraApi.getVideo(target, camCreds()), profiles: PROFILES };
  }));
  ipcMain.handle('camera:setVideo', (_e, { ip, stream1, stream2, profile }: SetVideoRequest = {}) => wrap(async () => {
    const target = await camIp(ip);
    const creds = camCreds();
    const current = await cameraApi.getVideo(target, creds);
    const replies: string[] = [];
    if (stream1) replies.push(await cameraApi.setStream(target, 1, stream1, creds));
    if (stream2) replies.push(await cameraApi.setStream(target, 2, stream2, creds));
    if (profile !== undefined && Number.isInteger(profile) && profile !== current.profile) {
      replies.push(await cameraApi.setCodec(target, { videomode: current.videomode, vinorm: current.vinorm, profile }, creds));
    }
    return { replies };
  }));

  // One still picture, fetched on request (the app asks the camera; the camera never pushes).
  ipcMain.handle('camera:snapshot', (_e, { ip }: { ip?: string } = {}) => wrap(async () => {
    const target = await camIp(ip);
    const jpeg = await cameraApi.snapshot(target, camCreds());
    return { ip: target, capturedAt: Date.now(), jpeg };
  }));

  // Time zone, internet time and the camera's clock.
  ipcMain.handle('camera:getTime', (_e, { ip }: { ip?: string } = {}) => wrap(async () => {
    const target = await camIp(ip);
    return { ip: target, ...(await cameraApi.getTime(target, camCreds())) };
  }));
  ipcMain.handle('camera:setTime', (_e, { settings, fromComputer, ip }: SetTimeRequest) => wrap(async () => {
    const target = await camIp(ip);
    return { replies: [await cameraApi.setTime(target, settings, fromComputer, camCreds())] };
  }));

  // Change the camera's password. Saved in the app only after the camera accepted a login with the new one.
  ipcMain.handle('camera:setPassword', (_e, { newPassword, ip }: { newPassword: string; ip?: string }) => wrap(async () => {
    const target = await camIp(ip);
    const creds = camCreds();
    await cameraApi.changePassword(target, newPassword, creds);
    settings.setCredentials(creds.user, newPassword);
    return { user: creds.user };
  }));

  // Picture controls (flip, mirror, brightness...) and human detection. Writes only on an explicit Apply click.
  ipcMain.handle('camera:getImage', (_e, { ip }: { ip?: string } = {}) => wrap(async () => {
    const target = await camIp(ip);
    return { ip: target, ...(await cameraApi.getImage(target, camCreds())) };
  }));
  ipcMain.handle('camera:setImage', (_e, { image, ip }: { image: ImageSettings; ip?: string }) => wrap(async () => {
    const target = await camIp(ip);
    return { replies: await cameraApi.setImage(target, image, camCreds()) };
  }));
  ipcMain.handle('camera:getDetection', (_e, { ip }: { ip?: string } = {}) => wrap(async () => {
    const target = await camIp(ip);
    return { ip: target, detection: await cameraApi.getDetection(target, camCreds()) };
  }));
  ipcMain.handle('camera:setDetection', (_e, { detection, ip }: { detection: DetectionSettings; ip?: string }) => wrap(async () => {
    const target = await camIp(ip);
    return { replies: [await cameraApi.setDetection(target, detection, camCreds())] };
  }));
}

app.whenReady().then(() => {
  registerSettingsIpc();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

function stopStream(): void {
  if (streamController) streamController.stop();
  if (recorder) { void recorder.stop(); recorder.endStream(); }
}

// Quitting waits until a recording is saved, but never longer than this. The file plays even if it was not finished.
const MAX_QUIT_WAIT_MS = 30000;
let quitNow = false;
app.on('before-quit', (event) => {
  const saving = recorder?.busy() && !quitNow ? recorder : null;
  stopStream();
  if (!saving) return;
  event.preventDefault();
  void Promise.race([saving.stop(), new Promise((r) => setTimeout(r, MAX_QUIT_WAIT_MS))]).then(() => {
    quitNow = true;
    app.quit();
  });
});
app.on('will-quit', stopStream);

app.on('window-all-closed', () => {
  // Quit fully on window close (also on macOS in dev) so nothing stays in memory.
  if (process.platform !== 'darwin' || !app.isPackaged) app.quit();
});
