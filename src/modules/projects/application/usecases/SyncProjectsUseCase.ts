import {
  collectFileUris,
  fileKeyOf,
  fingerprint,
  isProjectBlobKey,
  planSync,
  rewriteUris,
  type LocalSyncProject,
  type SyncPlan,
  type SyncSnapshot,
} from '../../domain/sync/syncPlan';
import {
  transferId,
  type Transfer,
  type TransferError,
  type TransfersState,
} from '../../domain/sync/transfers';
import { createStore, type Store } from '@core/state/createStore';
import {
  CloudError,
  type CloudFile,
  type CloudFileStore,
  type CloudProject,
  type CloudProjectStore,
  type TransferHooks,
} from '../../ports/ProjectCloud';

export interface FileInfo {
  exists: boolean;
  size: number;
  modificationTime: number;
}

export interface SyncState {
  /** Per project: what was last synced, to tell what changed on each side. */
  last: Record<string, SyncSnapshot>;
  /** Per `projectId/key`: the size and time of a file already on the media server. */
  uploaded: Record<string, { size: number; modificationTime: number }>;
  /**
   * Per `projectId|localUri`: the server key of a file this phone got from the server. Its local
   * URI differs from the uploader's, so the key cannot be derived from it again.
   */
  fileKeys: Record<string, string>;
}

/** What the sync needs from the device's local storage and file system. */
export interface LocalProjectData {
  listIds(): Promise<string[]>;
  /** Every stored value that belongs to the project, keyed by its AsyncStorage key. */
  readBlobs(projectId: string): Promise<Record<string, string>>;
  /** `isNew` is true when the project did not exist here before, so it joins the project list. */
  writeBlobs(projectId: string, blobs: Record<string, string>, isNew: boolean): Promise<void>;
  fileInfo(uri: string): Promise<FileInfo | null>;
  targetUri(projectId: string, key: string): string;
  move(from: string, to: string): Promise<void>;
  remove(uri: string): Promise<void>;
  loadState(userId: string): Promise<SyncState>;
  saveState(userId: string, state: SyncState): Promise<void>;
}

export interface PreparedSync {
  plan: SyncPlan;
  /** Projects that would reach the server for the first time. */
  firstTimeUploadCount: number;
  /** Projects in conflict, with the names the user sees. */
  conflicts: { id: string; name: string }[];
  /** Server time of each project in `plan.removedElsewhere`. */
  removedAt: Record<string, string>;
}

export interface SyncReport {
  uploaded: number;
  downloaded: number;
  tombstoned: number;
  removedElsewhere: number;
  conflicts: string[];
  failed: number;
  pendingUploads: number;
  pendingDownloads: number;
  missingFiles: number;
  /** Names of the projects with missing files, each listed once. */
  missingProjects: string[];
  filesUploaded: number;
  filesDownloaded: number;
  serverOffline: boolean;
  /** The media server refused this account (403): its files are not sent again this run. */
  serverForbidden: boolean;
}

/** fileKeyOf output: 8 hex digits, a dash, the length, and an optional extension. */
const KEY_PATTERN = /^[0-9a-f]{8}-\d+(\.[A-Za-z0-9]{1,8})?$/;

function emptyReport(): SyncReport {
  return {
    uploaded: 0,
    downloaded: 0,
    tombstoned: 0,
    removedElsewhere: 0,
    conflicts: [],
    failed: 0,
    pendingUploads: 0,
    pendingDownloads: 0,
    missingFiles: 0,
    missingProjects: [],
    filesUploaded: 0,
    filesDownloaded: 0,
    serverOffline: false,
    serverForbidden: false,
  };
}

/** The server key of a local file: the one it came from the server with, else derived from its URI. */
function keyOf(id: string, uri: string, state: SyncState): string {
  return state.fileKeys[`${id}|${uri}`] ?? fileKeyOf(uri);
}

function nameOf(blobs: Record<string, string>, id: string): string {
  try {
    const dto = JSON.parse(blobs[`project:${id}`] ?? '');
    return typeof dto.name === 'string' ? dto.name : id;
  } catch {
    return id;
  }
}

