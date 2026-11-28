import { withSphericalFile, withSphericalMetadata } from '../src/domain/sphericalMetadata';

const text = (s: string) => [...s].map((c) => c.charCodeAt(0));
function box(type: string, ...parts: number[][]): number[] {
  const body = parts.flat();
  const size = body.length + 8;
  return [(size >>> 24) & 255, (size >>> 16) & 255, (size >>> 8) & 255, size & 255, ...text(type), ...body];
}
const track = (handler: string) =>
  box('trak', box('tkhd', [1, 2, 3]), box('mdia', box('hdlr', [0, 0, 0, 0, 0, 0, 0, 0], text(handler), [9, 9])));
const u32 = (b: Uint8Array, at: number) => new DataView(b.buffer, b.byteOffset).getUint32(at);
const decoded = (b: Uint8Array) => new TextDecoder('latin1').decode(b);

describe('withSphericalMetadata', () => {
  const sound = track('soun');
  const picture = track('vide');
  const moov = Uint8Array.from(box('moov', box('mvhd', [7]), sound, picture));

  it('adds the box inside the video track and keeps every size right', () => {
    const out = withSphericalMetadata(moov);
    const added = out.length - moov.length;
    expect(added).toBeGreaterThan(100);
    expect(u32(out, 0)).toBe(out.length);
    const soundAt = 8 + 9;
    expect(u32(out, soundAt)).toBe(sound.length);
    const pictureAt = soundAt + sound.length;
    expect(u32(out, pictureAt)).toBe(picture.length + added);
    const uuidAt = pictureAt + picture.length;
    expect(decoded(out.subarray(uuidAt + 4, uuidAt + 8))).toBe('uuid');
    expect(u32(out, uuidAt)).toBe(added);
    expect(decoded(out)).toContain('<GSpherical:ProjectionType>equirectangular<');
  });

  it('leaves what was there untouched, and a file with no video alone', () => {
    const out = withSphericalMetadata(moov);
    expect([...out.subarray(8, 17)]).toEqual([...moov.subarray(8, 17)]);
    const onlySound = Uint8Array.from(box('moov', sound));
    expect(withSphericalMetadata(onlySound)).toBe(onlySound);
  });
});

describe('withSphericalFile', () => {
  const sound = track('soun');
  const u32s = (...n: number[]) => n.flatMap((x) => [(x >>> 24) & 255, (x >>> 16) & 255, (x >>> 8) & 255, x & 255]);
  const withChunks = (offset: number) =>
    box('trak', box('mdia', box('hdlr', [0, 0, 0, 0, 0, 0, 0, 0], text('vide'), [9]), box('minf', box('stbl', box('stco', [0, 0, 0, 0], u32s(1, offset))))));
  const ftyp = box('ftyp', text('isom'));
  const payload = [1, 2, 3, 4, 5, 6, 7, 8];
  const read = (b: Uint8Array, at: number) => new DataView(b.buffer, b.byteOffset).getUint32(at);

  it('keeps a moov that is last where it is, and moves no offset', () => {
    const file = Uint8Array.from([...ftyp, ...box('mdat', payload), ...box('moov', withChunks(ftyp.length + 8))]);
    const out = withSphericalFile(file);
    expect(out.length).toBeGreaterThan(file.length + 100);
    expect([...out.subarray(0, ftyp.length + 16)]).toEqual([...file.subarray(0, ftyp.length + 16)]);
    const stco = decoded(out).indexOf('stco');
    expect(read(out, stco + 12)).toBe(ftyp.length + 8); // unchanged
    expect(decoded(out)).toContain('GSpherical:Spherical>true<');
  });

  it('moves every chunk offset by what was added when the moov comes before the media', () => {
    const moovSize = box('moov', withChunks(0)).length;
    const first = ftyp.length + moovSize + 8; // where the payload sits in the untagged file
    const file = Uint8Array.from([...ftyp, ...box('moov', withChunks(first)), ...box('mdat', payload)]);
    const out = withSphericalFile(file);
    const added = out.length - file.length;
    expect(added).toBeGreaterThan(100);
    // The payload is still where the shifted offset says.
    const text8 = decoded(out);
    const stco = text8.indexOf('stco');
    const offset = read(out, stco + 12);
    expect(offset).toBe(first + added);
    expect([...out.subarray(offset, offset + 8)]).toEqual(payload);
  });

  it('returns the very same file when it cannot be tagged', () => {
    const onlySound = Uint8Array.from([...ftyp, ...box('moov', sound)]);
    expect(withSphericalFile(onlySound)).toBe(onlySound);
    const noMoov = Uint8Array.from([...ftyp, ...box('mdat', payload)]);
    expect(withSphericalFile(noMoov)).toBe(noMoov);
    const broken = Uint8Array.from([...ftyp, 0, 0, 0, 99, ...text('moov')]);
    expect(withSphericalFile(broken)).toBe(broken);
  });
});
