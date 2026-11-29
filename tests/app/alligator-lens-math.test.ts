import {
  cameraDistance,
  headTransform,
  lerpPose,
  readingToPose,
  type LiveFace,
} from '../../src/app/screens/camera/alligatorLensMath';

const face: LiveFace = {
  cx: 0.3,
  cy: 0.4,
  w: 0.4,
  h: 0.5,
  yaw: 20,
  pitch: 10,
  roll: 15,
  eyeOpen: 0.9,
  mouth: 0.07,
  eyeAx: 0.2,
  eyeAy: 0.35,
  eyeBx: 0.4,
  eyeBy: 0.35,
  eyeW: 0.06,
};

describe('alligator lens math', () => {
  it('keeps the pose as seen on an unmirrored picture', () => {
    const p = readingToPose(face, false);
    expect(p).toMatchObject({ cx: 0.3, cy: 0.4, size: 0.4, yaw: 20, pitch: 10, roll: -15 });
    expect(p).toMatchObject({ ax: 0.2, bx: 0.4, ay: 0.35, ew: 0.06 });
    expect(p.jaw).toBeCloseTo(1);
  });

  it('flips x, yaw, roll and the eyes for a mirrored preview', () => {
    const p = readingToPose(face, true);
    expect(p.cx).toBeCloseTo(0.7);
    expect(p.yaw).toBe(-20);
    expect(p.roll).toBe(15);
    expect(p.ax).toBeCloseTo(0.8);
    expect(p.bx).toBeCloseTo(0.6);
  });

  it('keeps the jaw shut for a closed mouth and without lips', () => {
    expect(readingToPose({ ...face, mouth: 0.01 }, false).jaw).toBe(0);
    expect(readingToPose({ ...face, mouth: 0.037 }, false).jaw).toBeCloseTo(0.5);
    expect(readingToPose({ ...face, mouth: 0.3 }, false).jaw).toBe(1);
    expect(readingToPose({ ...face, mouth: -1 }, false).jaw).toBe(0);
  });

  it('smooths towards a new pose, starts on the first, and jumps when the eyes appear', () => {
    const a = readingToPose(face, false);
    const b = { ...a, cx: 0.7, ax: 0.3 };
    expect(lerpPose(null, b, 0.5)).toBe(b);
    const mid = lerpPose(a, b, 0.5);
    expect(mid.cx).toBeCloseTo(0.5);
    expect(mid.ax).toBeCloseTo(0.25);
    const blind = readingToPose({ ...face, eyeW: -1 }, false);
    expect(lerpPose(blind, b, 0.5).ax).toBe(0.3);
  });

  it('covers the whole head: wider than the face box, eyes well above its centre', () => {
    const p = { ...readingToPose(face, false), yaw: 0, pitch: 0, roll: 0 };
    const tr = headTransform(p, 1000, 1000);
    expect(tr.x).toBeCloseTo(-200);
    expect(tr.scale).toBeCloseTo(720); // 1.8 x the 400 px face box
    expect(tr.y).toBeCloseTo(100 + 400 * 0.45);
    expect(headTransform({ ...p, yaw: 60 }, 1000, 1000).rotY).toBeCloseTo(Math.PI / 3);
  });

  it('puts the camera where the z = 0 plane is one pixel per unit', () => {
    expect(cameraDistance(1000, 90)).toBeCloseTo(500);
  });
});
