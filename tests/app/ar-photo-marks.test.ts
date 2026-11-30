import { arPhotoMarks } from '../../src/app/screens/camera/arPhotoMarks';
import type { ARAnchor } from '../../src/modules/camera/ar/ARTypes';

const anchor = (id: string, over: Partial<ARAnchor> = {}): ARAnchor => ({
  id,
  type: 'circle',
  x: 0.5,
  y: 0.5,
  scale: 1,
  rotation: 0,
  color: '#3A8FDE',
  visible: true,
  nonce: 1,
  ...over,
});

// A 400 x 800 dp screen with a 3:4 picture (533 dp tall) centred in it.
const screen = { width: 400, height: 800, frameH: 533, frameTop: 133.5 };

describe('AR marks on a photo', () => {
  it('puts a tracked anchor where the tracker saw it, sized against the screen width', () => {
    const marks = arPhotoMarks(
      [anchor('a', { scale: 2 })],
      [{ id: 'a', nonce: 1, u: 0.25, v: 0.75, state: 'tracking' }],
      false,
      screen,
      false
    );
    expect(marks).toEqual([
      { type: 'circle', u: 0.25, v: 0.75, size: 112 / 400, rotation: 0, color: '#3A8FDE' },
    ]);
  });

  it('leaves out a lost anchor, a stale one and a hidden one', () => {
    const marks = arPhotoMarks(
      [anchor('lost'), anchor('old', { nonce: 2 }), anchor('hidden', { visible: false })],
      [
        { id: 'lost', nonce: 1, u: 0.5, v: 0.5, state: 'lost' },
        { id: 'old', nonce: 1, u: 0.5, v: 0.5, state: 'tracking' },
        { id: 'hidden', nonce: 1, u: 0.5, v: 0.5, state: 'tracking' },
      ],
      false,
      screen,
      false
    );
    expect(marks).toEqual([]);
  });

  it('without the tracker, maps the screen place into the picture and drops what is outside', () => {
    const marks = arPhotoMarks(
      [anchor('in', { type: 'text', x: 0.2, y: 0.5 }), anchor('above', { y: 0.05 })],
      undefined,
      true,
      screen,
      false
    );
    expect(marks).toHaveLength(1);
    expect(marks[0].u).toBeCloseTo(0.2);
    expect(marks[0].v).toBeCloseTo(0.5);
    expect(marks[0].text).toBe('Texto');
  });

  it('mirrors across when the photo is the mirror of the preview', () => {
    const [m] = arPhotoMarks(
      [anchor('a', { rotation: 30 })],
      [{ id: 'a', nonce: 1, u: 0.2, v: 0.4, state: 'tracking' }],
      false,
      screen,
      true
    );
    expect(m.u).toBeCloseTo(0.8);
    expect(m.rotation).toBe(-30);
  });
});
