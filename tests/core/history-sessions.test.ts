import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  LocalHistoryRepository,
  HISTORY_PART_CHARS,
  sessionIdsWithHistory,
} from '@core/history/LocalHistoryRepository';
import { createOperation } from '@core/history/Operation';

describe('sessionIdsWithHistory (Projetos RASCUNHOS)', () => {
  it('lists edited sessions once, even when their log is stored in parts', async () => {
    await AsyncStorage.clear();
    const repo = new LocalHistoryRepository();
    await repo.save('small', { past: [createOperation('temperatura', 0, 1)], future: [] });
    const big = createOperation('x', 'a'.repeat(HISTORY_PART_CHARS), 'b');
    await repo.save('big', { past: [big], future: [] });
    expect([...(await sessionIdsWithHistory())].sort()).toEqual(['big', 'small']);
  });
});
