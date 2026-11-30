import { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Image,
  Keyboard,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useFocusEffect } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import type { RootStackParamList } from '../navigation/RootNavigator';
import { Icon, Tabs } from '@core/ui';
import { colors, fontSize, monoFontFamily } from '@core/theme';
import { t } from '@core/i18n';
import { useStore } from '@core/state';
import { errorLogger } from '@core/reliability';
import { LocalHistoryRepository } from '@core/history';
import type { Project } from '@modules/projects';
import { adjustmentsOf, sortPosts, type PostSummary } from '@modules/community';
import { AppCompositionRoot } from '../CompositionRoot';
import { StarRating } from './community/StarRating';
import { VoiceComments } from './community/VoiceComments';
import { PictureUnreadableError, postPicturesOf } from './community/postPicture';
import { cardThumbSourceOf } from './projects/cardThumb';
import { dateFormatter } from './projects/projectFormat';

type Props = NativeStackScreenProps<RootStackParamList, 'Community'>;

const { auth } = AppCompositionRoot.account;
const { community, projects } = AppCompositionRoot;

const TABS = ['EM ALTA', 'RECENTES', 'MINHAS EDIÇÕES'] as const;
type Tab = (typeof TABS)[number];
/** "1 avaliação" / "3 avaliações". */
const reviewsCount = (n: number) => (n === 1 ? t('1 avaliação') : t('{n} avaliações', { n }));

const POST_TABS = ['AVALIAÇÕES', 'ÁUDIO', 'AJUSTES USADOS'] as const;
type PostTab = (typeof POST_TABS)[number];

/** Names for the photo editor's adjustment fields (photo-editor-web/domain/adjustments). */
const ADJUSTMENT_NAMES: Record<string, string> = {
  temperatura: 'Temperatura',
  tint: 'Matiz de branco',
  matiz: 'Matiz',
  saturacao: 'Saturação',
  luminosidade: 'Luminosidade',
  vibracao: 'Vibração',
  exposicao: 'Exposição',
  nitidez: 'Nitidez',
  reducaoRuido: 'Redução de ruído',
  fineRotation: 'Rotação',
  retroAging: 'Envelhecimento',
  retroGrain: 'Granulação',
  retroVignette: 'Vinheta',
};

