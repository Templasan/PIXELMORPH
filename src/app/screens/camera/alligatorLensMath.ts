// Pure math of the alligator lens: no three.js or GL, so Jest can run it.

/** What the native detector reports for one frame: box, eyes and angles in the upright, unmirrored picture. */
export interface LiveFace {
  /** Box centre and size, 0..1 of the upright picture. */
  cx: number;
  cy: number;
  w: number;
  h: number;
  /** ML Kit Euler angles in degrees: yaw + turns to the image's right, pitch + looks up, roll + is counter-clockwise. */
  yaw: number;
  pitch: number;
  roll: number;
  /** Mean eye-open probability, or -1 when unknown. */
  eyeOpen: number;
  /** Gap between the inner lip edges, as a fraction of the face height, or -1 when unknown. */
  mouth: number;
  /** The two eye centres (0..1 of the picture) and their mean width (0..1 of its width); -1 when unknown. */
  eyeAx: number;
  eyeAy: number;
  eyeBx: number;
  eyeBy: number;
  eyeW: number;
}

/** The head's pose in canvas terms (what the viewer sees, mirror already applied). */
export interface LensPose {
  /** Face centre as a fraction of the canvas width / height. */
  cx: number;
  cy: number;
  /** Face width as a fraction of the canvas width. */
  size: number;
  /** Degrees: yaw + turns to the canvas right, pitch + looks up, roll + is clockwise on screen. */
  yaw: number;
  pitch: number;
  roll: number;
  /** 0 shut .. 1 wide open. */
  jaw: number;
  /** Eye centres as canvas fractions and eye width as a fraction of the canvas width; ew < 0 = unknown. */
  ax: number;
  ay: number;
  bx: number;
  by: number;
  ew: number;
}

export function clamp(v: number, lo: number, hi: number) {
  return Math.max(lo, Math.min(hi, v));
}

/** Detector reading -> pose on the canvas; `mirrored`: the preview is the detector's picture flipped. */
export function readingToPose(r: LiveFace, mirrored: boolean): LensPose {
  const x = (v: number) => (mirrored ? 1 - v : v);
  const eyes = r.eyeW > 0;
  return {
    cx: x(r.cx),
    cy: r.cy,
    size: r.w,
    yaw: clamp(mirrored ? -r.yaw : r.yaw, -60, 60),
    pitch: clamp(r.pitch, -40, 40),
    roll: clamp(mirrored ? r.roll : -r.roll, -90, 90),
    // A closed mouth reads a hair above 0; the owner found 0.12 for "wide open" needed a huge
    // mouth, so the jaw is fully open at about 6% of the face height.
    jaw: r.mouth < 0 ? 0 : clamp((r.mouth - 0.012) / 0.05, 0, 1),
    ax: eyes ? x(r.eyeAx) : -1,
    ay: eyes ? r.eyeAy : -1,
    bx: eyes ? x(r.eyeBx) : -1,
    by: eyes ? r.eyeBy : -1,
    ew: eyes ? r.eyeW : -1,
  };
}

/** Moves `a` a fraction `k` of the way to `b`: the smoothing and the per-frame easing. Eyes that
 * appear or vanish jump instead of sliding in from -1. */
export function lerpPose(a: LensPose | null, b: LensPose, k: number): LensPose {
  if (!a) return b;
  const mix = (u: number, v: number) => u + (v - u) * k;
  const eyes = a.ew > 0 && b.ew > 0;
  return {
    cx: mix(a.cx, b.cx),
    cy: mix(a.cy, b.cy),
    size: mix(a.size, b.size),
    yaw: mix(a.yaw, b.yaw),
    pitch: mix(a.pitch, b.pitch),
    roll: mix(a.roll, b.roll),
    jaw: mix(a.jaw, b.jaw),
    ax: eyes ? mix(a.ax, b.ax) : b.ax,
    ay: eyes ? mix(a.ay, b.ay) : b.ay,
    bx: eyes ? mix(a.bx, b.bx) : b.bx,
    by: eyes ? mix(a.by, b.by) : b.by,
    ew: eyes ? mix(a.ew, b.ew) : b.ew,
  };
}

/**
 * Where the 3D head goes in a scene whose units are canvas pixels, origin at the canvas centre, y up
 * (the perspective camera is set so the z = 0 plane maps 1:1 to the canvas). The model's origin is
 * the midpoint of its eyes and it is one unit wide. It is drawn 1.8 times as wide as the face box,
 * its eyes 0.45 of the box above the box centre, so the skull covers the hair (1.5 and 0.33 left it
 * showing) and the neck the chin; the user's eyes are then moved onto its eyes (see eyePairs).
 */
export function headTransform(p: LensPose, canvasW: number, canvasH: number) {
  const rad = Math.PI / 180;
  const faceW = p.size * canvasW;
  return {
    x: (p.cx - 0.5) * canvasW,
    y: (0.5 - p.cy) * canvasH + faceW * 0.45,
    scale: faceW * 1.8,
    // three.js: +y turns the front (+z) towards +x, +x turns it down, +z turns it counter-clockwise.
    rotX: -p.pitch * rad,
    rotY: p.yaw * rad,
    rotZ: -p.roll * rad,
  };
}

/** Camera distance that maps the z = 0 plane 1:1 to a canvas `canvasH` pixels tall, for a vertical fov in degrees. */
export function cameraDistance(canvasH: number, fovDeg: number) {
  return canvasH / 2 / Math.tan((fovDeg * Math.PI) / 360);
}
