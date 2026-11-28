import {
  counterRotationDeg,
  frameTransform,
  scaleAdjustments,
} from '../../src/app/screens/camera/liveFilterMath';
import { FILTER_PRESETS } from '../../src/app/screens/camera/cameraFormat';

describe('live filter math', () => {
  it('scales every adjustment by intensity', () => {
    const vivid = FILTER_PRESETS[1].adjustments;
    const half = scaleAdjustments(vivid, 50);
    expect(half.saturacao).toBe(vivid.saturacao / 2);
    expect(scaleAdjustments(vivid, 100)).toEqual(vivid);
    expect(scaleAdjustments(vivid, 0).saturacao).toBe(0);
  });

  it('maps orientation to a counter-rotation', () => {
    expect(counterRotationDeg('right')).toBe(-90);
    expect(counterRotationDeg('left')).toBe(90);
    expect(counterRotationDeg('down')).toBe(180);
    expect(counterRotationDeg('up')).toBe(0);
  });

  it('contains a rotated landscape buffer in a portrait canvas and mirrors on request', () => {
    const t = frameTransform({ w: 1024, h: 768, turn: -90, mirrored: true }, 768, 1024);
    expect(t[2]).toEqual({ scale: 1 });
    expect(t[3]).toEqual({ scaleX: -1 });
    expect(t[0]).toEqual({ translateX: 384 });
  });
});