/** A downloaded row is data from the server: only this project's keys and safe file keys pass. */
function isValidRemote(id: string, row: CloudProject): boolean {
  const blobs = row.payload?.blobs;
  if (!blobs || typeof blobs !== 'object' || Array.isArray(blobs)) return false;
  const keys = Object.keys(blobs);
  if (!keys.includes(`project:${id}`)) return false;
  if (!keys.every((k) => isProjectBlobKey(id, k) && typeof blobs[k] === 'string')) return false;
  if (!Array.isArray(row.files)) return false;
  return row.files.every(
    (f) =>
      !!f &&
      typeof f.key === 'string' &&
      KEY_PATTERN.test(f.key) &&
      typeof f.uri === 'string' &&
      f.uri.startsWith('file://')
  );
}

/** Waits for the next try of an offline transfer; stops early when it is cancelled. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done);
  });
}

/** Errors that hold for the whole server: once one comes, the waiting transfers are not tried. */
const SERVER_WIDE: TransferError[] = ['offline', 'unauthorized', 'forbidden'];

/** A project whose files are downloading: written only once every one of them arrived. */
interface DownloadJob {
  row: CloudProject;
  alreadyHere: boolean;
  targets: { key: string; uri: string; target: string; size: number }[];
}

/** What the transfers of the current run (and retries after it) work on. */
interface Session {
  userId: string;
  state: SyncState;
  report: SyncReport;
  downloads: Map<string, DownloadJob>;
  /** Per upload transfer: the local file and its size and time when it was queued. */
  uploads: Map<string, { uri: string; size: number; modificationTime: number }>;
}

export class SyncProjectsUseCase {
  /** The file transfer list, for the transfer manager. */
  readonly transfers: Store<TransfersState> = createStore<TransfersState>({
    busy: false,
    items: [],
  });
  private session: Session | null = null;
  private draining: Promise<void> | null = null;
  private controllers = new Map<string, AbortController>();
  private stopRequested = false;

  /** `retryDelaysMs`: waits before each new try of a transfer that found the server offline. */
  constructor(
    private readonly cloud: CloudProjectStore,
    private readonly files: CloudFileStore,
    private readonly local: LocalProjectData,
    private readonly retryDelaysMs: number[] = [1000, 3000]
  ) {}

  /** Reads both sides and plans the run. Writes nothing. */
  async prepare(userId: string): Promise<PreparedSync> {
    const state = await this.local.loadState(userId);
    const local: LocalSyncProject[] = [];
    for (const id of await this.local.listIds()) {
      const blobs = await this.local.readBlobs(id);
      if (!blobs[`project:${id}`]) continue;
      local.push({ id, name: nameOf(blobs, id), hash: fingerprint({ blobs }) });
    }
    const remote = await this.cloud.list();
    const plan = planSync(local, remote, state.last);
    const remoteById = new Map(remote.map((r) => [r.id, r]));
    const removedAt: Record<string, string> = {};
    for (const id of plan.removedElsewhere) {
      const row = remoteById.get(id);
      if (row) removedAt[id] = row.updatedAt;
    }
    return {
      plan,
      firstTimeUploadCount: plan.upload.filter((id) => !remoteById.has(id)).length,
      conflicts: plan.conflicts.map((id) => ({ id, name: remoteById.get(id)?.name ?? id })),
      removedAt,
    };
  }

