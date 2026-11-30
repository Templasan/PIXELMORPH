import type { Transfer } from '@modules/projects';

export type Translate = (text: string, params?: Record<string, string | number>) => string;

/** "1,2 MB": comma decimals (pt style), B/KB/MB/GB. */
export function formatBytes(n: number): string {
  if (n < 1024) return `${Math.max(0, Math.round(n))} B`;
  const units = ['KB', 'MB', 'GB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(1).replace('.', ',')} ${units[i]}`;
}

export function transferPercent(it: Pick<Transfer, 'bytes' | 'total' | 'status'>): number {
  if (it.status === 'done') return 100;
  return it.total > 0 ? Math.min(100, Math.floor((it.bytes / it.total) * 100)) : 0;
}

const REASONS: Record<string, string> = {
  offline: 'servidor fora do ar',
  unauthorized: 'entre na conta de novo',
  forbidden: 'conta sem acesso ao servidor',
  notFound: 'arquivo não está no servidor',
  failed: 'o servidor recusou o arquivo',
};

export function transferStatusText(it: Transfer, t: Translate): string {
  switch (it.status) {
    case 'queued':
      return t('Na fila');
    case 'running': {
      const n = transferPercent(it);
      return it.direction === 'upload' ? t('Enviando {n}%', { n }) : t('Baixando {n}%', { n });
    }
    case 'done':
      return t('Concluído');
    case 'cancelled':
      return t('Cancelado');
    default:
      return t('Falhou: {reason}', { reason: t(REASONS[it.error ?? 'failed'] ?? REASONS.failed) });
  }
}
