// The sync's file transfer list, as the transfer manager screen shows it. Pure, for Jest.

export type TransferStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';

/** Why a transfer failed: a CloudErrorKind. */
export type TransferError =
  | 'offline'
  | 'unauthorized'
  | 'forbidden'
  | 'notFound'
  | 'failed'
  | 'cancelled';

export interface Transfer {
  /** `up:` or `down:`, then `projectId/key`. */
  id: string;
  direction: 'upload' | 'download';
  projectId: string;
  projectName: string;
  key: string;
  /** Bytes moved so far, and the file's size (0 while unknown). */
  bytes: number;
  total: number;
  status: TransferStatus;
  error?: TransferError;
}

export interface TransfersState {
  /** A transfer is running or waiting to. */
  busy: boolean;
  items: Transfer[];
}

export function transferId(direction: Transfer['direction'], projectId: string, key: string) {
  return `${direction === 'upload' ? 'up' : 'down'}:${projectId}/${key}`;
}

/** The whole list in one figure, for the overall progress bar. */
export function transferTotals(items: Transfer[]) {
  let bytes = 0;
  let total = 0;
  let done = 0;
  let failed = 0;
  let active = 0;
  let cancelled = 0;
  // Cancelled files stay in the figures: a list with only cancelled files must not read "0 of 0".
  for (const it of items) {
    total += it.total;
    bytes += it.status === 'done' ? it.total : Math.min(it.bytes, it.total);
    if (it.status === 'done') done++;
    else if (it.status === 'failed') failed++;
    else if (it.status === 'cancelled') cancelled++;
    else active++;
  }
  return { bytes, total, done, failed, cancelled, active, share: total > 0 ? bytes / total : 0 };
}
