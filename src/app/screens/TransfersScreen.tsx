import { FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import type { RootStackParamList } from '../navigation/RootNavigator';
import { AppCompositionRoot } from '../CompositionRoot';
import { Button, Icon } from '@core/ui';
import { colors, fontSize, monoFontFamily } from '@core/theme';
import { useI18n } from '@core/i18n';
import { useStore } from '@core/state';
import { transferTotals, type Transfer } from '@modules/projects';
import { formatBytes, transferPercent, transferStatusText } from './transfersText';

type Props = NativeStackScreenProps<RootStackParamList, 'Transfers'>;

const sync = AppCompositionRoot.sync;

function Bar({ percent, label }: { percent: number; label: string }) {
  return (
    <View
      style={styles.barTrack}
      accessibilityRole="progressbar"
      accessibilityLabel={label}
      accessibilityValue={{ min: 0, max: 100, now: percent }}
    >
      <View style={[styles.barFill, { width: `${percent}%` }]} />
    </View>
  );
}

export default function TransfersScreen({ navigation }: Props) {
  const { t } = useI18n();
  const { items, busy } = useStore(sync.transfers);
  const totals = transferTotals(items);
  const retryable = items.some((i) => i.status === 'failed' || i.status === 'cancelled');
  const percent = Math.round(totals.share * 100);

  const renderItem = ({ item }: { item: Transfer }) => {
    const active = item.status === 'queued' || item.status === 'running';
    const status = transferStatusText(item, t);
    return (
      <View style={styles.item}>
        <Icon name={item.direction === 'upload' ? 'upload' : 'download'} size={18} />
        <View style={{ flex: 1, gap: 4 }}>
          <Text style={styles.itemName} numberOfLines={1}>
            {item.projectName}
          </Text>
          <Text
            style={[styles.itemSub, item.status === 'failed' && styles.failedText]}
            numberOfLines={2}
          >
            {status}
          </Text>
          {(item.status === 'running' || item.status === 'done') && (
            <Bar percent={transferPercent(item)} label={status} />
          )}
          {item.total > 0 && (
            <Text style={styles.itemSize}>
              {t('{a} de {b}', {
                a: formatBytes(item.status === 'done' ? item.total : item.bytes),
                b: formatBytes(item.total),
              })}
            </Text>
          )}
        </View>
        {active && (
          <Pressable onPress={() => sync.cancel(item.id)} hitSlop={8}>
            <Text style={styles.action}>{t('Cancelar')}</Text>
          </Pressable>
        )}
        {(item.status === 'failed' || item.status === 'cancelled') && (
          <Pressable onPress={() => void sync.retry(item.id)} hitSlop={8}>
            <Text style={styles.action}>{t('Tentar de novo')}</Text>
          </Pressable>
        )}
      </View>
    );
  };

  return (
    <SafeAreaView style={styles.container}>
      <View style={styles.topBar}>
        <Pressable onPress={() => navigation.goBack()} hitSlop={8}>
          <Icon name="chevronLeft" size={22} />
        </Pressable>
        <Text style={styles.topBarTitle}>{t('Transferências')}</Text>
      </View>

      {items.length > 0 && (
        <View style={styles.header}>
          <Bar percent={percent} label={t('Transferências')} />
          <Text style={styles.summary}>
            {t('{done} de {n} arquivos · {a} de {b}', {
              done: totals.done,
              n: totals.done + totals.failed + totals.active,
              a: formatBytes(totals.bytes),
              b: formatBytes(totals.total),
            })}
            {totals.failed > 0 ? ` · ${t('{n} com falha', { n: totals.failed })}` : ''}
          </Text>
          <View style={styles.buttons}>
            {busy && (
              <Button
                label={t('Cancelar tudo')}
                variant="danger"
                onPress={() => sync.cancelAll()}
                style={styles.button}
              />
            )}
            {retryable && (
              <Button
                label={t('Tentar de novo')}
                variant="secondary"
                onPress={() => void sync.retryAll()}
                style={styles.button}
              />
            )}
            {totals.done > 0 && (
              <Button
                label={t('Limpar concluídas')}
                variant="secondary"
                onPress={() => sync.clearFinished()}
                style={styles.button}
              />
            )}
          </View>
        </View>
      )}

      <FlatList
        data={items}
        keyExtractor={(i) => i.id}
        renderItem={renderItem}
        ListEmptyComponent={
          <Text style={styles.empty}>
            {t('Nenhuma transferência. Toque em Sincronizar agora na tela da conta.')}
          </Text>
        }
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.canvas },
  topBar: {
    height: 52,
    backgroundColor: colors.barra,
    borderBottomWidth: 1,
    borderBottomColor: colors.linha,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    gap: 12,
  },
  topBarTitle: { fontSize: fontSize.lg, fontWeight: '600', color: colors.texto },
  header: {
    padding: 16,
    gap: 10,
    borderBottomWidth: 1,
    borderBottomColor: colors.linha,
  },
  summary: { fontSize: fontSize.xs, color: colors.texto2 },
  buttons: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  button: { height: 36, paddingHorizontal: 12 },
  barTrack: { height: 4, backgroundColor: colors.linha, overflow: 'hidden' },
  barFill: { height: 4, backgroundColor: colors.acento },
  item: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: colors.linha,
  },
  itemName: { fontSize: fontSize.md, color: colors.texto },
  itemSub: { fontSize: fontSize.xs, color: colors.texto2 },
  failedText: { color: colors.perigo },
  itemSize: { fontFamily: monoFontFamily, fontSize: fontSize.xs, color: colors.texto2 },
  action: { fontSize: fontSize.sm, color: colors.acento, fontWeight: '500' },
  empty: { padding: 24, fontSize: fontSize.sm, color: colors.texto2, textAlign: 'center' },
});
