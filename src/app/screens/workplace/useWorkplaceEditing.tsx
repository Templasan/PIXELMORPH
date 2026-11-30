import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, StyleSheet, Text, View } from 'react-native';
import { colors, fontSize } from '@core/theme';
import { t } from '@core/i18n';
import { AppCompositionRoot } from '../../CompositionRoot';
import { WorkplaceSession, type SessionStatus } from '@modules/projects/workplace';

const { workplace } = AppCompositionRoot;

/** Someone else's step got in first: reapply mine on top, or keep theirs. */
function askConflict(names: string[]): Promise<'reapply' | 'discard'> {
  return new Promise((resolve) =>
    Alert.alert(
      'PixelMorph',
      t(
        '{names} editou ao mesmo tempo. Aplicar as suas mudanças por cima das que chegaram? Camadas e a linha do tempo do vídeo ficam como as suas.',
        { names: names.join(', ') }
      ),
      [
        { text: t('Descartar as minhas'), style: 'destructive', onPress: () => resolve('discard') },
        { text: t('Aplicar as minhas'), onPress: () => resolve('reapply') },
      ],
      { cancelable: false }
    )
  );
}

/**
 * US-34 in an editor screen. For a workplace project it starts a session: each save becomes a
 * step a moment later, and other people's steps reload the editor. A personal project gets
 * nothing (`active` stays false).
 *
 * `reopen` builds a new WebView, which reads the project again. Between a remote change and that
 * reload the old page may still save its older copy; those saves are dropped (`acceptsSaves`).
 */
export function useWorkplaceEditing(projectId: string | undefined, reopen: () => void) {
  const [status, setStatus] = useState<SessionStatus | null>(null);
  const session = useRef<WorkplaceSession | null>(null);
  const accepting = useRef(true);
  const reopenRef = useRef(reopen);
  reopenRef.current = reopen;

  useEffect(() => {
    if (!projectId) return;
    let cancelled = false;
    let started: WorkplaceSession | null = null;
    void (async () => {
      const meta = await workplace.loadMeta(projectId);
      if (!meta || cancelled) return;
      const [list, members] = await Promise.all([
        workplace.cloud.list().catch(() => null),
        workplace.cloud.members(meta.workplaceId).catch(() => []),
      ]);
      if (cancelled) return;
      const wp = list?.find((w) => w.id === meta.workplaceId);
      // Not in the list: offline (the ping will tell) or removed; archived: nobody edits.
      const role = !wp || wp.archived ? 'viewer' : wp.role;
      started = new WorkplaceSession(
        workplace,
        meta,
        role,
        Object.fromEntries(members.map((m) => [m.userId, m.name])),
        {
          onReplaced() {
            accepting.current = false;
            reopenRef.current();
          },
          onConflict: askConflict,
          onStatus(next) {
            setStatus(next);
            if (next === 'removed')
              Alert.alert('PixelMorph', t('Seu acesso a este workplace foi removido.'));
          },
        }
      );
      session.current = started;
      started.start();
    })();
    return () => {
      cancelled = true;
      session.current = null;
      void started?.close();
    };
  }, [projectId]);

  const editorLoaded = useCallback(() => {
    accepting.current = true;
  }, []);
  const acceptsSaves = useCallback(() => accepting.current, []);
  const saved = useCallback(() => session.current?.localChanged(), []);
  // One object per status, so the editors' handler tables are not rebuilt on every render.
  return useMemo(
    () => ({
      active: status !== null,
      status,
      /** The editor loaded the project: its saves are current again. */
      editorLoaded,
      acceptsSaves,
      saved,
    }),
    [status, editorLoaded, acceptsSaves, saved]
  );
}

const BANNER: Partial<Record<SessionStatus, string>> = {
  viewOnly: 'Só visualização: suas mudanças não são enviadas',
  offline: 'Sem conexão: as edições serão enviadas quando voltar',
  removed: 'Acesso removido: nada é enviado',
};

/** A thin line over the editor when this phone is not sending its edits. */
export function WorkplaceBanner({ status, top }: { status: SessionStatus | null; top: number }) {
  const text = status && BANNER[status];
  if (!text) return null;
  return (
    <View pointerEvents="none" style={[styles.banner, { top }]}>
      <Text style={styles.text}>{t(text)}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  banner: {
    position: 'absolute',
    left: 0,
    right: 0,
    paddingVertical: 4,
    backgroundColor: colors.barra,
    opacity: 0.92,
    alignItems: 'center',
  },
  text: { fontSize: fontSize.xs, color: colors.texto2 },
});
