import type { RecordingStatus, StreamStatus } from '../../shared/types';

// The preload bridge can only add listeners, never remove them. Register once, then fan out to subscribers.
function fan<T>(register: (cb: (value: T) => void) => void) {
  const subs = new Set<(value: T) => void>();
  let started = false;
  return (cb: (value: T) => void): (() => void) => {
    if (!started) {
      started = true;
      register((value) => subs.forEach((s) => s(value)));
    }
    subs.add(cb);
    return () => { subs.delete(cb); };
  };
}

export const onStreamStatus = fan<StreamStatus>((cb) => window.api.stream.onStatus(cb));
export const onRecordingStatus = fan<RecordingStatus>((cb) => window.api.recording.onStatus(cb));
export const onHdsRound = fan<{ round: number }>((cb) => window.api.hds.onRound(cb));