const jpeg = (base64: string) => ({ uri: `data:image/jpeg;base64,${base64}` });
const initials = (name: string) =>
  name
    .split(/\s+/)
    .map((w) => w[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();

function failed(error: unknown, where: string) {
  errorLogger.log(error, `CommunityScreen.${where}`);
  Alert.alert(
    'PixelMorph',
    error instanceof PictureUnreadableError
      ? t('Não foi possível ler a imagem deste projeto. Abra-o no editor e exporte de novo.')
      : t('Não foi possível concluir. Verifique a conexão e tente de novo.')
  );
}

/** RF-074: tap a star to score 1..5. StarRating already draws all five, so the taps sit over it. */
function StarPicker({ value, onChange }: { value: number; onChange: (n: number) => void }) {
  const size = 26;
  return (
    <View style={{ width: size * 5 + 8, height: size }}>
      {/* The Svg must not take the touch: the five zones above it do. */}
      <View pointerEvents="none">
        {/* A new clip id per value: Android Svg keeps a clip it already drew under the same id. */}
        <StarRating rating={value} size={size} idPrefix={`pick-${value}`} />
      </View>
      <View style={[StyleSheet.absoluteFill, { flexDirection: 'row' }]}>
        {[1, 2, 3, 4, 5].map((n) => (
          <Pressable
            key={n}
            style={{ flex: 1 }}
            onPress={() => onChange(n)}
            accessibilityLabel={t('{n} estrelas', { n })}
          />
        ))}
      </View>
    </View>
  );
}

function PostDetail({
  post,
  myId,
  onBack,
  onChanged,
}: {
  post: PostSummary;
  myId: string | null;
  onBack: () => void;
  onChanged: () => void;
}) {
  const [tab, setTab] = useState<PostTab>('AVALIAÇÕES');
  const [image, setImage] = useState<string | null>(null);
  const [verified, setVerified] = useState<boolean | null>(null);
  const mine = post.reviews.find((r) => r.authorId === myId);
  const [score, setScore] = useState(mine?.score ?? 0);
  const [comment, setComment] = useState(mine?.comment ?? '');
  const [sending, setSending] = useState(false);
  const isAuthor = post.authorId === myId;

  useEffect(() => {
    community.image(post.id).then(setImage, () => undefined);
    community.verify(post.id).then(setVerified, () => setVerified(false));
  }, [post.id]);

  const sendReview = async () => {
    if (!score) {
      Alert.alert('PixelMorph', t('Escolha de 1 a 5 estrelas.'));
      return;
    }
    setSending(true);
    try {
      await community.review(post.id, score, comment);
      onChanged();
    } catch (e) {
      failed(e, 'review');
    } finally {
      setSending(false);
    }
  };

  const remove = () =>
    Alert.alert('PixelMorph', t('Tirar esta edição da comunidade?'), [
      { text: t('Cancelar'), style: 'cancel' },
      {
        text: t('Tirar'),
        style: 'destructive',
        onPress: () =>
          void community.remove(post.id).then(
            () => {
              onChanged();
              onBack();
            },
            (e) => failed(e, 'remove')
          ),
      },
    ]);

  const adjustments = Object.entries(post.adjustments);
  return (
    <SafeAreaView style={styles.container}>
      <View style={styles.topBar}>
        <Pressable onPress={onBack} hitSlop={8}>
          <Icon name="chevronLeft" size={20} />
        </Pressable>
        <Text style={styles.detailTitle} numberOfLines={1}>
          {post.title}
        </Text>
        {isAuthor && (
          <Pressable onPress={remove} hitSlop={8} accessibilityLabel={t('Tirar da comunidade')}>
            <Icon name="trash" size={18} color={colors.perigo} />
          </Pressable>
        )}
      </View>

      <ScrollView style={{ flex: 1 }} keyboardShouldPersistTaps="handled">
        <Image
          source={jpeg(image ?? post.thumb)}
          style={[styles.detailImage, { aspectRatio: post.width / post.height }]}
          resizeMode="contain"
        />

        {/* RNF-003: the server signed name and date; this asks it whether nothing changed since. */}
        <View style={styles.badge}>
          <Icon
            name="shield"
            size={14}
            color={verified === false ? colors.perigo : verified ? colors.ok : colors.texto2}
          />
          <Text style={styles.badgeAuthor}>{post.authorName}</Text>
          <Text style={styles.badgeMeta}>
            · {dateFormatter.format(new Date(post.createdAt))} ·{' '}
            {verified === null
              ? t('verificando assinatura…')
              : verified
                ? t('Assinatura verificada')
                : t('Assinatura inválida')}
          </Text>
        </View>

        <View style={styles.ratingRow}>
          <StarRating rating={post.average ?? 0} size={16} idPrefix={`detail-${post.id}`} />
          <Text style={styles.ratingValue}>{post.average ?? '–'}</Text>
          <Text style={styles.ratingCount}>
({reviewsCount(post.reviews.length)})
          </Text>
        </View>

        <Tabs tabs={POST_TABS} active={tab} onChange={setTab} />

        {tab === 'AVALIAÇÕES' && (
          <View>
            {!isAuthor && myId && (
              <View style={styles.reviewForm}>
                <Text style={styles.formLabel}>
                  {mine ? t('Sua avaliação (pode mudar)') : t('Sua avaliação')}
                </Text>
                <StarPicker value={score} onChange={setScore} />
                <TextInput
                  value={comment}
                  onChangeText={setComment}
                  placeholder={t('Comentário (opcional)')}
                  placeholderTextColor={colors.texto2}
                  style={styles.input}
                  multiline
                  maxLength={1000}
                />
                <Pressable
                  style={styles.button}
                  onPress={() => void sendReview()}
                  disabled={sending}
                >
                  <Text style={styles.buttonText}>{sending ? t('Enviando…') : t('Enviar')}</Text>
                </Pressable>
              </View>
            )}
            {post.reviews.length === 0 && (
              <Text style={styles.note}>{t('Ninguém avaliou ainda.')}</Text>
            )}
            {post.reviews.map((r) => (
              <View key={r.authorId} style={styles.commentRow}>
                <View style={styles.avatar}>
                  <Text style={styles.avatarText}>{initials(r.authorName)}</Text>
                </View>
                <View style={{ flex: 1, gap: 4 }}>
                  <View style={styles.commentHeader}>
                    <Text style={styles.commentAuthor}>{r.authorName}</Text>
                    <StarRating
                      rating={r.score}
                      size={11}
                      idPrefix={`r-${post.id}-${r.authorId}`}
                    />
                  </View>
                  {!!r.comment && <Text style={styles.commentText}>{r.comment}</Text>}
                </View>
              </View>
            ))}
          </View>
        )}

        {tab === 'ÁUDIO' && <VoiceComments postId={post.id} myId={myId} />}

        {tab === 'AJUSTES USADOS' && (
          <View>
            {adjustments.length === 0 && (
              <Text style={styles.note}>{t('Nenhum ajuste registrado nesta edição.')}</Text>
            )}
            {adjustments.map(([field, value]) => (
              <View key={field} style={styles.adjustmentRow}>
                <Text style={styles.adjustmentKey}>{t(ADJUSTMENT_NAMES[field] ?? field)}</Text>
                <Text style={styles.adjustmentValue}>
                  {value > 0 ? '+' : ''}
                  {Math.round(value * 100) / 100}
                </Text>
              </View>
            ))}
          </View>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

/** RF-074: picks one of the person's photo projects and publishes its last export. */
function PublishSheet({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [list, setList] = useState<Project[] | null>(null);
  const [picked, setPicked] = useState<Project | null>(null);
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const insets = useSafeAreaInsets();

  useEffect(() => {
    projects.listProjects.execute({ type: 'photo' }).then(setList, (e) => failed(e, 'list'));
  }, []);

  const publish = async () => {
    if (!picked) return;
    const source = cardThumbSourceOf(picked);
    if (!source) return;
    setBusy(true);
    try {
      const pictures = await postPicturesOf(source);
      const log = await new LocalHistoryRepository().load(picked.id).catch(() => null);
      await community.publish({
        title: title.trim() || picked.name,
        ...pictures,
        adjustments: adjustmentsOf(log?.past ?? []),
      });
      onDone();
    } catch (e) {
      failed(e, 'publish');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Pressable style={styles.sheet} onPress={Keyboard.dismiss} accessible={false}>
      <View style={styles.topBar}>
        <Pressable onPress={onClose} hitSlop={8}>
          <Icon name="x" size={20} />
        </Pressable>
        <Text style={styles.detailTitle}>{t('Publicar uma edição')}</Text>
      </View>
      {!picked ? (
        <ScrollView contentContainerStyle={{ paddingBottom: insets.bottom + 16 }}>
          <Text style={styles.note}>
            {t(
              'A imagem publicada é a última exportação do projeto (ou a foto, se ainda não exportou).'
            )}
          </Text>
          {list === null && <ActivityIndicator color={colors.acento} style={{ margin: 24 }} />}
          {list?.map((p) => (
            <Pressable
              key={p.id}
              style={styles.pickRow}
              onPress={() => {
                setPicked(p);
                setTitle(p.name);
              }}
            >
              <Text style={styles.pickName} numberOfLines={1}>
                {p.name}
              </Text>
              <Text style={styles.pickMeta}>
                {p.thumbnailUri ? t('exportado') : t('sem exportação')} ·{' '}
                {dateFormatter.format(p.updatedAt)}
              </Text>
            </Pressable>
          ))}
        </ScrollView>
      ) : (
        <View style={{ padding: 16, gap: 12 }}>
          <Text style={styles.formLabel}>{t('Título')}</Text>
          <TextInput
            value={title}
            onChangeText={setTitle}
            style={styles.input}
            maxLength={120}
            placeholderTextColor={colors.texto2}
          />
          <Text style={styles.note}>
            {t(
              'Seu nome e a data vão assinados com a edição. Todos que entram na conta podem ver e avaliar.'
            )}
          </Text>
          <Pressable style={styles.button} onPress={() => void publish()} disabled={busy}>
            <Text style={styles.buttonText}>{busy ? t('Publicando…') : t('Publicar')}</Text>
          </Pressable>
          <Pressable onPress={() => setPicked(null)}>
            <Text style={styles.link}>{t('Escolher outro projeto')}</Text>
          </Pressable>
        </View>
      )}
    </Pressable>
  );
}

export default function CommunityScreen({ navigation }: Props) {
  const account = useStore(auth.state, (s) => s.account);
  const [tab, setTab] = useState<Tab>('EM ALTA');
  const [posts, setPosts] = useState<PostSummary[] | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [publishing, setPublishing] = useState(false);

  const load = useCallback(() => {
    community.posts().then(setPosts, (e) => {
      errorLogger.log(e, 'CommunityScreen.load');
      setPosts([]);
    });
  }, []);

  useFocusEffect(
    useCallback(() => {
      if (account) load();
    }, [account, load])
  );

  if (!account) {
    return (
      <SafeAreaView style={styles.container}>
        <View style={styles.topBar}>
          <Pressable onPress={() => navigation.goBack()} hitSlop={8}>
            <Icon name="chevronLeft" size={20} />
          </Pressable>
          <Text style={styles.detailTitle}>{t('Comunidade')}</Text>
        </View>
        <Pressable style={styles.pickRow} onPress={() => navigation.navigate('Login')}>
          <Text style={styles.pickName}>{t('Entre na conta para ver e avaliar edições')}</Text>
        </Pressable>
      </SafeAreaView>
    );
  }

  const open = posts?.find((p) => p.id === openId);
  if (open) {
    return (
      <PostDetail
        key={open.id}
        post={open}
        myId={account.id}
        onBack={() => setOpenId(null)}
        onChanged={load}
      />
    );
  }

  const shown = sortPosts(
    (posts ?? []).filter((p) => tab !== 'MINHAS EDIÇÕES' || p.authorId === account.id),
    tab === 'EM ALTA' ? 'top' : 'recent'
  );

  return (
    <SafeAreaView style={styles.container}>
      <View style={styles.topBar}>
        <Pressable onPress={() => navigation.goBack()} hitSlop={8}>
          <Icon name="chevronLeft" size={20} />
        </Pressable>
        <Text style={styles.detailTitle}>{t('Comunidade')}</Text>
        <Pressable
          onPress={() => setPublishing(true)}
          hitSlop={8}
          accessibilityLabel={t('Publicar uma edição')}
        >
          <Icon name="plus" size={22} color={colors.acento} />
        </Pressable>
      </View>
      <Tabs tabs={TABS} active={tab} onChange={setTab} />

      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 12, gap: 12 }}>
        {posts === null && <ActivityIndicator color={colors.acento} style={{ margin: 24 }} />}
        {posts !== null && shown.length === 0 && (
          <Text style={styles.note}>
            {tab === 'MINHAS EDIÇÕES'
              ? t('Você ainda não publicou. Toque em + para enviar uma edição para revisão.')
              : t('Nenhuma edição publicada ainda. Toque em + para ser a primeira pessoa.')}
          </Text>
        )}
        {shown.map((p) => (
          <Pressable key={p.id} style={styles.card} onPress={() => setOpenId(p.id)}>
            <Image source={jpeg(p.thumb)} style={styles.cardImage} />
            <View style={styles.cardBody}>
              <Text style={styles.cardTitle} numberOfLines={1}>
                {p.title}
              </Text>
              <Text style={styles.cardAuthor} numberOfLines={1}>
                {p.authorName} · {dateFormatter.format(new Date(p.createdAt))}
              </Text>
              <View style={styles.ratingRow}>
                <StarRating rating={p.average ?? 0} idPrefix={`card-${p.id}`} />
                <Text style={styles.cardMeta}>
                  {p.average ?? '–'} · {reviewsCount(p.reviews.length)} ·{' '}
                  {p.voiceCount === 1 ? t('1 áudio') : t('{n} áudios', { n: p.voiceCount })}
                </Text>
              </View>
            </View>
          </Pressable>
        ))}
      </ScrollView>

      {publishing && (
        <PublishSheet
          onClose={() => setPublishing(false)}
          onDone={() => {
            setPublishing(false);
            setTab('MINHAS EDIÇÕES');
            load();
          }}
        />
      )}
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
  detailTitle: { flex: 1, fontSize: fontSize.lg, fontWeight: '600', color: colors.texto },
  note: { padding: 16, fontSize: fontSize.sm, color: colors.texto2, lineHeight: 20 },
  card: { borderWidth: 1, borderColor: colors.linha, backgroundColor: colors.barra },
  cardImage: { width: '100%', aspectRatio: 3 / 2, backgroundColor: colors.canvas },
  cardBody: { padding: 12, gap: 4 },
  cardTitle: { fontSize: fontSize.md, fontWeight: '600', color: colors.texto },
  cardAuthor: { fontSize: fontSize.xs, color: colors.texto2 },
  cardMeta: { fontSize: fontSize.xs, color: colors.texto2 },
  detailImage: { width: '100%', backgroundColor: colors.barra },
  badge: { flexDirection: 'row', alignItems: 'center', gap: 6, padding: 12, flexWrap: 'wrap' },
  badgeAuthor: { fontSize: fontSize.sm, color: colors.texto, fontWeight: '600' },
  badgeMeta: { fontSize: fontSize.xs, color: colors.texto2 },
  ratingRow: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 12 },
  ratingValue: { fontFamily: monoFontFamily, fontSize: fontSize.sm, color: colors.texto },
  ratingCount: { fontSize: fontSize.xs, color: colors.texto2 },
  reviewForm: {
    padding: 16,
    gap: 10,
    borderBottomWidth: 1,
    borderBottomColor: colors.linha,
  },
  formLabel: { fontSize: fontSize.sm, color: colors.texto2 },
  input: {
    minHeight: 44,
    borderWidth: 1,
    borderColor: colors.linha,
    paddingHorizontal: 12,
    paddingVertical: 8,
    color: colors.texto,
    fontSize: fontSize.md,
  },
  button: {
    height: 44,
    backgroundColor: colors.acento,
    alignItems: 'center',
    justifyContent: 'center',
  },
  buttonText: { color: colors.branco, fontSize: fontSize.md, fontWeight: '600' },
  link: { color: colors.acento, fontSize: fontSize.sm, textAlign: 'center' },
  commentRow: {
    flexDirection: 'row',
    gap: 10,
    padding: 12,
    borderBottomWidth: 1,
    borderBottomColor: colors.linha,
  },
  avatar: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: colors.acento,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarText: { color: colors.branco, fontSize: fontSize.xs, fontWeight: '600' },
  commentHeader: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  commentAuthor: { fontSize: fontSize.sm, color: colors.texto, fontWeight: '600' },
  commentText: { fontSize: fontSize.sm, color: colors.texto, lineHeight: 20 },
  adjustmentRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: colors.linha,
  },
  adjustmentKey: { fontSize: fontSize.sm, color: colors.texto },
  adjustmentValue: { fontFamily: monoFontFamily, fontSize: fontSize.sm, color: colors.texto2 },
  sheet: { ...StyleSheet.absoluteFill, backgroundColor: colors.canvas },
  pickRow: {
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderBottomWidth: 1,
    borderBottomColor: colors.linha,
  },
  pickName: { fontSize: fontSize.md, color: colors.texto },
  pickMeta: { fontSize: fontSize.xs, color: colors.texto2, marginTop: 2 },
});
