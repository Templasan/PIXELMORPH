import { collectFileUris, fileKeyOf, rewriteUris } from '../../domain/sync/syncPlan';
import {
  PORTABLE_PREFIX,
  STEP_FORMAT,
  applyChange,
  diffState,
  isValidChange,
  isValidState,
  portableKeys,
  rebaseState,
  type WorkplaceState,
} from '../../domain/workplace/workplaceState';
import { CloudError } from '../../ports/ProjectCloud';
import type { WorkplaceCloud, WorkplaceFiles, WorkplaceRole } from '../../ports/Workplace';

/** What this phone remembers about one workplace project. */
export interface WorkplaceMeta {
  workplaceId: string;
  projectId: string;
  name: string;
  /** The last server step applied here; null before the first one. */
  head: { id: string; seq: number } | null;
  /** The project at `head`, with this phone's file paths. Edits are what differs from it. */
  headState: WorkplaceState;
  /** This phone's file path → its key on the media server. */
  keys: Record<string, string>;
  /** Keys known to be on the media server. */
  sent: string[];
}

/** What the workplace needs from this phone's storage. */
export interface WorkplaceLocal {
  /** The project as the editors saved it; null when it is not here. */
  readState(projectId: string): Promise<WorkplaceState | null>;
  writeState(projectId: string, state: WorkplaceState): Promise<void>;
  /** Deletes the project's records and media folder from this phone. */
  removeProject(projectId: string): Promise<void>;
  /** Puts the project in the person's own project list (it leaves the workplace). */
  adoptAsPersonal(projectId: string): Promise<void>;
  newProjectId(): string;
  fileExists(uri: string): Promise<boolean>;
  copyFile(from: string, to: string): Promise<void>;
  targetUri(projectId: string, key: string): string;
  move(from: string, to: string): Promise<void>;
  remove(uri: string): Promise<void>;
  loadMeta(projectId: string): Promise<WorkplaceMeta | null>;
  saveMeta(meta: WorkplaceMeta): Promise<void>;
  deleteMeta(projectId: string): Promise<void>;
  listMeta(): Promise<WorkplaceMeta[]>;
}

/** A step must fit the database's limit (supabase/workplaces.sql: op < 2 MB). */
const MAX_STEP_CHARS = 1_900_000;

export class StepTooLargeError extends Error {
  constructor() {
    super('step_too_large');
    this.name = 'StepTooLargeError';
  }
}

/** Every text in a state through `fn` (file paths, project ids). */
function mapState(state: WorkplaceState, fn: (text: string) => string): WorkplaceState {
  const blobs: WorkplaceState['blobs'] = {};
  for (const [name, text] of Object.entries(state.blobs) as [
    keyof WorkplaceState['blobs'],
    string,
  ][]) {
    blobs[name] = fn(text);
  }
  return {
    blobs,
    timeline: state.timeline === null ? null : fn(state.timeline),
    past: JSON.parse(fn(JSON.stringify(state.past))),
    future: JSON.parse(fn(JSON.stringify(state.future))),
  };
}

const allText = (value: unknown) => JSON.stringify(value);

export class WorkplaceUseCase {
  constructor(
    readonly cloud: WorkplaceCloud,
    private readonly files: WorkplaceFiles,
    private readonly local: WorkplaceLocal
  ) {}

  /**
   * Sends a copy of a personal project to the workplace: its files to the media server, its
   * state as the base. The original stays where it was. Returns the new project's id and how
   * many of its files were not on this phone (those stay out of the copy).
   */
  async shareCopy(
    workplaceId: string,
    sourceId: string,
    name: string
  ): Promise<{ id: string; missing: number }> {
    const source = await this.local.readState(sourceId);
    if (!source) throw new Error('project_not_found');
    const id = this.local.newProjectId();
    const keys = new Map<string, string>();
    let missing = 0;
    for (const uri of collectFileUris(allText(source))) {
      if (await this.local.fileExists(uri)) keys.set(uri, fileKeyOf(uri));
      else missing++;
    }
    // Paths first (they hold the old id), then the id itself.
    const portable = mapState(
      mapState(source, (t) =>
        rewriteUris(t, new Map([...keys].map(([u, k]) => [u, PORTABLE_PREFIX + k])))
      ),
      (t) => t.split(sourceId).join(id)
    );
    const local = new Map<string, string>();
    for (const [uri, key] of keys) {
      await this.files.upload(workplaceId, id, key, uri);
      const target = this.local.targetUri(id, key);
      await this.local.copyFile(uri, target);
      local.set(PORTABLE_PREFIX + key, target);
    }
    await this.cloud.addProject(workplaceId, {
      projectId: id,
      name,
      format: STEP_FORMAT,
      base: portable,
      files: [...keys.values()],
    });
    const headState = mapState(portable, (t) => rewriteUris(t, local));
    await this.local.writeState(id, headState);
    await this.local.saveMeta({
      workplaceId,
      projectId: id,
      name,
      head: null,
      headState,
      keys: Object.fromEntries(
        [...local].map(([p, target]) => [target, p.slice(PORTABLE_PREFIX.length)])
      ),
      sent: [...keys.values()],
    });
    return { id, missing };
  }

