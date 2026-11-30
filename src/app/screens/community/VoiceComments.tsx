import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, StyleSheet, Text, View } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import {
  createAudioPlayer,
  requestRecordingPermissionsAsync,
  RecordingPresets,
  useAudioRecorder,
  type AudioPlayer,
} from 'expo-audio';
import { Icon } from '@core/ui';
import { colors, fontSize, monoFontFamily } from '@core/theme';
import { t } from '@core/i18n';
import { errorLogger } from '@core/reliability';
import { formatDuration, MAX_VOICE_MS, type VoiceComment } from '@modules/community';
import { AppCompositionRoot } from '../../CompositionRoot';

const { community } = AppCompositionRoot;

/** RF-064: voice comments on a post. Anyone signed in records one (up to 60 s) and plays the others'. */
export function VoiceComments({ postId, myId }: { postId: string; myId: string | null }) {
  const [voices, setVoices] = useState<VoiceComment[] | null>(null);
  const [recordingSince, setRecordingSince] = useState<number | null>(null);
  const [now, setNow] = useState(Date.now());
  const [busy, setBusy] = useState<string | null>(null);
  const [playing, setPlaying] = useState<string | null>(null);
  const recorder = useAudioRecorder(RecordingPresets.LOW_QUALITY);
  const player = useRef<AudioPlayer | null>(null);
  const stopTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = useCallback(
    () =>
      community
        .voices(postId)
        .then(setVoices)
        .catch((e) => {
          errorLogger.log(e, 'VoiceComments.load');
          setVoices([]);
        }),
    [postId]
  );
  useEffect(() => void load(), [load]);

  useEffect(
    () => () => {
      player.current?.remove();
      if (stopTimer.current) clearTimeout(stopTimer.current);
    },
    []
  );

  useEffect(() => {
    if (recordingSince === null) return;
    const tick = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(tick);
  }, [recordingSince]);

  const stop = useCallback(async () => {
    if (stopTimer.current) clearTimeout(stopTimer.current);
    const started = recordingSince;
    setRecordingSince(null);
    if (started === null) return;
    setBusy(t('Enviando…'));
    try {
      await recorder.stop();
      const durationMs = Math.min(MAX_VOICE_MS, Date.now() - started);
      const uri = recorder.uri;
      if (!uri || durationMs < 500) return;
      const audio = await FileSystem.readAsStringAsync(uri, {
        encoding: FileSystem.EncodingType.Base64,
      });
      await community.addVoice(postId, audio, durationMs);
      await FileSystem.deleteAsync(uri, { idempotent: true });
      await load();
    } catch (e) {
      errorLogger.log(e, 'VoiceComments.stop');
      Alert.alert('PixelMorph', t('Não foi possível enviar o comentário de voz.'));
    } finally {
      setBusy(null);
    }
  }, [recordingSince, recorder, postId, load]);

  const start = async () => {
    const permission = await requestRecordingPermissionsAsync();
    if (!permission.granted) {
      Alert.alert('PixelMorph', t('Autorize o microfone para gravar um comentário de voz.'));
      return;
    }
    player.current?.pause();
    await recorder.prepareToRecordAsync();
    recorder.record();
    setRecordingSince(Date.now());
    setNow(Date.now());
  };

  // The 60 s limit stops the recording by itself.
  useEffect(() => {
    if (recordingSince === null) return;
    stopTimer.current = setTimeout(() => void stop(), MAX_VOICE_MS);
    return () => {
      if (stopTimer.current) clearTimeout(stopTimer.current);
    };
  }, [recordingSince, stop]);

  const play = async (voice: VoiceComment) => {
    if (playing === voice.id) {
      player.current?.pause();
      setPlaying(null);
      return;
    }
    setBusy(t('Carregando…'));
    try {
      const file = `${FileSystem.cacheDirectory}voice-${voice.id}.m4a`;
      if (!(await FileSystem.getInfoAsync(file)).exists) {
        const audio = await community.voiceAudio(voice.id);
        await FileSystem.writeAsStringAsync(file, audio, {
          encoding: FileSystem.EncodingType.Base64,
        });
      }
      player.current?.remove();
      const next = createAudioPlayer(file);
      next.addListener('playbackStatusUpdate', (status) => {
        if (status.didJustFinish) setPlaying(null);
      });
      player.current = next;
      next.play();
      setPlaying(voice.id);
    } catch (e) {
      errorLogger.log(e, 'VoiceComments.play');
      Alert.alert('PixelMorph', t('Não foi possível tocar este comentário.'));
    } finally {
      setBusy(null);
    }
  };

  const remove = (voice: VoiceComment) =>
    Alert.alert('PixelMorph', t('Apagar este comentário de voz?'), [
      { text: t('Cancelar'), style: 'cancel' },
      {
        text: t('Apagar'),
        style: 'destructive',
        onPress: () =>
          void community
            .removeVoice(voice.id)
            .then(load)
            .catch((e) => errorLogger.log(e, 'VoiceComments.remove')),
      },
    ]);

  return (
    <View style={{ padding: 12, gap: 8 }}>
      {voices === null && <ActivityIndicator color={colors.acento} />}
      {voices?.length === 0 && (
        <Text style={styles.note}>{t('Nenhum comentário de voz ainda.')}</Text>
      )}
      {voices?.map((v) => (
        <Pressable
          key={v.id}
          style={styles.card}
          onPress={() => void play(v)}
          onLongPress={v.authorId === myId ? () => remove(v) : undefined}
          accessibilityLabel={t('Comentário de voz de {name}', { name: v.authorName })}
        >
          <View style={styles.play}>
            <Icon name={playing === v.id ? 'pause' : 'play'} size={14} color={colors.acento} />
          </View>
          <Text style={styles.author} numberOfLines={1}>
            {v.authorName}
          </Text>
          <Text style={styles.duration}>{formatDuration(v.durationMs)}</Text>
        </Pressable>
      ))}
      {myId && (
        <Pressable
          style={[styles.record, recordingSince !== null && styles.recordOn]}
          onPress={() => void (recordingSince === null ? start() : stop())}
          disabled={!!busy}
        >
          <Icon
            name="mic"
            size={16}
            color={recordingSince !== null ? colors.branco : colors.acento}
          />
          <Text style={[styles.recordText, recordingSince !== null && { color: colors.branco }]}>
            {busy ??
              (recordingSince !== null
                ? t('Parar e enviar · {time}', { time: formatDuration(now - recordingSince) })
                : t('Gravar comentário de voz (até 1 min)'))}
          </Text>
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  note: { fontSize: fontSize.sm, color: colors.texto2, paddingVertical: 8 },
  card: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    padding: 10,
    borderWidth: 1,
    borderColor: colors.linha,
  },
  play: {
    width: 32,
    height: 32,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: colors.acento,
    alignItems: 'center',
    justifyContent: 'center',
  },
  author: { flex: 1, fontSize: fontSize.sm, color: colors.texto },
  duration: { fontFamily: monoFontFamily, fontSize: fontSize.xs, color: colors.texto2 },
  record: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    height: 44,
    borderWidth: 1,
    borderColor: colors.acento,
  },
  recordOn: { backgroundColor: colors.perigo, borderColor: colors.perigo },
  recordText: { fontSize: fontSize.sm, color: colors.acento, fontWeight: '600' },
});
