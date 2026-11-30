import { ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useFocusEffect } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import type { RootStackParamList } from '../navigation/RootNavigator';
import { AppCompositionRoot } from '../CompositionRoot';
import { Icon } from '@core/ui';
import { colors, fontSize } from '@core/theme';
import { t } from '@core/i18n';
import { useStore } from '@core/state';
import { errorLogger } from '@core/reliability';
import { CloudError, createMediaAsset, createMediaMetadata, type Project } from '@modules/projects';
import {
  InviteError,
  type Workplace,
  type WorkplaceMember,
  type WorkplaceRole,
} from '@modules/projects/workplace';
import { pickFromGallery } from '@modules/device-media';
import { ProjectThumb } from './projects/ProjectThumb';
import { dateFormatter } from './projects/projectFormat';

type Props = NativeStackScreenProps<RootStackParamList, 'Workplace'>;

const { auth } = AppCompositionRoot.account;
const { projects, workplace } = AppCompositionRoot;

/** decided: 5 members, 4 archived (docs/colaboracao-us34.md; the database enforces both). */
const MAX_MEMBERS = 5;
const ONLINE_MS = 2 * 60_000;

const ROLE_LABEL: Record<WorkplaceRole, string> = {
  owner: 'Dono',
  editor: 'Editor',
  viewer: 'Só ver',
};

function problem(error: unknown): string {
  if (error instanceof InviteError) {
    if (error.kind === 'full') return t('Este workplace já tem 5 membros.');
    if (error.kind === 'invalid') return t('Este convite expirou ou foi cancelado.');
    if (error.kind === 'signedOut') return t('Entre na conta para aceitar o convite.');
  }
  if (error instanceof CloudError && error.kind === 'offline')
    return t('Sem conexão. Tente de novo.');
  const message = error instanceof Error ? error.message : '';
  if (message.includes('workplaces_one_active'))
    return t('Você já tem um workplace ativo. Arquive-o antes.');
  if (message.includes('workplace_archive_limit'))
    return t('Você já tem 4 workplaces arquivados. Apague um antes.');
  errorLogger.log(error, 'WorkplaceScreen');
  return t('Não foi possível concluir. Tente de novo.');
}

const alertProblem = (error: unknown) => Alert.alert('PixelMorph', problem(error));

/** "Keep a copy in my projects?" for projects of a workplace this person left or lost. */
function askKeep(names: string): Promise<boolean> {
  return new Promise((resolve) =>
    Alert.alert(
      'PixelMorph',
      t('Mover uma cópia de {names} para os seus projetos?', { names }),
      [
        { text: t('Apagar deste aparelho'), style: 'destructive', onPress: () => resolve(false) },
        { text: t('Mover cópia'), onPress: () => resolve(true) },
      ],
      { cancelable: false }
    )
  );
}

function projectType(json: string | undefined): 'photo' | 'video' {
  try {
    return JSON.parse(json ?? '{}').type === 'video' ? 'video' : 'photo';
  } catch {
    return 'photo';
  }
}

function Row({
  label,
  sub,
  value,
  left,
  onPress,
  danger,
}: {
  label: string;
  sub?: string;
  value?: ReactNode;
  left?: ReactNode;
  onPress?: () => void;
  danger?: boolean;
}) {
  return (
    <Pressable style={[styles.row, sub && styles.rowTall]} onPress={onPress} disabled={!onPress}>
      {left}
      <View style={{ flex: 1 }}>
        <Text style={[styles.rowLabel, danger && { color: colors.perigo }]} numberOfLines={1}>
          {label}
        </Text>
        {sub && <Text style={styles.rowSub}>{sub}</Text>}
      </View>
      {typeof value === 'string' ? <Text style={styles.rowValue}>{value}</Text> : value}
      {onPress && <Icon name="chevronRight" size={16} color={colors.linha} />}
    </Pressable>
  );
}

const Header = ({ label }: { label: string }) => <Text style={styles.sectionHeader}>{label}</Text>;