  /**
   * Makes the project ready here: the base on first open (files once), then every step the
   * server has that this phone has not. Needs the network.
   */
  async open(workplaceId: string, projectId: string): Promise<WorkplaceMeta> {
    let meta = await this.local.loadMeta(projectId);
    if (!meta || meta.workplaceId !== workplaceId) {
      const row = await this.cloud.getProject(workplaceId, projectId);
      if (!isValidState(row.base) || row.format !== STEP_FORMAT)
        throw new Error('unsupported_project');
      meta = {
        workplaceId,
        projectId,
        name: row.name,
        head: null,
        headState: row.base,
        keys: {},
        sent: [],
      };
      meta.headState = await this.materialize(meta, row.base);
      await this.local.writeState(projectId, meta.headState);
      await this.local.saveMeta(meta);
    }
    // Edits not sent yet stay: the session compares them with the head and sends them.
    await this.catchUp(meta);
    return meta;
  }

  /** Applies the server's new steps to `meta` (not to the editors' copy). Returns their authors. */
  async catchUp(meta: WorkplaceMeta): Promise<string[]> {
    const steps = await this.cloud.stepsAfter(
      meta.workplaceId,
      meta.projectId,
      meta.head?.seq ?? 0
    );
    const authors: string[] = [];
    for (const step of steps) {
      // The chain must continue from our head; anything else is not ours to apply.
      if (step.parentId !== (meta.head?.id ?? null) || !isValidChange(step.change)) break;
      const change = await this.materialize(meta, step.change);
      meta.headState = applyChange(meta.headState, change);
      meta.head = { id: step.id, seq: step.seq };
      authors.push(step.authorId);
    }
    if (authors.length) await this.local.saveMeta(meta);
    return authors;
  }

  /**
   * Sends this phone's edits as one step on top of the head. 'conflict' when another step got
   * there first; nothing changes then.
   */
  async publish(
    meta: WorkplaceMeta,
    local: WorkplaceState
  ): Promise<'sent' | 'nothing' | 'conflict'> {
    const change = diffState(meta.headState, local);
    if (!change) return 'nothing';
    const toPortable = new Map<string, string>();
    for (const uri of collectFileUris(allText(change))) {
      const key = meta.keys[uri] ?? fileKeyOf(uri);
      if (!meta.sent.includes(key)) {
        if (!(await this.local.fileExists(uri))) continue;
        await this.files.upload(meta.workplaceId, meta.projectId, key, uri);
        meta.sent.push(key);
      }
      meta.keys[uri] = key;
      toPortable.set(uri, PORTABLE_PREFIX + key);
    }
    const portable = JSON.parse(rewriteUris(allText(change), toPortable));
    if (allText(portable).length > MAX_STEP_CHARS) throw new StepTooLargeError();
    const result = await this.cloud.pushStep(meta.workplaceId, meta.projectId, {
      parentId: meta.head?.id ?? null,
      change: portable,
      files: [...new Set(toPortable.values())].map((p) => p.slice(PORTABLE_PREFIX.length)),
    });
    if (result === 'conflict') {
      await this.local.saveMeta(meta); // the uploaded files are still on the server
      return 'conflict';
    }
    meta.head = result;
    meta.headState = local;
    await this.local.saveMeta(meta);
    return 'sent';
  }

  /** Leaves or loses a workplace project: kept as a personal project, or deleted here. */
  async release(projectId: string, keep: boolean): Promise<void> {
    if (keep) await this.local.adoptAsPersonal(projectId);
    else await this.local.removeProject(projectId);
    await this.local.deleteMeta(projectId);
  }

  /** Workplace projects here whose workplace this person no longer belongs to. */
  async orphans(workplaceIds: string[]): Promise<WorkplaceMeta[]> {
    return (await this.local.listMeta()).filter((m) => !workplaceIds.includes(m.workplaceId));
  }

  readState(projectId: string) {
    return this.local.readState(projectId);
  }

  writeState(projectId: string, state: WorkplaceState) {
    return this.local.writeState(projectId, state);
  }

  loadMeta(projectId: string) {
    return this.local.loadMeta(projectId);
  }

