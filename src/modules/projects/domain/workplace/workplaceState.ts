/**
 * US-34: a workplace project as the steps see it, and the steps themselves. Pure: no storage,
 * no network. Decisions in docs/colaboracao-us34.md.
 *
 * The state is what the editors save for a project: its stored records (project, layers, extra
 * pictures), the video timeline, and the undo log. A step is the difference between two states.
 * The undo log is sent as "keep the first n entries, add these", so a step stays small even when
 * the log is long.
 */

/** Bumped when the state or step shape changes; an app with another one can only view. */
export const STEP_FORMAT = 1;

/** The stored records a workplace project carries, by the name before `:<projectId>`. */
export const STATE_BLOBS = ['project', 'layers', 'editorImages'] as const;
export type StateBlob = (typeof STATE_BLOBS)[number];

export interface LogEntry {
  id: string;
  [field: string]: unknown;
}

export interface WorkplaceState {
  blobs: Partial<Record<StateBlob, string>>;
  timeline: string | null;
  /** The undo log, oldest first, and the redo stack (as core/history stores them). */
  past: LogEntry[];
  future: LogEntry[];
}

export interface ListChange {
  keep: number;
  add: LogEntry[];
}

/** One step. A field that is absent did not change; `null` removes a record or the timeline. */
export interface StepChange {
  blobs?: Partial<Record<StateBlob, string | null>>;
  timeline?: string | null;
  past?: ListChange;
  future?: ListChange;
}

export const emptyState = (): WorkplaceState => ({
  blobs: {},
  timeline: null,
  past: [],
  future: [],
});

function diffList(from: LogEntry[], to: LogEntry[]): ListChange | null {
  let keep = 0;
  while (keep < from.length && keep < to.length && from[keep].id === to[keep].id) keep++;
  if (keep === from.length && keep === to.length) return null;
  return { keep, add: to.slice(keep) };
}

export function diffState(from: WorkplaceState, to: WorkplaceState): StepChange | null {
  const change: StepChange = {};
  const blobs: Partial<Record<StateBlob, string | null>> = {};
  for (const name of STATE_BLOBS) {
    if ((from.blobs[name] ?? null) !== (to.blobs[name] ?? null))
      blobs[name] = to.blobs[name] ?? null;
  }
  if (Object.keys(blobs).length) change.blobs = blobs;
  if (from.timeline !== to.timeline) change.timeline = to.timeline;
  const past = diffList(from.past, to.past);
  if (past) change.past = past;
  const future = diffList(from.future, to.future);
  if (future) change.future = future;
  return Object.keys(change).length ? change : null;
}

export function applyChange(state: WorkplaceState, change: StepChange): WorkplaceState {
  const blobs = { ...state.blobs };
  for (const [name, value] of Object.entries(change.blobs ?? {}) as [StateBlob, string | null][]) {
    if (value === null) delete blobs[name];
    else blobs[name] = value;
  }
  return {
    blobs,
    timeline: change.timeline !== undefined ? change.timeline : state.timeline,
    past: change.past ? [...state.past.slice(0, change.past.keep), ...change.past.add] : state.past,
    future: change.future
      ? [...state.future.slice(0, change.future.keep), ...change.future.add]
      : state.future,
  };
}

/**
 * My edits made on `base`, redone on top of `theirs` (the server moved on meanwhile). Records and
 * the timeline I changed replace theirs; my new undo entries go after theirs, so photo
 * adjustments, which live in the log, keep both people's changes. Their redo stack stays.
 */
export function rebaseState(
  base: WorkplaceState,
  mine: WorkplaceState,
  theirs: WorkplaceState
): WorkplaceState {
  const change = diffState(base, mine);
  if (!change) return theirs;
  const baseIds = new Set(base.past.map((e) => e.id));
  const theirIds = new Set(theirs.past.map((e) => e.id));
  const myNew = mine.past.filter((e) => !baseIds.has(e.id) && !theirIds.has(e.id));
  const { past: _past, future: _future, ...rest } = change;
  const merged = applyChange(theirs, rest);
  return { ...merged, past: [...theirs.past, ...myNew] };
}

const isEntry = (e: unknown): e is LogEntry =>
  !!e && typeof e === 'object' && typeof (e as LogEntry).id === 'string';

const isList = (l: unknown): l is ListChange =>
  !!l &&
  typeof l === 'object' &&
  Number.isSafeInteger((l as ListChange).keep) &&
  (l as ListChange).keep >= 0 &&
  Array.isArray((l as ListChange).add) &&
  (l as ListChange).add.every(isEntry);

/** A step from the server is data: only known records, text values and log entries pass. */
export function isValidChange(change: unknown): change is StepChange {
  if (!change || typeof change !== 'object' || Array.isArray(change)) return false;
  const c = change as Record<string, unknown>;
  if (Object.keys(c).some((k) => !['blobs', 'timeline', 'past', 'future'].includes(k)))
    return false;
  if (c.blobs !== undefined) {
    if (!c.blobs || typeof c.blobs !== 'object' || Array.isArray(c.blobs)) return false;
    for (const [name, value] of Object.entries(c.blobs)) {
      if (!(STATE_BLOBS as readonly string[]).includes(name)) return false;
      if (value !== null && typeof value !== 'string') return false;
    }
  }
  if (c.timeline !== undefined && c.timeline !== null && typeof c.timeline !== 'string')
    return false;
  if (c.past !== undefined && !isList(c.past)) return false;
  if (c.future !== undefined && !isList(c.future)) return false;
  return true;
}

export function isValidState(state: unknown): state is WorkplaceState {
  if (!state || typeof state !== 'object') return false;
  const s = state as WorkplaceState;
  return (
    isValidChange({ blobs: s.blobs, timeline: s.timeline }) &&
    Array.isArray(s.past) &&
    s.past.every(isEntry) &&
    Array.isArray(s.future) &&
    s.future.every(isEntry)
  );
}

/** Files travel as `pmws://<key>`: each phone keeps them at its own path. */
export const PORTABLE_PREFIX = 'pmws://';
const KEY = /^[0-9a-f]{8}-\d+(\.[A-Za-z0-9]{1,8})?$/;

/** Distinct file keys a portable text refers to; a malformed one makes the whole text invalid. */
export function portableKeys(text: string): string[] | null {
  const keys = [...new Set((text.match(/pmws:\/\/[^"\\\s]+/g) ?? []).map((m) => m.slice(7)))];
  return keys.every((k) => KEY.test(k)) ? keys : null;
}
