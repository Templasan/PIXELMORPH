import type { TrackOutput } from './arFrameTracking';

/** Latest tracking output, read by the AR layers without re-rendering the whole camera screen. */
export function createTrackStore() {
  let value: TrackOutput | null = null;
  const subs = new Set<() => void>();
  return {
    get: () => value,
    set(v: TrackOutput | null) {
      value = v;
      subs.forEach((f) => f());
    },
    subscribe(f: () => void) {
      subs.add(f);
      return () => {
        subs.delete(f);
      };
    },
  };
}
export type TrackStore = ReturnType<typeof createTrackStore>;
