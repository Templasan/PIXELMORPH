import { describe, expect, it } from 'vitest';
import { createClip, type Track } from '../src/domain/Track';
import { edgeHasTransition } from '../src/domain/transitions';

const a = createClip({ name: 'a', sourceUri: 'a.mp4', color: '#fff', startMs: 0, sourceDurationMs: 6000 });
const b = {
  ...createClip({ name: 'b', sourceUri: 'b.mp4', color: '#fff', startMs: 6000, sourceDurationMs: 8000 }),
  transitionIn: { type: 'fade' as const, durationMs: 500 },
};
const track = { id: 'v1', kind: 'video', clips: [a, b] } as unknown as Track;

describe('edgeHasTransition', () => {
  it('is true at both edges of the join, false elsewhere', () => {
    expect(edgeHasTransition(track, b, 'in')).toBe(true);
    expect(edgeHasTransition(track, a, 'out')).toBe(true);
    expect(edgeHasTransition(track, a, 'in')).toBe(false);
    expect(edgeHasTransition(track, b, 'out')).toBe(false);
  });
  it('is false once the clips are apart', () => {
    const apart = { ...track, clips: [a, { ...b, startMs: 7000 }] } as Track;
    expect(edgeHasTransition(apart, apart.clips[1], 'in')).toBe(false);
  });
});