  /**
   * Carries out a prepared plan: the project rows first, then every file through the transfer
   * list. Failures are counted in the report and the run goes on; the state is saved as it goes,
   * so an interrupted run loses nothing. `onProgress` counts the rows.
   */
  async run(
    userId: string,
    prepared: PreparedSync,
    onProgress: (done: number, total: number) => void
  ): Promise<SyncReport> {
    await this.draining;
    const { plan } = prepared;
    const state = await this.local.loadState(userId);
    const report = emptyReport();
    report.conflicts = prepared.conflicts.map((c) => c.name);
    const session: Session = { userId, state, report, downloads: new Map(), uploads: new Map() };
    this.session = session;
    this.stopRequested = false;
    this.transfers.set({ busy: true, items: [] });
    const save = () => this.local.saveState(userId, state);
    const total = plan.upload.length + plan.tombstone.length + plan.download.length;
    let done = 0;

    try {
      // 1. Local projects to the server: the row first, files after (step 4).
      for (const id of plan.upload) {
        if (this.stopRequested) break;
        try {
          if (await this.sendRow(id, state)) {
            report.uploaded++;
            await save();
          }
        } catch (error) {
          this.countCloudError(error, report, 'failed');
        } finally {
          onProgress(++done, total);
        }
      }

      // 2. Projects deleted here: mark them deleted on the server. Their files stay there.
      // shortcut: server files of deleted projects stay, delete them when storage matters
      for (const id of plan.tombstone) {
        if (this.stopRequested) break;
        try {
          await this.cloud.markDeleted(id, new Date().toISOString());
          delete state.last[id];
          report.tombstoned++;
          await save();
        } catch (error) {
          this.countCloudError(error, report, 'failed');
        } finally {
          onProgress(++done, total);
        }
      }

      // 2b. Projects deleted on another device and kept here: the new server time is recorded
      // so the deletion is reported once. The local copy is not touched.
      for (const id of plan.removedElsewhere) {
        const snapshot = state.last[id];
        const at = prepared.removedAt[id];
        if (snapshot && at) {
          state.last[id] = { ...snapshot, remoteUpdatedAt: at };
          report.removedElsewhere++;
        }
      }
      await save();

      // 3. Projects from the server: their files are queued; each is written when all arrived.
      const presentNow = new Set(await this.local.listIds());
      const queued: Transfer[] = [];
      for (const id of plan.download) {
        if (this.stopRequested) {
          report.pendingDownloads++;
          continue;
        }
        try {
          queued.push(...(await this.queueDownload(id, presentNow.has(id), session, false)));
        } catch (error) {
          this.countCloudError(error, report, 'pendingDownloads');
        } finally {
          onProgress(++done, total);
        }
      }

      // 4. Files still to upload, for every local project that is not in conflict or arriving.
      const skip = new Set([...plan.conflicts, ...session.downloads.keys()]);
      for (const id of await this.local.listIds()) {
        if (!skip.has(id)) queued.push(...(await this.queueUploads(id, session)));
      }
      if (this.stopRequested) {
        for (const it of queued) it.status = 'cancelled';
      }
      this.addItems(queued);
      await this.drain();
      tally(report, this.itemsIn(queued), session.downloads);

      // 5. Entries the plan says to forget.
      for (const id of plan.forget) delete state.last[id];
      await save();
      return report;
    } finally {
      this.setBusy();
    }
  }

  /**
   * Settles a project in conflict. 'local' sends this phone's copy over the account's, 'remote'
   * takes the account's copy over this phone's, as a download does (all files first).
   */
  async resolveConflict(
    userId: string,
    id: string,
    choice: 'local' | 'remote'
  ): Promise<SyncReport> {
    await this.draining;
    const report = emptyReport();
    const session = await this.sessionFor(userId, report);
    let queued: Transfer[] = [];
    try {
      if (choice === 'local') {
        if (await this.sendRow(id, session.state)) {
          report.uploaded++;
          queued = await this.queueUploads(id, session);
        }
      } else {
        queued = await this.queueDownload(id, true, session, true);
      }
    } catch (error) {
      this.countCloudError(error, report, choice === 'local' ? 'failed' : 'pendingDownloads');
    }
    this.addItems(queued);
    await this.drain();
    const only = new Map([...session.downloads].filter(([key]) => key === id));
    tally(report, this.itemsIn(queued), only);
    await this.local.saveState(userId, session.state);
    return report;
  }

  /** Stops one transfer, or takes it off the list while it waits. */
  cancel(transferId: string): void {
    const it = this.transfers.get().items.find((x) => x.id === transferId);
    if (!it) return;
    if (it.status === 'queued') this.patch(transferId, { status: 'cancelled' });
    else if (it.status === 'running') this.controllers.get(transferId)?.abort();
  }

