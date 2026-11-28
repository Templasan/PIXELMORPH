import {
  applyChange,
  diffState,
  isValidChange,
  portableKeys,
  rebaseState,
  type WorkplaceState,
} from './workplaceState';

const op = (id: string, type = 'brightness', to: unknown = 1) => ({ id, type, params: { to } });

const base: WorkplaceState = {
  blobs: { project: '{"name":"A"}', layers: '[]' },
  timeline: null,
  past: [op('1'), op('2')],
  future: [],
};

describe('workplace steps', () => {
  it('a step carries only what changed, and applying it gives the new state', () => {
    const next: WorkplaceState = {
      ...base,
      blobs: { project: '{"name":"B"}' },
      timeline: '{"tracks":[]}',
      past: [op('1'), op('2'), op('3')],
    };
    const change = diffState(base, next)!;
    expect(change).toEqual({
      blobs: { project: '{"name":"B"}', layers: null },
      timeline: '{"tracks":[]}',
      past: { keep: 2, add: [op('3')] },
    });
    expect(applyChange(base, change)).toEqual(next);
    expect(diffState(next, next)).toBeNull();
  });

  it('an undo moves an entry to the redo stack in a small step', () => {
    const undone = { ...base, past: [op('1')], future: [op('2')] };
    const change = diffState(base, undone)!;
    expect(change).toEqual({ past: { keep: 1, add: [] }, future: { keep: 0, add: [op('2')] } });
    expect(applyChange(base, change)).toEqual(undone);
  });

  it("rebasing keeps both people's new log entries and my records over theirs", () => {
    const mine = {
      ...base,
      blobs: { ...base.blobs, layers: '["mine"]' },
      past: [...base.past, op('m', 'contrast')],
    };
    const theirs = { ...base, past: [...base.past, op('t', 'saturation')] };
    const merged = rebaseState(base, mine, theirs);
    expect(merged.past.map((e) => e.id)).toEqual(['1', '2', 't', 'm']);
    expect(merged.blobs.layers).toBe('["mine"]');
    expect(rebaseState(base, base, theirs)).toBe(theirs);
  });

  it('refuses steps from the server with unknown records or bad shapes', () => {
    expect(isValidChange({ past: { keep: 0, add: [op('x')] } })).toBe(true);
    expect(isValidChange({ blobs: { settings: 'x' } })).toBe(false);
    expect(isValidChange({ blobs: { project: 3 } })).toBe(false);
    expect(isValidChange({ past: { keep: -1, add: [] } })).toBe(false);
    expect(isValidChange({ past: { keep: 0, add: [{ type: 'no id' }] } })).toBe(false);
    expect(isValidChange({ other: 1 })).toBe(false);
    expect(isValidChange(null)).toBe(false);
  });

  it('reads file keys from portable text and rejects malformed ones', () => {
    expect(portableKeys('{"uri":"pmws://0a1b2c3d-40.jpg","b":"pmws://0a1b2c3d-40.jpg"}')).toEqual([
      '0a1b2c3d-40.jpg',
    ]);
    expect(portableKeys('"pmws://../../etc"')).toBeNull();
    expect(portableKeys('nothing')).toEqual([]);
  });
});
