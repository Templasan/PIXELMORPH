import {
  WorkplaceSession,
  WorkplaceUseCase,
  type WorkplaceLocal,
  type WorkplaceMeta,
} from './WorkplaceUseCase';
import type { WorkplaceCloud, WorkplaceFiles, WorkplaceStep } from '../../ports/Workplace';
import type { WorkplaceState } from '../../domain/workplace/workplaceState';

const WP = 'wp-1';

/** The server: one chain of steps per project; a second step on the same parent is refused. */
function fakeServer() {
  const projects = new Map<string, { name: string; format: number; base: WorkplaceState }>();
  const steps: (WorkplaceStep & { projectId: string })[] = [];
  const files = new Map<string, string>();
  const listeners: (() => void)[] = [];
  let seq = 0;
  const cloud = {
    async addProject(
      _wp: string,
      row: { projectId: string; name: string; format: number; base: WorkplaceState }
    ) {
      projects.set(row.projectId, row);
    },
    async getProject(_wp: string, projectId: string) {
      return { projectId, ...projects.get(projectId)! };
    },
    async stepsAfter(_wp: string, projectId: string, after: number) {
      return steps.filter((s) => s.projectId === projectId && s.seq > after);
    },
    async pushStep(
      _wp: string,
      projectId: string,
      step: { parentId: string | null; change: never }
    ) {
      if (steps.some((s) => s.projectId === projectId && s.parentId === step.parentId))
        return 'conflict';
      seq += 1;
      const saved = { id: `s${seq}`, seq, authorId: 'someone', projectId, ...step };
      steps.push(saved);
      listeners.forEach((l) => l());
      return { id: saved.id, seq };
    },
    subscribe(_wp: string, _p: string, onStep: () => void) {
      listeners.push(onStep);
      return () => undefined;
    },
    async ping() {
      return true;
    },
  } as unknown as WorkplaceCloud;
  const store: WorkplaceFiles = {
    async upload(_wp, projectId, key, uri) {
      files.set(`${projectId}/${key}`, uri);
    },
    async download(_wp, projectId, key) {
      if (!files.has(`${projectId}/${key}`)) throw new Error('missing');
    },
  };
  return { cloud, store, steps, files };
}

/** One phone: its saved projects and files in memory. */
function fakePhone(name: string) {
  const states = new Map<string, WorkplaceState>();
  const metas = new Map<string, WorkplaceMeta>();
  const files = new Set<string>();
  let next = 0;
  const local: WorkplaceLocal = {
    async readState(id) {
      return states.get(id) ?? null;
    },
    async writeState(id, state) {
      states.set(id, state);
    },
    async removeProject(id) {
      states.delete(id);
    },
    async adoptAsPersonal() {},
    newProjectId: () => `new${++next}`,
    async fileExists(uri) {
      return files.has(uri);
    },
    async copyFile(_from, to) {
      files.add(to);
    },
    targetUri: (id, key) => `file:///${name}/media/${id}/ws/${key}`,
    async move(from, to) {
      files.delete(from);
      files.add(to);
    },
    async remove(uri) {
      files.delete(uri);
    },
    async loadMeta(id) {
      return metas.get(id) ? structuredClone(metas.get(id)!) : null;
    },
    async saveMeta(meta) {
      metas.set(meta.projectId, structuredClone(meta));
    },
    async deleteMeta(id) {
      metas.delete(id);
    },
    async listMeta() {
      return [...metas.values()];
    },
  };
  return { local, states, files };
}

const op = (id: string, type: string) => ({ id, type, params: { from: 0, to: 1 }, timestamp: 0 });

function setUp() {
  const server = fakeServer();
  const a = fakePhone('a');
  const b = fakePhone('b');
  // Tests download "files" by adding the target path the way a real move would.
  const ucA = new WorkplaceUseCase(server.cloud, server.store, a.local);
  const ucB = new WorkplaceUseCase(server.cloud, server.store, b.local);
  a.files.add('file:///a/media/orig/photo.jpg');
  a.states.set('orig', {
    blobs: { project: '{"id":"orig","uri":"file:///a/media/orig/photo.jpg"}' },
    timeline: null,
    past: [],
    future: [],
  });
  return { server, a, b, ucA, ucB };
}

