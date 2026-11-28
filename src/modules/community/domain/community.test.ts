import { adjustmentsOf, averageScore, formatDuration, sortPosts } from './community';

describe('community rules', () => {
  it('averages scores to one decimal', () => {
    expect(averageScore([])).toBeNull();
    expect(averageScore([{ score: 5 }, { score: 4 }, { score: 4 }])).toBe(4.3);
  });

  it('reads the adjustments a log ends at, presets included, zeros and layers out', () => {
    const log = [
      { type: 'brightness', params: { to: 10 } },
      { type: 'preset', params: { to: { contrast: 20, saturation: 0 } } },
      { type: 'brightness', params: { to: 25 } },
      { type: 'layers', params: { to: [{ id: 'l1' }] } },
      { type: 'temperature', params: { to: 0 } },
    ];
    expect(adjustmentsOf(log)).toEqual({ brightness: 25, contrast: 20 });
  });

  it('sorts best rated first, or newest first', () => {
    const posts = [
      { id: 'a', average: 4, createdAt: '2026-11-01' },
      { id: 'b', average: null, createdAt: '2026-11-03' },
      { id: 'c', average: 4.8, createdAt: '2026-11-02' },
    ];
    expect(sortPosts(posts, 'top').map((p) => p.id)).toEqual(['c', 'a', 'b']);
    expect(sortPosts(posts, 'recent').map((p) => p.id)).toEqual(['b', 'c', 'a']);
  });

  it('formats voice comment lengths', () => {
    expect(formatDuration(7_400)).toBe('0:07');
    expect(formatDuration(60_000)).toBe('1:00');
  });
});
