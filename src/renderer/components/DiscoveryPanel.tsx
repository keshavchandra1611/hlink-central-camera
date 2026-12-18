import { useState, type FormEvent } from 'react';
import type { DiscoveredCamera } from '../../shared/types';
import { useCamera } from '../CameraContext';
import { byIp, isIdentifiedCamera } from '../lib/cameras';

type Tab = 'cams' | 'other';

function CameraCard({ cam, selected, onPick }: { cam: DiscoveredCamera; selected: boolean; onPick: () => void }) {
  return (
    <li className={`cam-card${selected ? ' selected' : ''}`} onClick={onPick}>
      <div className="cam-info">
        <span className="cam-ip">{cam.ip}</span>
        {cam.name && <span className="cam-name">{cam.name}</span>}
        {cam.uid && <span className="cam-uid">{cam.uid}</span>}
        {cam.mac && <span className="cam-uid">MAC {cam.mac}</span>}
        <div className="cam-tags">
          {cam.sources.map((s) => <span key={s} className="tag">{s}</span>)}
        </div>
      </div>
    </li>
  );
}

function SelectedBox() {
  const { selected, status, unselect } = useCamera();
  if (!selected) return null;
  return (
    <div id="disc-selected" className="found">
      <div className="sel-title">
        <span>Selected camera</span>
        <button type="button" className="sel-x" title="Unselect and forget this camera" aria-label="Unselect and forget this camera" onClick={() => { unselect().catch(() => {}); }}>×</button>
      </div>
      <div className="cam-info">
        <span className="cam-ip">{selected.ip}</span>
        {selected.name && <span className="cam-name">{selected.name}</span>}
        {selected.uid && <span className="cam-uid">{selected.uid}</span>}
        {selected.mac && <span className="cam-uid">MAC {selected.mac}</span>}
        {status && <span className={`cam-status ${status.ok ? 'ok' : 'bad'}`}>{status.text}</span>}
      </div>
    </div>
  );
}

export function DiscoveryPanel() {
  const { selected, select, found, setFound } = useCamera();
  const [tab, setTab] = useState<Tab>('cams');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [isError, setIsError] = useState(false);
  const [typedIp, setTypedIp] = useState('');

  async function run() {
    setBusy(true);
    setIsError(false);
    setStatus('Searching the network…');
    try {
      const { cameras, error } = await window.api.discovery.run();
      setFound(cameras);
      if (error) { setIsError(true); setStatus(error); }
      else setStatus(cameras.length ? `Found ${cameras.length}. Pick one.` : 'No cameras found.');
    } catch (err) {
      setIsError(true);
      setStatus(`error: ${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  // Connect to the address typed in the field: check that something answers there, then select it like a click in the list.
  async function connect(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setIsError(false);
    setStatus(`Looking for a camera at ${typedIp.trim()}…`);
    try {
      const r = await window.api.discovery.check(typedIp);
      if (!r.ok) { setIsError(true); setStatus(r.error); return; }
      const cam = r.value;
      setFound([...found.filter((c) => c.ip !== cam.ip), cam].sort((a, b) => byIp(a.ip, b.ip)));
      await select(cam);
      setTypedIp('');
      setStatus(cam.uid ? `Connected to ${cam.ip} (camera ${cam.uid}).` : `Connected to ${cam.ip}. It has a video port open but did not give a camera ID.`);
    } catch (err) {
      setIsError(true);
      setStatus(`error: ${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  // Identified cameras (answered with an ID) and other devices (only a video port) in two tabs.
  const cams = found.filter(isIdentifiedCamera);
  const others = found.filter((c) => !isIdentifiedCamera(c));
  // Stay on the current tab, unless it is empty and the other one has results.
  const active: Tab = (tab === 'cams' ? cams.length : others.length) ? tab : (cams.length || !others.length ? 'cams' : 'other');
  const shown = active === 'cams' ? cams : others;
  const isSelected = (c: DiscoveredCamera) => Boolean(selected && ((c.uid && c.uid === selected.uid) || (c.mac && c.mac === selected.mac) || c.ip === selected.ip));

  return (
    <section id="panel-discovery">
      <h2>3. Find on network</h2>
      <p className="muted">Your selected camera is kept on top. Click a camera below to select it, or type its IP address and click Connect.</p>
      <SelectedBox />
      <div className="row"><button id="disc-run" disabled={busy} onClick={run}>Discover</button></div>
      <form id="disc-connect" className="row" onSubmit={connect}>
        <input id="disc-ip" inputMode="decimal" autoComplete="off" spellCheck={false} placeholder="Camera IP, e.g. 192.168.1.50" aria-label="Camera IP address" value={typedIp} onChange={(e) => setTypedIp(e.target.value)} />
        <button id="disc-connect-btn" type="submit" disabled={busy || !typedIp.trim()} title="Check this address and select the camera there">Connect</button>
      </form>
      {found.length > 0 && (
        <div id="disc-tabs" className="tabs">
          <button type="button" className={`tab${active === 'cams' ? ' active' : ''}`} onClick={() => setTab('cams')}>Cameras ({cams.length})</button>
          <button
            type="button"
            className={`tab${active === 'other' ? ' active' : ''}`}
            title="Devices with a video port open that did not identify themselves as a camera"
            onClick={() => setTab('other')}
          >
            Other ({others.length})
          </button>
        </div>
      )}
      {shown.length > 0 && (
        <ul id="disc-cams" className="list">
          {shown.map((c) => (
            <CameraCard
              key={c.ip}
              cam={c}
              selected={isSelected(c)}
              onPick={() => { select(c).catch((e: Error) => { setIsError(true); setStatus(`error: ${e.message}`); }); }}
            />
          ))}
        </ul>
      )}
      <p id="disc-status" className={`muted${isError ? ' error' : ''}`} role="status">{status}</p>
    </section>
  );
}
