import * as FileSystem from 'expo-file-system/legacy';
import { CONFIG } from '@core/infrastructure/config';
import { supabase } from '@core/infrastructure/supabase';
import {
  CloudError,
  type CloudErrorKind,
  type CloudFileStore,
  type TransferHooks,
} from '../../ports/ProjectCloud';

function fileUrl(projectId: string, key: string): string {
  return `${CONFIG.mediaServerUrl}/files/${encodeURIComponent(projectId)}/${encodeURIComponent(key)}`;
}

/** A fresh token on every call: the media server checks it with Supabase each time. */
async function authorization(): Promise<Record<string, string>> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new CloudError('unauthorized');
  return { Authorization: `Bearer ${token}` };
}

// 507 (quota) and anything else is 'failed': that one file is refused, the rest are still tried.
// 502 and 504 are what the ngrok tunnel answers while the PC behind it is off.
// With the PC off, ngrok answers the tunnel's URL itself (404 ERR_NGROK_3200) and names the error
// in a header: that is the server being down, not a missing file.
function kindOfStatus(status: number, headers: Record<string, string> = {}): CloudErrorKind {
  if (Object.keys(headers).some((h) => h.toLowerCase() === 'ngrok-error-code')) return 'offline';
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'notFound';
  if (status === 502 || status === 503 || status === 504) return 'offline';
  return 'failed';
}

function cancelledError(signal?: AbortSignal): CloudError | null {
  return signal?.aborted ? new CloudError('cancelled') : null;
}

/** Calls `stop` when the signal aborts; returns the unhook. */
function onAbort(signal: AbortSignal | undefined, stop: () => void): () => void {
  if (!signal) return () => {};
  const handler = () => stop();
  signal.addEventListener('abort', handler);
  return () => signal.removeEventListener('abort', handler);
}

/** The owner's media server (media-server/). A request that never answers means the PC is off. */
export class MediaServerFiles implements CloudFileStore {
  async upload(
    projectId: string,
    key: string,
    localUri: string,
    hooks: TransferHooks = {}
  ): Promise<void> {
    const before = cancelledError(hooks.signal);
    if (before) throw before;
    const headers = await authorization();
    const task = FileSystem.createUploadTask(
      fileUrl(projectId, key),
      localUri,
      { httpMethod: 'PUT', uploadType: FileSystem.FileSystemUploadType.BINARY_CONTENT, headers },
      (p) => hooks.onProgress?.(p.totalBytesSent, p.totalBytesExpectedToSend)
    );
    const unhook = onAbort(hooks.signal, () => void task.cancelAsync().catch(() => {}));
    // shortcut: an upload starts over on every try (no resume), add Content-Range resume if big videos over a weak link fail often
    let res: FileSystem.FileSystemUploadResult | null | undefined;
    try {
      res = await task.uploadAsync();
    } catch {
      throw cancelledError(hooks.signal) ?? new CloudError('offline');
    } finally {
      unhook();
    }
    if (!res) throw cancelledError(hooks.signal) ?? new CloudError('offline');
    if (res.status < 200 || res.status > 299) {
      throw new CloudError(kindOfStatus(res.status, res.headers), `HTTP ${res.status}`);
    }
  }

  async download(
    projectId: string,
    key: string,
    toUri: string,
    hooks: TransferHooks = {}
  ): Promise<void> {
    const before = cancelledError(hooks.signal);
    if (before) throw before;
    const headers = await authorization();
    await FileSystem.makeDirectoryAsync(toUri.slice(0, toUri.lastIndexOf('/')), {
      intermediates: true,
    });
    const part = await FileSystem.getInfoAsync(toUri);
    const have = part.exists && !part.isDirectory ? part.size : 0;
    // The native side sends `Range: bytes=<have>-` and appends to the file; the server answers 206.
    const task = FileSystem.createDownloadResumable(
      fileUrl(projectId, key),
      toUri,
      { headers },
      (p) => hooks.onProgress?.(p.totalBytesWritten, p.totalBytesExpectedToWrite),
      have > 0 ? String(have) : undefined
    );
    // Pausing (not cancelling) keeps the bytes already received for the next try.
    const unhook = onAbort(hooks.signal, () => void task.pauseAsync().catch(() => {}));
    let res: FileSystem.FileSystemDownloadResult | undefined;
    try {
      res = await task.downloadAsync();
    } catch {
      throw cancelledError(hooks.signal) ?? new CloudError('offline');
    } finally {
      unhook();
    }
    if (!res) throw cancelledError(hooks.signal) ?? new CloudError('offline');
    const resumedOk = have > 0 && res.status === 206;
    if (res.status === 200 && have > 0) {
      // The server ignored the range and the whole file was appended to the part: start over.
      await FileSystem.deleteAsync(toUri, { idempotent: true });
      return this.download(projectId, key, toUri, hooks);
    }
    if (res.status !== 200 && !resumedOk) {
      // An error answer's body was written (or appended) to the file: never keep it.
      await FileSystem.deleteAsync(toUri, { idempotent: true });
      throw new CloudError(kindOfStatus(res.status, res.headers), `HTTP ${res.status}`);
    }
  }
}
