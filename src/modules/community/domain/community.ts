/** US-35 rules, pure. */

/** Voice comments are short notes; the database refuses longer ones. */
export const MAX_VOICE_MS = 60_000;
export const MAX_COMMENT_CHARS = 1000;

export interface Review {
  authorId: string;
  authorName: string;
  score: number;
  comment: string;
  createdAt: string;
}

/** Mean score, one decimal; null with no reviews. */
export function averageScore(reviews: readonly Pick<Review, 'score'>[]): number | null {
  if (!reviews.length) return null;
  const sum = reviews.reduce((total, r) => total + r.score, 0);
  return Math.round((sum / reviews.length) * 10) / 10;
}

interface LogOp {
  type: string;
  params?: { to?: unknown };
}

/**
 * The photo adjustments a project's undo log ends at ("Ajustes usados"): each field's last value,
 * presets included, zeros left out. Layer steps and anything not a number are not adjustments.
 */
export function adjustmentsOf(past: readonly LogOp[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const op of past) {
    const to = op.params?.to;
    if (op.type === 'preset' && to && typeof to === 'object') {
      for (const [field, value] of Object.entries(to)) {
        if (typeof value === 'number') out[field] = value;
      }
    } else if (typeof to === 'number') {
      out[op.type] = to;
    }
  }
  for (const field of Object.keys(out)) if (out[field] === 0) delete out[field];
  return out;
}

/** Posts ordered for a tab: best rated first (ties by date), or newest first. */
export function sortPosts<T extends { average: number | null; createdAt: string }>(
  posts: readonly T[],
  by: 'top' | 'recent'
): T[] {
  const newest = (a: T, b: T) => b.createdAt.localeCompare(a.createdAt);
  return [...posts].sort((a, b) =>
    by === 'recent' ? newest(a, b) : (b.average ?? 0) - (a.average ?? 0) || newest(a, b)
  );
}

/** "0:07" for 7 s. */
export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
