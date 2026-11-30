import { memo, useEffect, useRef, type MutableRefObject } from 'react';
import { StyleSheet } from 'react-native';
import { GLView, type ExpoWebGLRenderingContext } from 'expo-gl';
import { lerpPose, type LensPose } from './alligatorLensMath';
import { createAlligatorScene, type AlligatorScene } from './alligatorScene';
import type { EyeCrops, LensCapture } from './useAlligatorLens';

/** Share of the remaining way to the detected pose covered each frame. */
const EASE = 0.5;

interface Props {
  target: MutableRefObject<LensPose | null>;
  capture: MutableRefObject<LensCapture | null>;
  /** The user's eyes, cut from the camera frames, worn on the head's eyes. */
  crops: MutableRefObject<EyeCrops>;
  width: number;
  height: number;
}

function settled(a: LensPose | null, b: LensPose | null) {
  if (!a || !b) return a === b;
  return (
    Math.abs(a.cx - b.cx) < 1e-4 &&
    Math.abs(a.cy - b.cy) < 1e-4 &&
    Math.abs(a.size - b.size) < 1e-4 &&
    Math.abs(a.yaw - b.yaw) < 0.05 &&
    Math.abs(a.pitch - b.pitch) < 0.05 &&
    Math.abs(a.roll - b.roll) < 0.05 &&
    Math.abs(a.jaw - b.jaw) < 0.01
  );
}

/**
 * The 3D alligator over the preview: three.js on a transparent GL view. A frame loop on the JS
 * thread eases towards the detected pose and draws only while something moved or new eyes came.
 */
const AlligatorLens = memo(function AlligatorLens({
  target,
  capture,
  crops,
  width,
  height,
}: Props) {
  const stop = useRef<(() => void) | null>(null);
  useEffect(() => () => stop.current?.(), []);

  const onContextCreate = async (gl: ExpoWebGLRenderingContext) => {
    let scene: AlligatorScene;
    let closed = false;
    stop.current = () => {
      closed = true;
    };
    try {
      scene = await createAlligatorScene(gl, width, height);
    } catch (e) {
      // A GL the renderer rejects leaves the camera working, just without the head.
      console.log('PM_LENS_GL_ERROR', String(e));
      return;
    }
    if (closed) {
      scene.dispose();
      return;
    }
    let shown: LensPose | null = null;
    let dirty = true;
    let eyesVersion = -1;
    let drawnAt = 0;
    let drawCost = 0;
    let frame = 0;
    const tick = () => {
      const goal = target.current;
      const next = goal ? lerpPose(shown, goal, EASE) : null;
      const moved = !settled(shown, next);
      shown = moved ? next : goal;
      const eyes = crops.current;
      const newEyes = eyes.version !== eyesVersion;
      if (newEyes) {
        eyesVersion = eyes.version;
        scene.setEyes(shown && shown.ew > 0 ? eyes.bytes : null);
      }
      dirty = dirty || moved || newEyes;
      const now = Date.now();
      // Leave the JS thread at least half free for the face detector: drawing every frame on the
      // A11 starved it (400 ms per face instead of 60 while recording).
      if (dirty && now - drawnAt >= drawCost * 2) {
        try {
          scene.render(shown);
          gl.endFrameEXP();
          drawnAt = Date.now();
          drawCost = drawCost * 0.8 + (drawnAt - now) * 0.2;
          dirty = false;
        } catch (e) {
          console.log('PM_LENS_GL_ERROR', String(e));
          return; // stop the loop: one bad draw would repeat every frame
        }
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    capture.current = async () => {
      try {
        scene.render(shown);
        const snap = await GLView.takeSnapshotAsync(gl, { format: 'png' });
        if (typeof snap.uri !== 'string') return null;
        // Skia reads file:// URIs; the snapshot may come back as a bare path.
        const uri = snap.uri.startsWith('/') ? `file://${snap.uri}` : snap.uri;
        return { uri, width, height };
      } catch (e) {
        console.log('PM_LENS_SNAPSHOT_ERROR', String(e));
        return null;
      } finally {
        gl.endFrameEXP();
      }
    };
    stop.current = () => {
      cancelAnimationFrame(frame);
      capture.current = null;
      scene.dispose();
    };
  };

  return (
    <GLView
      style={[StyleSheet.absoluteFill, { width, height }]}
      pointerEvents="none"
      onContextCreate={onContextCreate}
    />
  );
});

export default AlligatorLens;