  /** Stops everything: the rows still to send, the waiting transfers and the running one. */
  cancelAll(): void {
    this.stopRequested = true;
    this.transfers.set((s) => ({
      ...s,
      items: s.items.map((x) => (x.status === 'queued' ? { ...x, status: 'cancelled' } : x)),
    }));
    for (const ctl of this.controllers.values()) ctl.abort();
  }

  /** Tries a failed or cancelled transfer again; a download goes on from where it stopped. */
  retry(transferId: string): Promise<void> {
    return this.requeue((x) => x.id === transferId);
  }

  /** Tries every failed or cancelled transfer again. */
  retryAll(): Promise<void> {
    return this.requeue(() => true);
  }

  /** Takes the finished transfers off the list. */
  clearFinished(): void {
    this.transfers.set((s) => ({ ...s, items: s.items.filter((x) => x.status !== 'done') }));
  }

  private requeue(pick: (it: Transfer) => boolean): Promise<void> {
    if (!this.session) return Promise.resolve();
    this.stopRequested = false;
    this.transfers.set((s) => ({
      ...s,
      items: s.items.map((x) =>
        (x.status === 'failed' || x.status === 'cancelled') && pick(x)
          ? { ...x, status: 'queued', error: undefined }
          : x
      ),
    }));
    return this.drain();
  }

  /** The session of `userId`, kept from its last run, or a new one. */
  private async sessionFor(userId: string, report: SyncReport): Promise<Session> {
    if (this.session?.userId === userId) {
      this.session.report = report;
      return this.session;
    }
    const state = await this.local.loadState(userId);
    this.session = { userId, state, report, downloads: new Map(), uploads: new Map() };
    return this.session;
  }

  /** Runs the waiting transfers one at a time, until none is left. */
  private drain(): Promise<void> {
    if (!this.draining) {
      this.draining = (async () => {
        this.setBusy(true);
        try {
          for (;;) {
            const next = this.transfers.get().items.find((x) => x.status === 'queued');
            if (!next || !this.session) break;
            await this.transfer(next, this.session);
          }
        } finally {
          this.draining = null;
          this.setBusy();
        }
      })();
    }
    return this.draining;
  }

