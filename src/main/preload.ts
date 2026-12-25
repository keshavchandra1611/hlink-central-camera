import { contextBridge, ipcRenderer } from 'electron';
import type { Api } from '../shared/types';

const api: Api = {
  ping: () => ipcRenderer.invoke('ping'),
  ble: {
    devices: () => ipcRenderer.invoke('ble:devices'),
    choose: (deviceId) => ipcRenderer.invoke('ble:choose', deviceId),
    cancel: () => ipcRenderer.invoke('ble:cancel'),
  },
  theme: {
    get: () => ipcRenderer.invoke('theme:get'),
    set: (mode) => ipcRenderer.invoke('theme:set', mode),
  },
  camera: {
    getVideo: (ip) => ipcRenderer.invoke('camera:getVideo', { ip }),
    setVideo: (payload) => ipcRenderer.invoke('camera:setVideo', payload),
    snapshot: (ip) => ipcRenderer.invoke('camera:snapshot', { ip }),
    getTime: (ip) => ipcRenderer.invoke('camera:getTime', { ip }),
    setTime: (payload) => ipcRenderer.invoke('camera:setTime', payload),
    setPassword: (newPassword, ip) => ipcRenderer.invoke('camera:setPassword', { newPassword, ip }),
    getImage: (ip) => ipcRenderer.invoke('camera:getImage', { ip }),
    setImage: (image, ip) => ipcRenderer.invoke('camera:setImage', { image, ip }),
    getDetection: (ip) => ipcRenderer.invoke('camera:getDetection', { ip }),
    setDetection: (detection, ip) => ipcRenderer.invoke('camera:setDetection', { detection, ip }),
  },
  hds: {
    find: (uid, totalMs) => ipcRenderer.invoke('hds:find', { uid, totalMs }),
    cancel: () => ipcRenderer.invoke('hds:cancel'),
    onRound: (cb) => { ipcRenderer.on('hds:round', (_e, info) => cb(info)); },
  },
  discovery: {
    run: () => ipcRenderer.invoke('discovery:run'),
    check: (ip) => ipcRenderer.invoke('discovery:check', ip),
  },
  stream: {
    start: (ip) => ipcRenderer.invoke('stream:start', { ip }),
    stop: () => ipcRenderer.invoke('stream:stop'),
    onStatus: (cb) => { ipcRenderer.on('stream:status', (_e, status) => cb(status)); },
  },
  recording: {
    start: () => ipcRenderer.invoke('recording:start'),
    stop: () => ipcRenderer.invoke('recording:stop'),
    setSound: (on) => ipcRenderer.invoke('recording:setSound', on),
    reveal: () => ipcRenderer.invoke('recording:reveal'),
    onStatus: (cb) => { ipcRenderer.on('recording:status', (_e, status) => cb(status)); },
  },
  settings: {
    get: (key) => ipcRenderer.invoke('settings:get', key),
    set: (key, value) => ipcRenderer.invoke('settings:set', key, value),
    setCredentials: (user, pass) => ipcRenderer.invoke('settings:setCredentials', user, pass),
    getCredentials: () => ipcRenderer.invoke('settings:getCredentials'),
    clear: () => ipcRenderer.invoke('settings:clear'),
  },
};

contextBridge.exposeInMainWorld('api', api);
