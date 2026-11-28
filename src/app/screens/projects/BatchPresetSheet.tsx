import { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { LocalHistoryRepository } from '@core/history';
import { useI18n } from '@core/i18n';
import { colors, fontSize } from '@core/theme';
import { errorLogger } from '@core/reliability';
import { createPhotoEditorModule } from '@modules/photo-editor';
import { presetStep } from '../photo-editor/batchPreset';

interface Preset {
  id: string;
  name: string;
  adjustments: Record<string, number>;
}

/**
 * RF-015 from the projects grid: the selected photos get a saved preset, each as one undo step
 * (their editor shows it on open and can undo it), with "n of total" while it runs.
 */
export function BatchPresetSheet({
  photoIds,
  onClose,
  onDone,
}: {
  photoIds: string[];
  onClose: () => void;
  onDone: (applied: number) => void;
}) {
  const { t } = useI18n();
  const [presets, setPresets] = useState<Preset[] | null>(null);
  const [done, setDone] = useState<number | null>(null);

  useEffect(() => {
    createPhotoEditorModule()
      .listPresets.execute()
      .then(setPresets, (e: unknown) => {
        errorLogger.log(e, 'BatchPresetSheet.list');
        setPresets([]);
      });
  }, []);

  const apply = async (preset: Preset) => {
    const history = new LocalHistoryRepository();
    let applied = 0;
    setDone(0);
    for (const id of photoIds) {
      try {
        const past = (await history.load(id).catch(() => null))?.past ?? [];
        await history.save(id, {
          past: [...past, presetStep(past, preset.adjustments)],
          future: [],
        });
        applied++;
      } catch (e) {
        errorLogger.log(e, 'BatchPresetSheet.apply');
      }
      setDone((n) => (n ?? 0) + 1);
    }
    onDone(applied);
  };

  return (
    <View style={styles.backdrop}>
      <View style={styles.sheet}>
        <Text style={styles.title}>
          {done === null
            ? t('Aplicar preset em {n} fotos', { n: photoIds.length })
            : t('Aplicando {done} de {total}…', { done, total: photoIds.length })}
        </Text>
        {done !== null ? (
          <View style={styles.progressTrack}>
            <View style={[styles.progressFill, { width: `${(done / photoIds.length) * 100}%` }]} />
          </View>
        ) : presets === null ? (
          <ActivityIndicator color={colors.acento} style={{ margin: 16 }} />
        ) : presets.length === 0 ? (
          <Text style={styles.note}>
            {t('Nenhum preset salvo. Salve um no editor de fotos, em Presets.')}
          </Text>
        ) : (
          <ScrollView style={{ maxHeight: 320 }}>
            {presets.map((p) => (
              <Pressable key={p.id} style={styles.row} onPress={() => void apply(p)}>
                <Text style={styles.rowText}>{p.name}</Text>
              </Pressable>
            ))}
          </ScrollView>
        )}
        {done === null && (
          <Pressable style={styles.cancel} onPress={onClose}>
            <Text style={styles.cancelText}>{t('Cancelar')}</Text>
          </Pressable>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    ...StyleSheet.absoluteFill,
    backgroundColor: 'rgba(0,0,0,0.6)',
    justifyContent: 'center',
    padding: 24,
  },
  sheet: { backgroundColor: colors.barra, borderWidth: 1, borderColor: colors.linha, padding: 16 },
  title: { fontSize: fontSize.md, fontWeight: '600', color: colors.texto, marginBottom: 12 },
  note: { fontSize: fontSize.sm, color: colors.texto2, lineHeight: 20 },
  row: { paddingVertical: 14, borderBottomWidth: 1, borderBottomColor: colors.linha },
  rowText: { fontSize: fontSize.md, color: colors.texto },
  progressTrack: { height: 6, backgroundColor: colors.linha },
  progressFill: { height: 6, backgroundColor: colors.acento },
  cancel: { marginTop: 12, alignItems: 'center', paddingVertical: 10 },
  cancelText: { fontSize: fontSize.sm, color: colors.texto2 },
});
