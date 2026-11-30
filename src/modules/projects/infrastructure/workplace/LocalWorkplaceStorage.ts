import AsyncStorage from '@react-native-async-storage/async-storage';
import * as FileSystem from 'expo-file-system/legacy';
import { LocalHistoryRepository } from '@core/history/LocalHistoryRepository';
import { MEDIA_DIR_NAME } from '@core/reliability/storageUsage';
import {
  STATE_BLOBS,
  type LogEntry,
  type WorkplaceState,
} from '../../domain/workplace/workplaceState';
import type { WorkplaceLocal, WorkplaceMeta } from '../../application/usecases/WorkplaceUseCase';
import { generateProjectId } from '../../application/usecases/CreateProjectUseCase';
import { LocalProjectRepository } from '../repositories/LocalProjectRepository';
import { FileSystemMediaFileStore } from '../FileSystemMediaFileStore';

/** Same key as LocalProjectRepository's list. Workplace projects stay out of it (and of sync). */
const PROJECT_LIST_KEY = 'projectList';
const META_LIST_KEY = 'workplaceProjects';
const metaKey = (id: string) => `workplaceMeta:${id}`;
const mediaDir = (id: string) => `${FileSystem.documentDirectory}${MEDIA_DIR_NAME}/${id}/`;
/** Where the video editor keeps a project's timeline (VideoEditorWebScreen, timelineFile.ts). */
const timelinePath = (id: string) => `${mediaDir(id)}timeline.json`;

async function readJsonList(key: string): Promise<string[]> {
  try {
    const list: unknown = JSON.parse((await AsyncStorage.getItem(key)) ?? '[]');
    return Array.isArray(list) ? (list as string[]) : [];
  } catch {
    return [];
  }
}

async function ensureDir(uri: string) {
  await FileSystem.makeDirectoryAsync(uri.slice(0, uri.lastIndexOf('/')), { intermediates: true });
}

/** A workplace project lives on this phone like any project, outside the personal list. */
export class LocalWorkplaceStorage implements WorkplaceLocal {
  private history = new LocalHistoryRepository();

  async readState(id: string): Promise<WorkplaceState | null> {
    const pairs = await AsyncStorage.multiGet(STATE_BLOBS.map((name) => `${name}:${id}`));
    if (pairs[0][1] == null) return null;
    const blobs: WorkplaceState['blobs'] = {};
    STATE_BLOBS.forEach((name, i) => {
      if (pairs[i][1] != null) blobs[name] = pairs[i][1] as string;
    });
    const log = await this.history.load(id).catch(() => null);
    const timeline = await FileSystem.readAsStringAsync(timelinePath(id)).catch(() => null);
    return {
      blobs,
      timeline,
      past: (log?.past ?? []) as unknown as LogEntry[],
      future: (log?.future ?? []) as unknown as LogEntry[],
    };
  }

  async writeState(id: string, state: WorkplaceState): Promise<void> {
    const set: [string, string][] = [];
    const drop: string[] = [];
    for (const name of STATE_BLOBS) {
      const value = state.blobs[name];
      if (value === undefined) drop.push(`${name}:${id}`);
      else set.push([`${name}:${id}`, value]);
    }
    await AsyncStorage.multiSet(set);
    if (drop.length) await AsyncStorage.multiRemove(drop);
    await this.history.save(id, {
      past: state.past as never,
      future: state.future as never,
    });
    if (state.timeline === null) {
      await FileSystem.deleteAsync(timelinePath(id), { idempotent: true });
    } else {
      await ensureDir(timelinePath(id));
      await FileSystem.writeAsStringAsync(timelinePath(id), state.timeline);
    }
  }

  async removeProject(id: string): Promise<void> {
    await new LocalProjectRepository().delete(id);
    await new FileSystemMediaFileStore().removeProjectFiles(id);
  }

  async adoptAsPersonal(id: string): Promise<void> {
    const list = await readJsonList(PROJECT_LIST_KEY);
    if (!list.includes(id))
      await AsyncStorage.setItem(PROJECT_LIST_KEY, JSON.stringify([...list, id]));
  }

  newProjectId(): string {
    return generateProjectId();
  }

  async fileExists(uri: string): Promise<boolean> {
    const info = await FileSystem.getInfoAsync(uri).catch(() => null);
    return !!info?.exists;
  }

  async copyFile(from: string, to: string): Promise<void> {
    await ensureDir(to);
    await FileSystem.copyAsync({ from, to });
  }

  targetUri(id: string, key: string): string {
    return `${mediaDir(id)}ws/${key}`;
  }

  async move(from: string, to: string): Promise<void> {
    await ensureDir(to);
    await FileSystem.deleteAsync(to, { idempotent: true });
    await FileSystem.moveAsync({ from, to });
  }

  async remove(uri: string): Promise<void> {
    await FileSystem.deleteAsync(uri, { idempotent: true });
  }

  async loadMeta(id: string): Promise<WorkplaceMeta | null> {
    try {
      return JSON.parse(
        (await AsyncStorage.getItem(metaKey(id))) ?? 'null'
      ) as WorkplaceMeta | null;
    } catch {
      return null;
    }
  }

  async saveMeta(meta: WorkplaceMeta): Promise<void> {
    await AsyncStorage.setItem(metaKey(meta.projectId), JSON.stringify(meta));
    const list = await readJsonList(META_LIST_KEY);
    if (!list.includes(meta.projectId)) {
      await AsyncStorage.setItem(META_LIST_KEY, JSON.stringify([...list, meta.projectId]));
    }
  }

  async deleteMeta(id: string): Promise<void> {
    await AsyncStorage.removeItem(metaKey(id));
    const list = await readJsonList(META_LIST_KEY);
    await AsyncStorage.setItem(META_LIST_KEY, JSON.stringify(list.filter((x) => x !== id)));
  }

  async listMeta(): Promise<WorkplaceMeta[]> {
    const ids = await readJsonList(META_LIST_KEY);
    const metas = await Promise.all(ids.map((id) => this.loadMeta(id)));
    return metas.filter((m): m is WorkplaceMeta => m !== null);
  }
}