export default function WorkplaceScreen({ navigation, route }: Props) {
  const account = useStore(auth.state, (s) => s.account);
  const [list, setList] = useState<Workplace[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [members, setMembers] = useState<WorkplaceMember[]>([]);
  const [shared, setShared] = useState<{ projectId: string; name: string }[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [newName, setNewName] = useState('');
  const [picking, setPicking] = useState<Project[] | null>(null);
  const handledInvite = useRef<string | null>(null);

  const current = list?.find((w) => w.id === selected) ?? null;
  const canEdit = !!current && !current.archived && current.role !== 'viewer';
  const isOwner = current?.role === 'owner';

  const work = useCallback(async (label: string, task: () => Promise<void>) => {
    setBusy(label);
    try {
      await task();
    } catch (error) {
      alertProblem(error);
    } finally {
      setBusy(null);
    }
  }, []);

  /** Projects kept here from workplaces this person is no longer in. */
  const settleOrphans = useCallback(async (workplaces: Workplace[]) => {
    const orphans = await workplace.orphans(workplaces.map((w) => w.id));
    if (!orphans.length) return;
    const keep = await askKeep(orphans.map((o) => o.name).join(', '));
    for (const o of orphans) await workplace.release(o.projectId, keep);
  }, []);

  const load = useCallback(
    async (prefer?: string) => {
      const workplaces = await workplace.cloud.list();
      setList(workplaces);
      const pick =
        workplaces.find((w) => w.id === prefer) ??
        workplaces.find((w) => w.id === selected) ??
        workplaces.find((w) => w.role === 'owner' && !w.archived) ??
        workplaces[0];
      setSelected(pick?.id ?? null);
      if (pick) {
        const [m, p] = await Promise.all([
          workplace.cloud.members(pick.id),
          workplace.cloud.projects(pick.id),
        ]);
        setMembers(m);
        setShared(p);
      }
      await settleOrphans(workplaces);
    },
    [selected, settleOrphans]
  );

  useFocusEffect(
    useCallback(() => {
      if (account) load().catch(alertProblem);
    }, [account, load])
  );

  // No realtime here: while the screen is open, ask for the members again so a join shows up.
  const watched = current?.id;
  useFocusEffect(
    useCallback(() => {
      if (!account || !watched) return;
      const timer = setInterval(() => {
        workplace.cloud.members(watched).then(setMembers, () => undefined);
      }, 15_000);
      return () => clearInterval(timer);
    }, [account, watched])
  );

  // pixelmorph://convite/<code>: join, then show that workplace.
  const invite = route.params?.invite;
  useEffect(() => {
    if (!invite || !account || handledInvite.current === invite) return;
    handledInvite.current = invite;
    void work(t('Entrando…'), async () => {
      const id = await workplace.cloud.acceptInvite(invite);
      await load(id);
      Alert.alert('PixelMorph', t('Você entrou no workplace.'));
    });
  }, [invite, account, load, work]);

  if (!account) {
    return (
      <Screen onBack={() => navigation.goBack()}>
        <Row
          label={t('Entre na conta para usar o workplace')}
          sub={invite ? t('Depois abra o convite de novo.') : undefined}
          onPress={() => navigation.navigate('Login')}
        />
      </Screen>
    );
  }

  const create = () =>
    work(t('Criando…'), async () => {
      const name = newName.trim();
      if (!name) return;
      await workplace.cloud.create(name);
      setNewName('');
      await load();
    });

  const openProject = (projectId: string) =>
    work(t('Abrindo…'), async () => {
      if (!current) return;
      const meta = await workplace.open(current.id, projectId);
      const type = projectType(meta.headState.blobs.project);
      navigation.navigate(type === 'video' ? 'VideoEditor' : 'PhotoEditor', { projectId });
    });

  const sendCopy = (project: Project) =>
    work(t('Enviando…'), async () => {
      if (!current) return;
      setPicking(null);
      const { missing } = await workplace.shareCopy(current.id, project.id, project.name);
      await load(current.id);
      if (missing)
        Alert.alert(
          'PixelMorph',
          t('{n} arquivo(s) deste projeto não estavam neste aparelho e ficaram de fora.', {
            n: missing,
          })
        );
    });

  // A new project from the gallery: made like any import, then moved in (the personal one goes).
  const newFromGallery = () =>
    work(t('Enviando…'), async () => {
      if (!current) return;
      const picked = await pickFromGallery();
      if (!picked) return;
      const name = picked.fileName?.replace(/\.[^./]+$/, '') || t('Novo projeto');
      const project = await projects.createProjectWithMedia.execute(
        name,
        picked.type === 'video' ? 'video' : 'photo',
        [
          createMediaAsset(
            `asset_${Date.now()}`,
            picked.type,
            picked.uri,
            picked.uri,
            createMediaMetadata(picked.mimeType, {
              width: picked.width || undefined,
              height: picked.height || undefined,
              durationMs: picked.durationMs || undefined,
              fileSizeBytes: picked.fileSizeBytes ?? undefined,
            })
          ),
        ]
      );
      await workplace.shareCopy(current.id, project.id, name);
      await projects.deleteProject.execute(project.id);
      await load(current.id);
    });

  const sendInvite = (role: 'editor' | 'viewer') =>
    work(t('Criando convite…'), async () => {
      if (!current) return;
      const token = await workplace.cloud.createInvite(current.id, role);
      await Share.share({
        message: t('Entre no meu workplace "{name}" no PixelMorph (vale 7 dias): {link}', {
          name: current.name,
          link: `pixelmorph://convite/${token}`,
        }),
      });
    });

  const manageMember = (m: WorkplaceMember) => {
    if (!current || !isOwner || m.role === 'owner') return;
    const other = m.role === 'editor' ? 'viewer' : 'editor';
    Alert.alert(m.name, t(ROLE_LABEL[m.role]), [
      { text: t('Cancelar'), style: 'cancel' },
      {
        text: other === 'editor' ? t('Tornar editor') : t('Tornar só ver'),
        onPress: () =>
          void work('…', async () => {
            await workplace.cloud.setRole(current.id, m.userId, other);
            await load(current.id);
          }),
      },
      {
        text: t('Remover'),
        style: 'destructive',
        onPress: () =>
          void work('…', async () => {
            await workplace.cloud.removeMember(current.id, m.userId);
            await load(current.id);
          }),
      },
    ]);
  };

  const leave = () => {
    if (!current) return;
    Alert.alert('PixelMorph', t('Sair de "{name}"?', { name: current.name }), [
      { text: t('Cancelar'), style: 'cancel' },
      {
        text: t('Sair'),
        style: 'destructive',
        onPress: () =>
          void work(t('Saindo…'), async () => {
            await workplace.cloud.removeMember(current.id, account.id);
            setSelected(null);
            await load();
          }),
      },
    ]);
  };

  const setArchived = (archived: boolean) =>
    current &&
    Alert.alert(
      'PixelMorph',
      archived
        ? t('Arquivar "{name}"? Ninguém poderá editar até ele ser reativado.', {
            name: current.name,
          })
        : t('Reativar "{name}"?', { name: current.name }),
      [
        { text: t('Cancelar'), style: 'cancel' },
        {
          text: archived ? t('Arquivar') : t('Reativar'),
          onPress: () =>
            void work('…', async () => {
              await workplace.cloud.setArchived(current.id, archived);
              await load(current.id);
            }),
        },
      ]
    );

  const hasActive = !!list?.some((w) => w.role === 'owner' && !w.archived);
  const now = Date.now();

  return (
    <Screen onBack={() => navigation.goBack()} busy={busy}>
      {list === null ? (
        <ActivityIndicator style={{ marginTop: 32 }} color={colors.acento} />
      ) : (
        <>
          {list.length > 1 && (
            <ScrollView
              horizontal
              style={styles.chips}
              contentContainerStyle={{ gap: 8, paddingHorizontal: 16 }}
            >
              {list.map((w) => (
                <Pressable
                  key={w.id}
                  onPress={() => void load(w.id).catch(alertProblem)}
                  style={[styles.chip, w.id === selected && styles.chipOn]}
                >
                  <Text style={styles.chipText}>
                    {w.name}
                    {w.archived ? ` · ${t('arquivado')}` : ''}
                  </Text>
                </Pressable>
              ))}
            </ScrollView>
          )}

          {!hasActive && (
            <>
              <Header label={t('CRIAR MEU WORKPLACE')} />
              <View style={styles.createRow}>
                <TextInput
                  style={styles.input}
                  value={newName}
                  onChangeText={setNewName}
                  placeholder={t('Nome do workplace')}
                  placeholderTextColor={colors.texto2}
                  maxLength={80}
                />
                <Pressable style={styles.button} onPress={() => void create()}>
                  <Text style={styles.buttonText}>{t('Criar')}</Text>
                </Pressable>
              </View>
            </>
          )}

          {current && (
            <>
              <Header
                label={`${current.name.toUpperCase()} · ${t(ROLE_LABEL[current.role]).toUpperCase()}${current.archived ? ` · ${t('ARQUIVADO')}` : ''}`}
              />
              <Header label={t('PROJETOS')} />
              <View style={styles.bordered}>
                {shared.length === 0 && (
                  <Text style={styles.note}>{t('Nenhum projeto ainda.')}</Text>
                )}
                {shared.map((p) => (
                  <Row
                    key={p.projectId}
                    label={p.name}
                    onPress={() => void openProject(p.projectId)}
                  />
                ))}
                {canEdit && (
                  <>
                    <Row
                      label={t('Enviar cópia de um projeto')}
                      sub={t('O original continua nos seus projetos')}
                      onPress={() =>
                        void projects.listProjects.execute().then(setPicking).catch(alertProblem)
                      }
                    />
                    <Row
                      label={t('Novo projeto da galeria')}
                      onPress={() => void newFromGallery()}
                    />
                  </>
                )}
                {picking && (
                  <View style={styles.picker}>
                    {picking.map((p) => (
                      <Row
                        key={p.id}
                        label={p.name}
                        sub={dateFormatter.format(p.updatedAt)}
                        left={<ProjectThumb project={p} style={styles.pickThumb} />}
                        onPress={() => void sendCopy(p)}
                      />
                    ))}
                    <Row label={t('Cancelar')} onPress={() => setPicking(null)} />
                  </View>
                )}
              </View>

              <Header label={t('MEMBROS ({n}/{max})', { n: members.length, max: MAX_MEMBERS })} />
              <View style={styles.bordered}>
                {members.map((m) => {
                  const online = !!m.lastSeenAt && now - Date.parse(m.lastSeenAt) < ONLINE_MS;
                  return (
                    <Row
                      key={m.userId}
                      label={m.userId === account.id ? `${m.name} (${t('você')})` : m.name}
                      sub={online ? t('online agora') : undefined}
                      value={t(ROLE_LABEL[m.role])}
                      onPress={isOwner && m.role !== 'owner' ? () => manageMember(m) : undefined}
                    />
                  );
                })}
              </View>

              {isOwner && !current.archived && members.length < MAX_MEMBERS && (
                <>
                  <Header label={t('CONVIDAR')} />
                  <View style={styles.bordered}>
                    <Row
                      label={t('Convidar editor')}
                      sub={t('Link válido por 7 dias')}
                      onPress={() => void sendInvite('editor')}
                    />
                    <Row
                      label={t('Convidar para só ver')}
                      onPress={() => void sendInvite('viewer')}
                    />
                  </View>
                </>
              )}

              <View style={[styles.bordered, { marginTop: 24 }]}>
                {isOwner ? (
                  <Row
                    label={current.archived ? t('Reativar workplace') : t('Arquivar workplace')}
                    onPress={() => setArchived(!current.archived)}
                  />
                ) : (
                  <Row label={t('Sair do workplace')} danger onPress={leave} />
                )}
              </View>
            </>
          )}
        </>
      )}
    </Screen>
  );
}

function Screen({
  children,
  onBack,
  busy,
}: {
  children: ReactNode;
  onBack: () => void;
  busy?: string | null;
}) {
  return (
    <SafeAreaView style={styles.container}>
      <View style={styles.topBar}>
        <Pressable onPress={onBack} hitSlop={8}>
          <Icon name="chevronLeft" size={22} />
        </Pressable>
        <Text style={styles.topBarTitle}>{t('Workplace')}</Text>
        {busy ? (
          <View style={styles.busy}>
            <ActivityIndicator size="small" color={colors.acento} />
            <Text style={styles.rowSub}>{busy}</Text>
          </View>
        ) : null}
      </View>
      <ScrollView style={{ flex: 1 }} keyboardShouldPersistTaps="handled">
        {children}
      </ScrollView>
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
  topBarTitle: { fontSize: fontSize.lg, fontWeight: '600', color: colors.texto, flex: 1 },
  busy: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  sectionHeader: {
    paddingHorizontal: 16,
    paddingTop: 16,
    paddingBottom: 6,
    fontSize: 11,
    letterSpacing: 1,
    color: colors.texto2,
  },
  bordered: { borderTopWidth: 1, borderTopColor: colors.linha },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 56,
    paddingHorizontal: 16,
    borderBottomWidth: 1,
    borderBottomColor: colors.linha,
    gap: 8,
  },
  rowTall: { paddingVertical: 10 },
  rowLabel: { fontSize: fontSize.md, color: colors.texto },
  rowSub: { fontSize: fontSize.xs, color: colors.texto2, marginTop: 2 },
  rowValue: { fontSize: fontSize.sm, color: colors.texto2 },
  note: {
    paddingHorizontal: 16,
    paddingVertical: 14,
    fontSize: fontSize.sm,
    color: colors.texto2,
    borderBottomWidth: 1,
    borderBottomColor: colors.linha,
  },
  picker: { backgroundColor: colors.barra },
  pickThumb: { width: 44, height: 44, marginRight: 4 },
  chips: { paddingTop: 12, flexGrow: 0 },
  chip: { paddingHorizontal: 12, paddingVertical: 8, borderWidth: 1, borderColor: colors.linha },
  chipOn: { borderColor: colors.acento },
  chipText: { fontSize: fontSize.sm, color: colors.texto },
  createRow: { flexDirection: 'row', gap: 8, paddingHorizontal: 16 },
  input: {
    flex: 1,
    height: 44,
    borderWidth: 1,
    borderColor: colors.linha,
    paddingHorizontal: 12,
    color: colors.texto,
    fontSize: fontSize.md,
  },
  button: {
    height: 44,
    paddingHorizontal: 18,
    backgroundColor: colors.acento,
    alignItems: 'center',
    justifyContent: 'center',
  },
  buttonText: { color: colors.branco, fontSize: fontSize.md, fontWeight: '600' },
});
