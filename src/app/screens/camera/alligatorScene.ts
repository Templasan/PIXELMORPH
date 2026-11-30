import * as THREE from 'three';
import { Asset } from 'expo-asset';
import * as FileSystem from 'expo-file-system/legacy';
import type { ExpoWebGLRenderingContext } from 'expo-gl';
import { AlphaType, ColorType, Skia } from '@shopify/react-native-skia';
import { cameraDistance, headTransform, type LensPose } from './alligatorLensMath';
import { CROP_H, CROP_W } from './lensEyeCrop';
import model from '../../../../assets/lens/alligator.json';

/**
 * The alligator head lens: a real 3D model (scripts/build-alligator-lens.py turns the source into
 * rigid head and jaw parts in model units, origin between the eyes once shifted, snout towards +z),
 * drawn with three.js on an expo-gl context. It wears the user's own eyes (colour crops cut on the
 * frame thread, see lensEyeCrop) on two small plates at its eye joints, so they turn with the head.
 * Model: "ALLIGATOR - Realistic 3D Model (DEMO FREE)" by WildMesh 3D, CC BY-NC 4.0.
 */

const FOV = 30;
/** How far the jaw drops when the user's mouth is wide open (radians). */
const JAW_DROP = 0.45;
/** Eye plate width against the gap between the eyes: 0.42 matched the sockets but read as tiny. */
const EYE_SIZE = 1.05;
const MESH = require('../../../../assets/lens/alligator.bin');
const SKIN = require('../../../../assets/lens/alligator-skin.jpg');

export interface AlligatorScene {
  /** Draws the head at `pose`, or nothing for null. The caller ends the GL frame. */
  render(pose: LensPose | null): void;
  /** New eye crops (RGBA, left eye on screen first), or null to hide the plates. */
  setEyes(bytes: Uint8Array | null): void;
  /**
   * Offscreen scenes only: draws `pose` into the scene's own target and returns its pixels,
   * RGBA premultiplied, bottom row first (GL order). For the lens video.
   */
  renderPixels(pose: LensPose | null): Uint8Array;
  dispose(): void;
}

