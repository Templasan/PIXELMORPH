import * as FileSystem from 'expo-file-system/legacy';
import { CONFIG } from '@core/infrastructure/config';
import { supabase } from '@core/infrastructure/supabase';
import { CloudError } from '../../ports/ProjectCloud';
import type { WorkplaceFiles } from '../../ports/Workplace';

const url = (workplaceId: string, projectId: string, key: string) =>
  `${CONFIG.mediaServerUrl}/ws/${encodeURIComponent(workplaceId)}/${encodeURIComponent(projectId)}/${encodeURIComponent(key)}`;

async function authorization(): Promise<Record<string, string>> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new CloudError('unauthorized');
  return { Authorization: `Bearer ${token}` };
}

function fail(status: number): never {
  const kind =
    status === 401
      ? 'unauthorized'
      : status === 403
        ? 'forbidden'
        : status === 503
          ? 'offline'
          : 'failed';
  throw new CloudError(kind, `HTTP ${status}`);
}

/** A workplace's files on the owner's media server (media-server/, /ws routes). */
export class WorkplaceMediaFiles implements WorkplaceFiles {
  async upload(workplaceId: string, projectId: string, key: string, localUri: string) {
    const res = await FileSystem.uploadAsync(url(workplaceId, projectId, key), localUri, {
      httpMethod: 'PUT',
      uploadType: FileSystem.FileSystemUploadType.BINARY_CONTENT,
      headers: await authorization(),
    }).catch(() => {
      throw new CloudError('offline');
    });
    if (res.status < 200 || res.status > 299) fail(res.status);
  }

  async download(workplaceId: string, projectId: string, key: string, toUri: string) {
    await FileSystem.makeDirectoryAsync(toUri.slice(0, toUri.lastIndexOf('/')), {
      intermediates: true,
    });
    const res = await FileSystem.downloadAsync(url(workplaceId, projectId, key), toUri, {
      headers: await authorization(),
    }).catch(() => {
      throw new CloudError('offline');
    });
    if (res.status !== 200) {
      await FileSystem.deleteAsync(toUri, { idempotent: true });
      fail(res.status);
    }
  }
}
