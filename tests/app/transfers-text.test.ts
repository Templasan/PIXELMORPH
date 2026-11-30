import { formatBytes, transferStatusText } from '../../src/app/screens/transfersText';

const t = (s: string, p: Record<string, string | number> = {}) =>
  s.replace(/\{(\w+)\}/g, (_, k) => String(p[k]));
const base = {
  id: 'a',
  direction: 'upload' as const,
  projectId: 'p',
  projectName: 'P',
  key: 'k',
  bytes: 450,
  total: 1000,
};

test('formats bytes with comma decimals', () => {
  expect(formatBytes(500)).toBe('500 B');
  expect(formatBytes(1.2 * 1024 * 1024)).toBe('1,2 MB');
  expect(formatBytes(40 * 1024 ** 3)).toBe('40,0 GB');
});

test('status text', () => {
  expect(transferStatusText({ ...base, status: 'running' }, t)).toBe('Enviando 45%');
  expect(transferStatusText({ ...base, direction: 'download', status: 'running' }, t)).toBe(
    'Baixando 45%'
  );
  expect(transferStatusText({ ...base, status: 'failed', error: 'offline' }, t)).toBe(
    'Falhou: servidor fora do ar'
  );
});