function base64ToBytes(b64: string): ArrayBuffer {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

async function localUri(module: number) {
  const asset = Asset.fromModule(module);
  await asset.downloadAsync();
  if (!asset.localUri) throw new Error('lens asset unavailable');
  return asset.localUri;
}

/**
 * The skin as raw RGBA pixels: Skia decodes the JPEG, three uploads the bytes. expo-gl did not take
 * the file itself (both its raw-data and its image paths left the head black on the phones).
 */
async function skinTexture(uri: string) {
  const image = Skia.Image.MakeImageFromEncoded(await Skia.Data.fromURI(uri));
  if (!image) throw new Error('lens skin undecodable');
  const width = image.width();
  const height = image.height();
  const pixels = image.readPixels(0, 0, {
    width,
    height,
    colorType: ColorType.RGBA_8888,
    alphaType: AlphaType.Unpremul,
  });
  image.dispose();
  if (!(pixels instanceof Uint8Array)) throw new Error('lens skin unreadable');
  const texture = new THREE.DataTexture(
    pixels as Uint8Array<ArrayBuffer>,
    width,
    height,
    THREE.RGBAFormat,
    THREE.UnsignedByteType
  );
  texture.flipY = false; // glTF UVs
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  return texture;
}

async function loadHead() {
  const bytes = base64ToBytes(
    await FileSystem.readAsStringAsync(await localUri(MESH), {
      encoding: FileSystem.EncodingType.Base64,
    })
  );
  const material = new THREE.MeshLambertMaterial({ map: await skinTexture(await localUri(SKIN)) });
  const eyeL = model.pivots.eyeL;
  const eyeR = model.pivots.eyeR;
  const eyeMid = new THREE.Vector3(
    (eyeL[0] + eyeR[0]) / 2,
    (eyeL[1] + eyeR[1]) / 2,
    (eyeL[2] + eyeR[2]) / 2
  );
  // Inner group: the model shifted so the point between its eyes is the origin.
  const inner = new THREE.Group();
  inner.position.copy(eyeMid).negate();
  const jaw = new THREE.Group();
  const pivot = new THREE.Vector3(...(model.pivots.jaw as [number, number, number]));
  jaw.position.copy(pivot);
  inner.add(jaw);
  const geometries: THREE.BufferGeometry[] = [];
  for (const part of model.parts) {
    const geometry = new THREE.BufferGeometry();
    const position = new Float32Array(bytes, part.position, part.vertices * 3);
    geometry.setAttribute('position', new THREE.BufferAttribute(position, 3));
    geometry.setAttribute(
      'normal',
      new THREE.BufferAttribute(new Float32Array(bytes, part.normal, part.vertices * 3), 3)
    );
    geometry.setAttribute(
      'uv',
      new THREE.BufferAttribute(new Float32Array(bytes, part.uv, part.vertices * 2), 2)
    );
    geometry.setIndex(
      new THREE.BufferAttribute(new Uint16Array(bytes, part.index, part.triangles * 3), 1)
    );
    const mesh = new THREE.Mesh(geometry, material);
    if (part.name === 'jaw') {
      // Jaw vertices are stored in model space; inside the jaw group they hang from the pivot.
      mesh.position.copy(pivot).negate();
      jaw.add(mesh);
    } else inner.add(mesh);
    geometries.push(geometry);
  }
  const head = new THREE.Group();
  head.add(inner);
  // The user's eyes on plates at the eye joints, drawn over the head (the owner wanted them big and
  // never hidden in the sockets). The model's +x is its left eye, which faces the viewer's right:
  // the screen-left crop goes on its right eye.
  const gap = Math.hypot(eyeL[0] - eyeR[0], eyeL[1] - eyeR[1], eyeL[2] - eyeR[2]);
  const plateW = gap * EYE_SIZE;
  const plate = new THREE.PlaneGeometry(plateW, plateW * (CROP_H / CROP_W));
  const plates = [eyeR, eyeL].map((at) => {
    const texture = new THREE.DataTexture(
      new Uint8Array(CROP_W * CROP_H * 4),
      CROP_W,
      CROP_H,
      THREE.RGBAFormat,
      THREE.UnsignedByteType
    );
    texture.magFilter = THREE.LinearFilter;
    texture.minFilter = THREE.LinearFilter;
    // Rows come top first; flip in the UVs (expo-gl ignores some pixelStorei flags).
    texture.repeat.set(1, -1);
    texture.offset.set(0, 1);
    const mat = new THREE.MeshBasicMaterial({ map: texture, transparent: true, depthTest: false });
    const mesh = new THREE.Mesh(plate, mat);
    mesh.renderOrder = 10;
    mesh.position.set(at[0], at[1], at[2] + gap * 0.12);
    mesh.visible = false;
    inner.add(mesh);
    return { mesh, texture, mat };
  });
  return { head, jaw, plates, plate, material, geometries };
}

/** three.js on an expo-gl context, sized in the view's own points (the pose fractions refer to them). */
export async function createAlligatorScene(
  gl: ExpoWebGLRenderingContext,
  width: number,
  height: number,
  /** Draw into a width x height target instead of the view (a headless context has no view). */
  offscreen = false
): Promise<AlligatorScene> {
  const canvas = {
    width: gl.drawingBufferWidth,
    height: gl.drawingBufferHeight,
    style: {},
    clientHeight: gl.drawingBufferHeight,
    addEventListener: () => {},
    removeEventListener: () => {},
  } as unknown as HTMLCanvasElement;
  // three sets UNPACK_COLORSPACE_CONVERSION on every texture upload; expo-gl does not know it and
  // logs a warning each time (twice per eye update): skip it.
  const pixelStorei = gl.pixelStorei.bind(gl);
  gl.pixelStorei = (pname: number, param: number | boolean) => {
    if (pname !== 0x9243) pixelStorei(pname, param as number);
  };
  const renderer = new THREE.WebGLRenderer({
    canvas,
    context: gl as unknown as WebGLRenderingContext,
    alpha: true,
    antialias: false,
  });
  renderer.setPixelRatio(1);
  renderer.setSize(gl.drawingBufferWidth, gl.drawingBufferHeight, false);
  renderer.setClearColor(0x000000, 0);
  // expo-gl returns no shader info log; three's check then crashed on log.trim().
  renderer.debug.checkShaderErrors = false;
  const target = offscreen ? new THREE.WebGLRenderTarget(width, height) : null;
  const pixels = offscreen ? new Uint8Array(width * height * 4) : new Uint8Array(0);

  const scene = new THREE.Scene();
  scene.add(new THREE.HemisphereLight(0xffffff, 0x404030, 2.4));
  const sun = new THREE.DirectionalLight(0xffffff, 2.0);
  sun.position.set(0.3, 1, 1);
  scene.add(sun);

  const distance = cameraDistance(height, FOV);
  const camera = new THREE.PerspectiveCamera(FOV, width / height, distance / 10, distance * 10);
  camera.position.set(0, 0, distance);

  const { head, jaw, plates, plate, material, geometries } = await loadHead();
  scene.add(head);

  const place = (pose: LensPose | null) => {
    head.visible = !!pose;
    if (!pose) return;
    const tr = headTransform(pose, width, height);
    head.position.set(tr.x, tr.y, 0);
    head.scale.setScalar(tr.scale);
    head.rotation.set(tr.rotX, tr.rotY, tr.rotZ, 'YXZ');
    jaw.rotation.x = pose.jaw * JAW_DROP;
  };

  return {
    render(pose) {
      place(pose);
      renderer.render(scene, camera);
    },
    renderPixels(pose) {
      if (!target) throw new Error('renderPixels needs an offscreen scene');
      place(pose);
      renderer.setRenderTarget(target);
      renderer.clear();
      renderer.render(scene, camera);
      renderer.readRenderTargetPixels(target, 0, 0, width, height, pixels);
      renderer.setRenderTarget(null);
      return pixels;
    },
    setEyes(bytes) {
      const size = CROP_W * CROP_H * 4;
      plates.forEach((p, i) => {
        p.mesh.visible = !!bytes;
        if (!bytes) return;
        (p.texture.image.data as unknown as Uint8Array).set(
          bytes.subarray(i * size, (i + 1) * size)
        );
        p.texture.needsUpdate = true;
      });
    },
    dispose() {
      geometries.forEach((g) => g.dispose());
      plate.dispose();
      plates.forEach((p) => {
        p.texture.dispose();
        p.mat.dispose();
      });
      material.map?.dispose();
      material.dispose();
      target?.dispose();
      renderer.dispose();
    },
  };
}