  private async transfer(item: Transfer, session: Session): Promise<void> {
    const ctl = new AbortController();
    this.controllers.set(item.id, ctl);
    this.patch(item.id, { status: 'running', bytes: 0, error: undefined });
    let shown = -1;
    const hooks: TransferHooks = {
      signal: ctl.signal,
      onProgress: (bytes, total) => {
        // One store update per percent, not one per native event.
        const pct = total > 0 ? Math.floor((bytes * 100) / total) : 0;
        if (pct === shown) return;
        shown = pct;
        this.patch(item.id, total > 0 ? { bytes, total } : { bytes });
      },
    };
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          if (item.direction === 'upload') await this.uploadOne(item, session, hooks);
          else await this.downloadOne(item, session, hooks);
          this.patch(item.id, { status: 'done' });
          if (item.direction === 'download') await this.finishDownload(item.projectId, session);
          return;
        } catch (error) {
          const kind: TransferError = ctl.signal.aborted
            ? 'cancelled'
            : error instanceof CloudError
              ? error.kind
              : 'failed';
          if (kind === 'cancelled') {
            this.patch(item.id, { status: 'cancelled' });
            return;
          }
          if (kind === 'offline' && attempt < this.retryDelaysMs.length) {
            await pause(this.retryDelaysMs[attempt], ctl.signal);
            if (!ctl.signal.aborted) continue;
            this.patch(item.id, { status: 'cancelled' });
            return;
          }
          if (!(error instanceof CloudError)) console.warn('PM_SYNC_TRANSFER', String(error));
          this.patch(item.id, { status: 'failed', error: kind });
          if (SERVER_WIDE.includes(kind)) {
            this.transfers.set((s) => ({
              ...s,
              items: s.items.map((x) =>
                x.status === 'queued' ? { ...x, status: 'failed', error: kind } : x
              ),
            }));
          }
          return;
        }
      }
    } finally {
      this.controllers.delete(item.id);
    }
  }

  private async uploadOne(item: Transfer, session: Session, hooks: TransferHooks) {
    const src = session.uploads.get(item.id);
    if (!src) throw new CloudError('failed', 'upload source lost');
    await this.files.upload(item.projectId, item.key, src.uri, hooks);
    session.state.uploaded[`${item.projectId}/${item.key}`] = {
      size: src.size,
      modificationTime: src.modificationTime,
    };
    await this.local.saveState(session.userId, session.state);
  }

  private async downloadOne(item: Transfer, session: Session, hooks: TransferHooks) {
    const job = session.downloads.get(item.projectId);
    const t = job?.targets.find((x) => x.key === item.key);
    if (!t) throw new CloudError('failed', 'download job lost');
    const part = `${t.target}.part`;
    // A part as big as the file arrived whole on an earlier try that stopped right after.
    const have = await this.local.fileInfo(part);
    if (have?.exists && t.size > 0 && have.size === t.size) return;
    await this.files.download(item.projectId, item.key, part, hooks);
  }

  /** Writes a downloaded project once every one of its files arrived. */
  private async finishDownload(id: string, session: Session): Promise<void> {
    const job = session.downloads.get(id);
    if (!job) return;
    const items = this.transfers
      .get()
      .items.filter((x) => x.direction === 'download' && x.projectId === id);
    if (items.some((x) => x.status !== 'done')) return;
    session.downloads.delete(id);
    const { row, alreadyHere, targets } = job;
    for (const t of targets) await this.local.move(`${t.target}.part`, t.target);
    const rewrite = new Map(targets.map((t) => [t.uri, t.target]));
    const blobs: Record<string, string> = {};
    for (const [key, text] of Object.entries(row.payload.blobs)) {
      blobs[key] = rewriteUris(text, rewrite);
    }
    await this.local.writeBlobs(id, blobs, !alreadyHere);
    const back = await this.local.readBlobs(id);
    const { state } = session;
    state.last[id] = { hash: fingerprint({ blobs: back }), remoteUpdatedAt: row.updatedAt };

    // The files are already on the server under their original keys: remember those keys and
    // their size and time, so the next run does not upload them again.
    for (const t of targets) {
      state.fileKeys[`${id}|${t.target}`] = t.key;
      const info = await this.local.fileInfo(t.target);
      if (info)
        state.uploaded[`${id}/${t.key}`] = {
          size: info.size,
          modificationTime: info.modificationTime,
        };
    }
    session.report.downloaded++;
    session.report.filesDownloaded += targets.length;
    await this.local.saveState(session.userId, state);
  }

  /** Sends one local project's row. Returns false when there is no local project to send. */
  private async sendRow(id: string, state: SyncState): Promise<boolean> {
    const blobs = await this.local.readBlobs(id);
    if (!blobs[`project:${id}`]) return false;
    const hash = fingerprint({ blobs });
    const files: CloudFile[] = [];
    for (const ref of await this.fileRefs(id, blobs, state)) {
      if (ref.info?.exists) files.push({ key: ref.key, uri: ref.uri, size: ref.info.size });
    }
    const updatedAt = new Date().toISOString();
    await this.cloud.upsert({ id, name: nameOf(blobs, id), payload: { blobs }, files, updatedAt });
    state.last[id] = { hash, remoteUpdatedAt: updatedAt };
    return true;
  }

  /** The transfers for the files of one project that the server does not have yet. */
  private async queueUploads(id: string, session: Session): Promise<Transfer[]> {
    const { state, report } = session;
    const blobs = await this.local.readBlobs(id);
    const name = nameOf(blobs, id);
    const out: Transfer[] = [];
    for (const ref of await this.fileRefs(id, blobs, state)) {
      if (!ref.info?.exists) {
        report.missingFiles++;
        if (!report.missingProjects.includes(name)) report.missingProjects.push(name);
        continue;
      }
      const { size, modificationTime } = ref.info;
      const mark = state.uploaded[`${id}/${ref.key}`];
      if (mark && mark.size === size && mark.modificationTime === modificationTime) continue;
      const tid = transferId('upload', id, ref.key);
      session.uploads.set(tid, { uri: ref.uri, size, modificationTime });
      out.push(newTransfer(tid, 'upload', id, name, ref.key, size));
    }
    return out;
  }

  /**
   * Fetches a project's row and queues its files. A copy here that changed since the last sync
   * is a conflict (unless `force`) and queues nothing. A row without files is written now.
   */
  private async queueDownload(
    id: string,
    alreadyHere: boolean,
    session: Session,
    force: boolean
  ): Promise<Transfer[]> {
    const { state, report } = session;
    const row = await this.cloud.get(id);
    if (!isValidRemote(id, row)) {
      report.failed++;
      return [];
    }
    if (alreadyHere && !force) {
      // Only a copy that is exactly what was last synced may be replaced; any other local edit
      // (or a copy this device never synced) is kept and reported.
      const hash = fingerprint({ blobs: await this.local.readBlobs(id) });
      if (!state.last[id] || state.last[id].hash !== hash) {
        report.conflicts.push(row.name);
        return [];
      }
    }
    const targets = row.files.map((f) => ({
      key: f.key,
      uri: f.uri,
      target: this.local.targetUri(id, f.key),
      size: typeof f.size === 'number' ? f.size : 0,
    }));
    session.downloads.set(id, { row, alreadyHere, targets });
    if (targets.length === 0) {
      await this.finishDownload(id, session);
      return [];
    }
    return targets.map((t) =>
      newTransfer(transferId('download', id, t.key), 'download', id, row.name, t.key, t.size)
    );
  }

  /** Adds transfers to the list; an older entry with the same id is replaced. */
  private addItems(items: Transfer[]) {
    if (!items.length) return;
    const ids = new Set(items.map((x) => x.id));
    this.transfers.set((s) => ({
      ...s,
      items: [...s.items.filter((x) => !ids.has(x.id)), ...items],
    }));
  }

  /** The current state of the given transfers. */
  private itemsIn(items: Transfer[]): Transfer[] {
    const ids = new Set(items.map((x) => x.id));
    return this.transfers.get().items.filter((x) => ids.has(x.id));
  }

  private patch(id: string, change: Partial<Transfer>) {
    this.transfers.set((s) => ({
      ...s,
      items: s.items.map((x) => (x.id === id ? { ...x, ...change } : x)),
    }));
  }

  /** Busy while a run or a drain is going. */
  private setBusy(on = false) {
    const busy = on || !!this.draining;
    if (this.transfers.get().busy !== busy) this.transfers.set((s) => ({ ...s, busy }));
  }

  private countCloudError(
    error: unknown,
    report: SyncReport,
    counter: 'failed' | 'pendingUploads' | 'pendingDownloads'
  ): void {
    if (!(error instanceof CloudError)) throw error;
    if (error.kind === 'offline') report.serverOffline = true;
    if (error.kind === 'forbidden') report.serverForbidden = true;
    report[counter]++;
  }

  private async fileRefs(id: string, blobs: Record<string, string>, state: SyncState) {
    const uris = new Set<string>();
    for (const text of Object.values(blobs)) {
      for (const uri of collectFileUris(text)) uris.add(uri);
    }
    return Promise.all(
      [...uris].map(async (uri) => ({
        uri,
        key: keyOf(id, uri, state),
        info: await this.local.fileInfo(uri),
      }))
    );
  }
}

function newTransfer(
  id: string,
  direction: Transfer['direction'],
  projectId: string,
  projectName: string,
  key: string,
  total: number
): Transfer {
  return { id, direction, projectId, projectName, key, bytes: 0, total, status: 'queued' };
}

/** Adds what the transfers did to the report: files moved, files left, server-wide trouble. */
function tally(report: SyncReport, items: Transfer[], unfinished: Map<string, DownloadJob>) {
  for (const it of items) {
    if (it.direction === 'upload') {
      if (it.status === 'done') report.filesUploaded++;
      else report.pendingUploads++;
    }
    if (it.error === 'offline') report.serverOffline = true;
    if (it.error === 'forbidden') report.serverForbidden = true;
  }
  report.pendingDownloads += unfinished.size;
}