const ui = (choice: 'reapply' | 'discard' = 'reapply') => ({
  replaced: 0,
  asked: [] as string[][],
  onReplaced() {
    this.replaced++;
  },
  async onConflict(names: string[]) {
    this.asked.push(names);
    return choice;
  },
  onStatus() {},
});

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('WorkplaceUseCase', () => {
  it('a shared copy reaches another phone with its own file paths and the new id', async () => {
    const { server, a, b, ucA, ucB } = setUp();
    const { id, missing } = await ucA.shareCopy(WP, 'orig', 'Praia');
    expect(id).toBe('new1');
    expect(missing).toBe(0);
    expect(a.states.get('orig')).toBeDefined(); // the original stays
    expect([...server.files.keys()]).toHaveLength(1);

    const metaB = await ucB.open(WP, id);
    const project = metaB.headState.blobs.project!;
    expect(project).toContain('"id":"new1"');
    expect(project).toMatch(/file:\/\/\/b\/media\/new1\/ws\//);
    expect(b.states.get(id)).toEqual(metaB.headState);
  });

  it('steps go out from one phone and come in on the other', async () => {
    const { a, b, ucA, ucB } = setUp();
    const { id } = await ucA.shareCopy(WP, 'orig', 'Praia');
    const metaA = (await ucA.loadMeta(id))!;
    const metaB = await ucB.open(WP, id);

    const edited = { ...a.states.get(id)!, past: [op('x', 'brightness')] };
    expect(await ucA.publish(metaA, edited)).toBe('sent');
    expect(await ucA.publish(metaA, edited)).toBe('nothing');

    expect(await ucB.catchUp(metaB)).toEqual(['someone']);
    expect(metaB.headState.past.map((e) => e.id)).toEqual(['x']);
    expect(b.states.get(id)!.past).toEqual([]); // the editors' copy is the session's to replace
  });

  it('a step on an old head is refused, and the session offers to reapply on top', async () => {
    const { a, b, ucA, ucB } = setUp();
    const { id } = await ucA.shareCopy(WP, 'orig', 'Praia');
    const metaA = (await ucA.loadMeta(id))!;
    const metaB = await ucB.open(WP, id);

    // A sends first; B edited the same head meanwhile.
    expect(await ucA.publish(metaA, { ...a.states.get(id)!, past: [op('a1', 'brightness')] })).toBe(
      'sent'
    );
    b.states.set(id, { ...b.states.get(id)!, past: [op('b1', 'contrast')] });
    expect(await ucB.publish(structuredClone(metaB), b.states.get(id)!)).toBe('conflict');

    const seen = ui('reapply');
    const session = new WorkplaceSession(ucB, metaB, 'editor', { someone: 'Ana' }, seen);
    session.start();
    session.localChanged();
    await new Promise((r) => setTimeout(r, 900));
    await flush();
    expect(seen.asked).toEqual([['Ana']]);
    expect(seen.replaced).toBe(1);
    // Both edits survive, mine after theirs, and mine went out as the next step.
    expect(b.states.get(id)!.past.map((e) => e.id)).toEqual(['a1', 'b1']);
    expect(metaB.head?.seq).toBe(2);
    await session.close();
  });

  it('discarding keeps the server state and sends nothing', async () => {
    const { a, b, ucA, ucB, server } = setUp();
    const { id } = await ucA.shareCopy(WP, 'orig', 'Praia');
    const metaA = (await ucA.loadMeta(id))!;
    const metaB = await ucB.open(WP, id);
    await ucA.publish(metaA, { ...a.states.get(id)!, past: [op('a1', 'brightness')] });
    b.states.set(id, { ...b.states.get(id)!, past: [op('b1', 'contrast')] });
    const session = new WorkplaceSession(ucB, metaB, 'editor', {}, ui('discard'));
    session.start();
    await session.close();
    expect(server.steps).toHaveLength(1);
    expect(b.states.get(id)!.past.map((e) => e.id)).toEqual(['a1']);
  });

  it('a viewer gets the server state and never sends', async () => {
    const { a, b, ucA, ucB, server } = setUp();
    const { id } = await ucA.shareCopy(WP, 'orig', 'Praia');
    const metaA = (await ucA.loadMeta(id))!;
    const metaB = await ucB.open(WP, id);
    await ucA.publish(metaA, { ...a.states.get(id)!, past: [op('a1', 'brightness')] });

    b.states.set(id, { ...b.states.get(id)!, past: [op('b1', 'contrast')] });
    const viewer = new WorkplaceSession(ucB, metaB, 'viewer', {}, ui());
    viewer.start();
    viewer.localChanged();
    await new Promise((r) => setTimeout(r, 900));
    await viewer.close();
    expect(server.steps).toHaveLength(1);
    expect(b.states.get(id)!.past.map((e) => e.id)).toEqual(['a1']);
  });
});