  /** Server keys in `value` become this phone's paths; missing files are downloaded first. */
  private async materialize<T>(meta: WorkplaceMeta, value: T): Promise<T> {
    const text = allText(value);
    const keys = portableKeys(text);
    if (!keys) throw new Error('bad_file_key');
    const byKey = new Map(Object.entries(meta.keys).map(([uri, key]) => [key, uri]));
    const map = new Map<string, string>();
    for (const key of keys) {
      let uri = byKey.get(key);
      if (!uri || !(await this.local.fileExists(uri))) {
        uri = this.local.targetUri(meta.projectId, key);
        if (!(await this.local.fileExists(uri))) {
          await this.files.download(meta.workplaceId, meta.projectId, key, `${uri}.part`);
          await this.local.move(`${uri}.part`, uri);
        }
        meta.keys[uri] = key;
        if (!meta.sent.includes(key)) meta.sent.push(key);
      }
      map.set(PORTABLE_PREFIX + key, uri);
    }
    return JSON.parse(rewriteUris(text, map)) as T;
  }
}

export type SessionStatus = 'live' | 'offline' | 'viewOnly' | 'removed';

export interface SessionUi {
  /** The editors' copy was replaced (the server moved on): reload the editor. */
  onReplaced(): void;
  /** Someone else's step got in first while this phone had edits. Resolves the person's choice. */
  onConflict(authorNames: string[]): Promise<'reapply' | 'discard'>;
  onStatus(status: SessionStatus): void;
}

/** How often a session checks it is still connected and still a member. */
export const PING_MS = 45_000;
const SEND_AFTER_MS = 800;

/**
 * One workplace project open in an editor. Edits go out as steps a moment after each save;
 * other people's steps come in live (and on every ping, in case a live message was missed).
 * Everything runs one at a time.
 */
export class WorkplaceSession {
  private queue: Promise<void> = Promise.resolve();
  private sendTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private unsubscribe: (() => void) | null = null;
  private status: SessionStatus;
  private closed = false;

  constructor(
    private readonly uc: WorkplaceUseCase,
    private readonly meta: WorkplaceMeta,
    private readonly role: WorkplaceRole,
    private readonly names: Record<string, string>,
    private readonly ui: SessionUi
  ) {
    this.status = role === 'viewer' ? 'viewOnly' : 'live';
  }

  get canEdit(): boolean {
    return this.role !== 'viewer';
  }

  start(): void {
    this.ui.onStatus(this.status);
    this.unsubscribe = this.uc.cloud.subscribe(this.meta.workplaceId, this.meta.projectId, () =>
      this.run(() => this.reconcile())
    );
    this.pingTimer = setInterval(() => this.run(() => this.ping()), PING_MS);
    this.run(() => this.reconcile());
  }

  /** The editor saved: send a step soon (saves come in bursts while dragging). */
  localChanged(): void {
    if (!this.canEdit || this.closed) return;
    if (this.sendTimer) clearTimeout(this.sendTimer);
    this.sendTimer = setTimeout(() => this.run(() => this.reconcile()), SEND_AFTER_MS);
  }

  /** Leaving the editor. A viewer's local changes are dropped: the head is what was shared. */
  async close(): Promise<void> {
    this.closed = true;
    if (this.sendTimer) clearTimeout(this.sendTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.unsubscribe?.();
    await this.queue;
    if (this.canEdit) await this.reconcile().catch(() => undefined);
    else await this.uc.writeState(this.meta.projectId, this.meta.headState);
  }

  private run(task: () => Promise<void>): void {
    this.queue = this.queue.then(task).catch((error: unknown) => {
      if (
        error instanceof CloudError &&
        (error.kind === 'offline' || error.kind === 'unauthorized')
      ) {
        this.setStatus('offline');
      }
    });
  }

  private setStatus(status: SessionStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.ui.onStatus(status);
  }

  private async ping(): Promise<void> {
    if (!(await this.uc.cloud.ping(this.meta.workplaceId))) {
      this.setStatus('removed');
      return;
    }
    this.setStatus(this.canEdit ? 'live' : 'viewOnly');
    await this.reconcile();
  }

  /** Brings in the server's steps, then sends this phone's edits on top of them. */
  private async reconcile(): Promise<void> {
    if (this.status === 'removed') return;
    for (let attempt = 0; attempt < 5; attempt++) {
      const before = this.meta.headState;
      const local = await this.uc.readState(this.meta.projectId);
      const edited = this.canEdit && !!local && diffState(before, local) !== null;
      const authors = await this.uc.catchUp(this.meta);
      if (authors.length) {
        let next = this.meta.headState;
        if (edited && local) {
          const names = [...new Set(authors.map((a) => this.names[a] ?? '?'))];
          if ((await this.ui.onConflict(names)) === 'reapply')
            next = rebaseState(before, local, next);
        }
        await this.uc.writeState(this.meta.projectId, next);
        this.ui.onReplaced();
        if (next === this.meta.headState) return;
        continue; // send the reapplied edits
      }
      if (!edited || !local) return;
      if ((await this.uc.publish(this.meta, local)) !== 'conflict') return;
    }
  }
}
