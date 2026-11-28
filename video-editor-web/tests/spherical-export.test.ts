import { createClip, type Clip, type Track } from '../src/domain/Track';
import { is360Export } from '../src/domain/sphericalExport';

const clip = (over: Partial<Clip> = {}): Clip => ({
  ...createClip({ name: 'c', sourceUri: 'file:///a.mp4', color: '#fff', sourceDurationMs: 10_000, startMs: 0 }),
  ...over,
});
const track = (clips: Clip[], over: Partial<Track> = {}): Track => ({
  id: 't', name: 'V', kind: 'video', visible: true, locked: false, clips, ...over,
});

describe('is360Export (RF-021)', () => {
  it('is true when the whole picture is 360 clips in 360 mode', () => {
    expect(is360Export([track([clip({ spherical: true }), clip({ spherical: true, startMs: 10_000 })])])).toBe(true);
  });
  it('is false for no clips, an ordinary clip, a flat cut, or a still in the mix', () => {
    expect(is360Export([])).toBe(false);
    expect(is360Export([track([clip({ spherical: true }), clip({ startMs: 10_000 })])])).toBe(false);
    expect(is360Export([track([clip({ spherical: true, sphericalFlat: true })])])).toBe(false);
    expect(is360Export([track([clip({ spherical: true }), clip({ image: true, startMs: 10_000 })])])).toBe(false);
  });
  it('ignores hidden tracks and audio', () => {
    const audio = track([clip()], { kind: 'audio' });
    const hidden = track([clip()], { visible: false });
    expect(is360Export([track([clip({ spherical: true })]), audio, hidden])).toBe(true);
  });
});
