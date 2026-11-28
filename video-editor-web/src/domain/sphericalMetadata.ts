/**
 * RF-021: what tells a player an mp4 is a 360 video: Google's Spherical Video V1 box, in the video
 * track. Only the moov box grows. When it is the last thing in the file no offset moves; when it
 * comes before the media data, every chunk offset moves by what was added (`shiftOffsets`).
 */
const UUID = [0xff, 0xcc, 0x82, 0x63, 0xf8, 0x55, 0x4a, 0x93, 0x88, 0x14, 0x58, 0x7a, 0x02, 0x52, 0x1f, 0xdd];
const XML =
  '<?xml version="1.0"?><rdf:SphericalVideo xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:GSpherical="http://ns.google.com/videos/1.0/spherical/">' +
  '<GSpherical:Spherical>true</GSpherical:Spherical><GSpherical:Stitched>true</GSpherical:Stitched>' +
  '<GSpherical:StitchingSoftware>PixelMorph</GSpherical:StitchingSoftware>' +
  '<GSpherical:ProjectionType>equirectangular</GSpherical:ProjectionType></rdf:SphericalVideo>';

const typeAt = (b: Uint8Array, at: number) => String.fromCharCode(b[at + 4], b[at + 5], b[at + 6], b[at + 7]);
const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);

/** Each child box of the box at `start`..`end`, as [offset, size]. */
function boxes(b: Uint8Array, start: number, end: number): [number, number][] {
  const out: [number, number][] = [];
  for (let at = start; at + 8 <= end; ) {
    const size = view(b).getUint32(at);
    if (size < 8 || at + size > end) break;
    out.push([at, size]);
    at += size;
  }
  return out;
}

function isVideoTrack(b: Uint8Array, at: number, size: number): boolean {
  const mdia = boxes(b, at + 8, at + size).find(([o]) => typeAt(b, o) === 'mdia');
  if (!mdia) return false;
  const hdlr = boxes(b, mdia[0] + 8, mdia[0] + mdia[1]).find(([o]) => typeAt(b, o) === 'hdlr');
  // Size, type, version and flags, predefined, then the handler's own type.
  return !!hdlr && String.fromCharCode(...b.subarray(hdlr[0] + 16, hdlr[0] + 20)) === 'vide';
}

/** Adds `delta` to every chunk offset (stco, co64) under the box at `start`..`end`, in place. */
function shiftChunkOffsets(b: Uint8Array, start: number, end: number, delta: number) {
  for (const [at, size] of boxes(b, start, end)) {
    const type = typeAt(b, at);
    const v = view(b);
    if (type === 'stco' || type === 'co64') {
      // Size, type, version and flags, then the entry count and the entries.
      const count = v.getUint32(at + 12);
      for (let i = 0; i < count; i += 1) {
        if (type === 'stco') v.setUint32(at + 16 + i * 4, v.getUint32(at + 16 + i * 4) + delta);
        else v.setBigUint64(at + 16 + i * 8, v.getBigUint64(at + 16 + i * 8) + BigInt(delta));
      }
    } else if (['trak', 'mdia', 'minf', 'stbl'].includes(type)) {
      shiftChunkOffsets(b, at + 8, at + size, delta);
    }
  }
}

/**
 * The moov box with the 360 box added to its video track. Returned as it was if it has none.
 * `shiftOffsets`: the media data comes after this box, so its chunk offsets grow by what is added.
 */
export function withSphericalMetadata(moov: Uint8Array, shiftOffsets = false): Uint8Array {
  const trak = boxes(moov, 8, moov.length).find(([o, s]) => typeAt(moov, o) === 'trak' && isVideoTrack(moov, o, s));
  if (!trak) return moov;
  const xml = new TextEncoder().encode(XML);
  const size = 8 + UUID.length + xml.length;
  const end = trak[0] + trak[1];
  const out = new Uint8Array(moov.length + size);
  out.set(moov.subarray(0, end));
  const v = view(out);
  v.setUint32(end, size);
  out.set([0x75, 0x75, 0x69, 0x64], end + 4); // 'uuid'
  out.set(UUID, end + 8);
  out.set(xml, end + 8 + UUID.length);
  out.set(moov.subarray(end), end + size);
  v.setUint32(0, moov.length + size);
  v.setUint32(trak[0], trak[1] + size);
  if (shiftOffsets) shiftChunkOffsets(out, 8, out.length, size);
  return out;
}

/**
 * A whole mp4 file with the 360 box added, wherever its moov is. Returned as it was (same object)
 * when it cannot be tagged: no moov, no video track, or a layout this does not understand.
 */
export function withSphericalFile(file: Uint8Array): Uint8Array {
  const all = boxes(file, 0, file.length);
  const moov = all.find(([o]) => typeAt(file, o) === 'moov');
  if (!moov || all.reduce((n, [, s]) => n + s, 0) !== file.length) return file;
  const [at, length] = moov;
  const mdatAfter = all.some(([o]) => typeAt(file, o) === 'mdat' && o > at);
  const tagged = withSphericalMetadata(file.slice(at, at + length), mdatAfter);
  if (tagged.length === length) return file;
  const out = new Uint8Array(file.length + tagged.length - length);
  out.set(file.subarray(0, at));
  out.set(tagged, at);
  out.set(file.subarray(at + length), at + tagged.length);
  return out;
}
