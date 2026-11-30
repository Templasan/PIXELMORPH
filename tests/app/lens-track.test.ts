import {
  eyesAt,
  poseAt,
  videoWindow,
  type PoseSample,
} from '../../src/app/screens/camera/lensTrack';
import type { LensPose } from '../../src/app/screens/camera/alligatorLensMath';

const pose = (cx: number): LensPose => ({
  cx,
  cy: 0.5,
  size: 0.4,
  yaw: 0,
  pitch: 0,
  roll: 0,
  jaw: 0,
  ax: 0.4,
  ay: 0.4,
  bx: 0.6,
  by: 0.4,
  ew: 0.06,
});

describe('lens track', () => {
  const poses: PoseSample[] = [
    { t: 100, pose: pose(0.2) },
    { t: 200, pose: pose(0.4) },
    { t: 300, pose: null },
    { t: 400, pose: pose(0.8) },
  ];

  it('has no head before the first detection or while the face is lost', () => {
    expect(poseAt(poses, 50)).toBeNull();
    expect(poseAt(poses, 350)).toBeNull();
  });

  it('slides between two detections', () => {
    expect(poseAt(poses, 150)?.cx).toBeCloseTo(0.3);
    expect(poseAt(poses, 200)?.cx).toBeCloseTo(0.4);
  });

  it('holds the last pose before a loss, and drops it after a long gap', () => {
    expect(poseAt(poses, 250)?.cx).toBeCloseTo(0.4);
    expect(poseAt(poses, 1300)?.cx).toBeCloseTo(0.8);
    expect(poseAt(poses, 1500)).toBeNull();
  });

  it('takes the newest eye crops cut by then', () => {
    const a = new Uint8Array([1]);
    const b = new Uint8Array([2]);
    const eyes = [
      { t: 100, bytes: a },
      { t: 300, bytes: b },
    ];
    expect(eyesAt(eyes, 50)).toBeNull();
    expect(eyesAt(eyes, 250)).toBe(a);
    expect(eyesAt(eyes, 300)).toBe(b);
    expect(eyesAt(eyes, 2000)).toBeNull();
  });

  it('finds a 9:16 video as the middle band of a 3:4 picture, and a 3:4 one as all of it', () => {
    expect(videoWindow(3 / 4, 540, 960)).toEqual({ w: 720, h: 960, x: 90, y: 0 });
    expect(videoWindow(3 / 4, 540, 720)).toEqual({ w: 540, h: 720, x: 0, y: 0 });
    expect(videoWindow(3 / 4, 600, 600)).toEqual({ w: 600, h: 800, x: 0, y: 100 });
  });
});
