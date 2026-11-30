import { buildComposition, compositionDurationMs, type Composition } from '../domain/composition';
import { shouldRetryWithCopies } from '../domain/exportRetry';
import { setStabilization,
  clipDurationMs,
  clipEndMs,
  createClip,
  createClipId,
  clipMedia,
  type Clip,
  type Track,
} from '../domain/Track';
import { findClip, removeClip, rippleDelete } from '../domain/timeline';
import { DEFAULT_TEXT } from '../domain/textCaption';
import { MediaPool } from '../engine/media';
import { t } from '../i18n';
import { Player, type FrameInfo } from '../engine/player';
import { MediaPreviews } from '../engine/previews';
import { probeMedia } from '../engine/probe';
import type { EditorHost, MediaItem, ProjectFormat, SpeechProgress } from '../ports/host';
import { captionClips } from './speechCaptions';
import { trackFaces } from '../domain/faceTrack';
import { scrubBudget } from '../domain/scrubPlan';
import { ScrubFrames } from '../engine/scrubFrames';
import { speechMinutesOn } from '../domain/deviceClass';
import {
  autoTier,
  LIVE_LAYER_CAP,
  PREVIEW_SHORT_EDGE,
  qualitySettingOf,
  tierOf,
  type QualitySetting,
} from '../domain/previewQuality';
import { correctionsOf, type MotionSample } from '../domain/stabilize';
import { motionPathOf, setMotionPath } from '../engine/motion';

const BACKGROUND_WAITS_AFTER_JUMP_MS = 1500;
/** Reading a copy in progress again takes seconds, as the page reads it whole. */
const PARTIAL_READ_EVERY_MS = 20_000;
const DECODE_RETRY_AFTER_MS = 2000;
const DECODE_RETRY_EVERY_MS = 10_000;
const FACE_STEP_MS = 500;
const FACE_MAX_SAMPLES = 240;
import { frameSize } from '../domain/format';
import { pastPartialCopy, readableMs, type PartialCopy } from '../domain/partialCopy';
import { playerErrorText, UNDECODABLE_TEXT } from '../domain/playerError';
import { exportComposition, type ExportOutcome } from '../engine/exporter';
import { createStore } from '../state/createStore';
import { createHistory } from './history';
import { createVideoEditorStore } from './videoEditorStore';
import { freeStart, mainTrack, newLayer, placeAtPlayhead } from './placement';
import { timelapseClips } from '../domain/timelapse';
import type { TransitionType } from '../domain/transitions';

/** Not in every browser, and the app's WebView reports it rounded. */
const deviceMemory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
/** The quality the app set (or Automática), read once: picking another one reopens the editor. */
const qualitySetting = qualitySettingOf(
  // The page address carries it: the script injected before load can run after this module.
  new URLSearchParams(globalThis.location?.hash.slice(1)).get('q') ??
    (globalThis as { __pmQuality?: unknown }).__pmQuality
);
/** The tier in use: sets the preview's size, its scrub reserve and its live layers. */
const previewTier = tierOf(qualitySetting, deviceMemory);
const SAVE_DEBOUNCE_MS = 400;

const KIND_COLORS: Record<Track['kind'], string> = {
  video: '#3A8FDE',
  image: '#5FB98F',
  text: '#D2A05E',
  audio: '#9B6FD6',
};

export function defaultTracks(): Track[] {
  const makeTrack = (id: string, name: string, kind: Track['kind']): Track => ({
    id,
    name,
    kind,
    visible: true,
    locked: false,
    clips: [],
  });
  return [makeTrack('v1', 'V1', 'video'), makeTrack('a1', 'A1', 'audio')];
}

/** Resolves with `work`, or with null as soon as `isCancelled` says so (the work itself is not stopped). */
function untilCancelled<T>(work: Promise<T>, isCancelled: () => boolean): Promise<T | null> {
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      if (!isCancelled()) return;
      clearInterval(timer);
      resolve(null);
    }, 250);
    work.then(
      (value) => {
        clearInterval(timer);
        resolve(value);
      },
      (error) => {
        clearInterval(timer);
        reject(error);
      }
    );
  });
}

/**
 * One editing session: the timeline store with undo, the player (the playhead's only owner) and
 * the host's services. The UI reads stores and calls these methods; nothing else moves time.
 */
export function createEditorSession(host: EditorHost) {
  const undoLog = createHistory();
  const { history, state: historyState } = undoLog;
  const editor = createVideoEditorStore(history, { tracks: defaultTracks() });
  const pool = new MediaPool(host.fileReader, host.streamAboveBytes);
  const time = createStore(0);
  const playing = createStore(false);
  const error = createStore<string | null>(null);
  /** 0..100 while the host makes a light copy of a file the preview reads; null when none is pending. */
  const preparing = createStore<number | null>(null);
  const busy = createStore<string | null>(null);
  const projectName = createStore('Projeto sem nome');
  // Timeline thumbnails and waveforms wait while the preview plays (its decoders come first).
  // Background decoding waits while the person plays or moves the playhead: their frames come first.
  let lastJumpAt = 0;
  // A file the page cannot decode waits for its copy. Any other builds the reserve meanwhile, so dragging
  // is instant during the wait: on a Samsung A11 that cost the copy about 5% of its time at most.
  let originalUndecodable = false;
  let decodeRetriedAt = -Infinity;
  /** Copies still being written, for files the page cannot read itself. */
  let partial: Record<string, PartialCopy> = {};
  const previewBusy = () =>
    playing.get() ||
    Object.keys(partial).length > 0 ||
    (preparing.get() !== null && originalUndecodable) ||
    performance.now() - lastJumpAt < BACKGROUND_WAITS_AFTER_JUMP_MS;
  const previews = new MediaPreviews(pool, previewBusy, (uri) => previewMap[uri] ?? uri);
  const scrubFrames = new ScrubFrames(pool, previewBusy, scrubBudget(previewTier === 'baixa'));
  const format = createStore<ProjectFormat>('16:9');
  /** Video layers holding their frame while playing (see liveLayerKeys). */
  const frozenLayers = createStore(0);
  /** Counts drawn frames: what the preview's handles follow. */
  const drawn = createStore(0);
  let player: Player | null = null;
  /** Diagnostics: set to [] to record every played frame (see tools/check in the dev console). */
  let trace: FrameInfo[] | null = null;

  // Preview copies (host-made proxies): original → copy; the export never uses them.
  let previewMap: Record<string, string> = {};
  let finishedCopies: Record<string, string> = {};
  let partialReadAt = 0;
  const compose = (tracks: Track[]) =>
    buildComposition(tracks, {
      ...frameSize(format.get(), PREVIEW_SHORT_EDGE[previewTier]),
      mapUri: (u) => previewMap[u] ?? u,
    });
  const askPreviewSources = (tracks: Track[]) =>
    host.wantPreviewSources?.(
      [...new Set(tracks.flatMap((t) => t.clips.filter((c) => clipMedia(t, c) === 'video').map((c) => c.sourceUri)))],
      previewTier
    );
  /** The files the preview shows: original or its light copy, whichever it reads now. */
  const wantScrubFrames = (tracks: Track[]) =>
    scrubFrames.want([
      ...new Set(
        tracks.flatMap((t) =>
          t.clips.filter((c) => clipMedia(t, c) === 'video' && !c.frozen && !partial[c.sourceUri]).map((c) => previewMap[c.sourceUri] ?? c.sourceUri)
        )
      ),
    ]);
  /** How many video files the preview reads from a light copy (shown as a badge). */
  const previewCopies = createStore(0);
  /** Reads a copy in progress again: whole, so not on every step, and never under a playing picture. */
  const readPartialCopies = () => {
    const waiting = Object.keys(partial).length > 0 && performance.now() - partialReadAt < PARTIAL_READ_EVERY_MS;
    if (playing.get() || waiting) return;
    const tracks = editor.store.get().tracks;
    const next = { ...finishedCopies };
    for (const [uri, copy] of Object.entries(partial)) {
      const clip = tracks.flatMap((t) => t.clips).find((c) => c.sourceUri === uri);
      // Each name is new to the media pool, which then opens the file again and sees what it gained.
      if (clip && readableMs(clip.sourceDurationMs, copy.progress) > 0) next[uri] = `${copy.file}#${copy.progress}`;
    }
    if (JSON.stringify(next) === JSON.stringify(previewMap)) return;
    partialReadAt = performance.now();
    previewMap = next;
    player?.setComposition(compose(tracks));
  };
  host.onPreviewPartial?.((next) => {
    partial = next;
    readPartialCopies();
  });
  host.onPreviewSources?.((map) => {
    finishedCopies = map;
    partialReadAt = 0;
    previewMap = { ...previewMap, ...map };
    previewCopies.set(Object.keys(map).length);
    // A copy that just arrived replaces the file that could not be decoded: its message is stale.
    if (error.get() === t(UNDECODABLE_TEXT)) error.set(null);
    // A paused player redraws its frame from the new file here (setComposition draws the still).
    player?.setComposition(compose(editor.store.get().tracks));
    wantScrubFrames(editor.store.get().tracks);
  });
  host.onPreviewPreparing?.((progress) => {
    preparing.set(progress);
    if (progress === null) originalUndecodable = false;
    // The draw can fail just before this first word: the badge now explains it.
    if (progress !== null && error.get() === t(UNDECODABLE_TEXT)) error.set(null);
  });
  // Nothing is saved until the project has loaded: a save in between wrote an empty timeline.
  let loaded = false;
  const save = () =>
    loaded
      ? host.saveProject({
          name: projectName.get(),
          tracks: editor.store.get().tracks,
          format: format.get(),
          history: undoLog.snapshot(),
        })
      : Promise.resolve();
  format.subscribe(() => {
    player?.setComposition(compose(editor.store.get().tracks));
    void save();
  });

  let lastTracks = editor.store.get().tracks;
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  /** Saves now instead of after the debounce: the editor is about to be reopened. */
  const flushSave = () => {
    clearTimeout(saveTimer);
    return save();
  };
  editor.store.subscribe(() => {
    const { tracks } = editor.store.get();
    if (tracks === lastTracks) return;
    lastTracks = tracks;
    askPreviewSources(tracks);
    wantScrubFrames(tracks);
    player?.setComposition(compose(tracks));
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => void save(), SAVE_DEBOUNCE_MS);
  });

  async function load() {
    const saved = await host.loadProject();
    if (saved) {
      projectName.set(saved.name);
      if (saved.format) format.set(saved.format);
      editor.hydrate(saved.tracks);
      for (const clip of saved.tracks.flatMap((track) => track.clips)) {
        if (clip.stabilization) await loadMotion(clip.sourceUri);
      }
      undoLog.restore(saved.history as Parameters<typeof undoLog.restore>[0]);
    }
    // A new project takes the shape of its first video (a phone video is usually 9:16).
    if (!saved?.format) {
      const first = editor.store
        .get()
        .tracks.flatMap((t) => t.clips.filter((c) => clipMedia(t, c) === 'video'))[0];
      if (first) {
        const p = await probeMedia(pool, first.sourceUri).catch(() => null);
        if (p && p.width && p.height) format.set(p.height > p.width ? '9:16' : p.width === p.height ? '1:1' : '16:9');
      }
    }
    loaded = true;
    askPreviewSources(editor.store.get().tracks);
    wantScrubFrames(editor.store.get().tracks);
  }

  function attach(canvas: HTMLCanvasElement) {
    player?.dispose();
    player = new Player(
      canvas,
      pool,
      {
        onTime: (ms) => {
          time.set(ms);
          // Past what the copy has reached there is no picture yet: stop instead of running over it.
          if (playing.get() && Object.keys(partial).length > 0 && pastPartialCopy(editor.store.get().tracks, ms, partial)) {
            player?.pause();
          }
        },
        onPlaying: (p) => playing.set(p),
        onError: (m) => {
          const text = playerErrorText(m, preparing.get() !== null);
          if (text === null) {
            originalUndecodable = true;
            return;
          }
          error.set(text);
          // The hardware decoder may only be busy for a moment, and a paused picture would never try again.
          if (text === t(UNDECODABLE_TEXT) && performance.now() - decodeRetriedAt > DECODE_RETRY_EVERY_MS) {
            decodeRetriedAt = performance.now();
            setTimeout(() => void player?.seekAndWait(time.get()), DECODE_RETRY_AFTER_MS);
          }
        },
        onDrawn: () => {
          drawn.set(drawn.get() + 1);
          // A refusal that passed: the hardware decoder was only busy for a moment.
          if (error.get() === t(UNDECODABLE_TEXT)) error.set(null);
        },
        onFrozenLayers: (count) => frozenLayers.set(count),
        onFrame: (f) => trace?.push(f),
      },
      compose(editor.store.get().tracks),
      LIVE_LAYER_CAP[previewTier]
    );
    player.scrub = scrubFrames;
    player.seek(time.get());
  }

  function detach() {
    player?.dispose();
    player = null;
  }

  const durationMs = () => compositionDurationMs(editor.store.get().tracks);

  /**
   * Adds a file. With `stack` it goes at the playhead on a new track on top of everything. On the
   * active track it goes at the playhead (or the first room after it). Otherwise a video follows
   * the end of the main track, and pictures and sound go where the playhead is.
   */
  async function addMedia(item: MediaItem, stack = false) {
    busy.set(t('Abrindo {name}…', { name: item.name }));
    try {
      const kind: Track['kind'] = item.kind;
      let durationMs = 5000; // a picture's default length
      let sourceDurationMs = durationMs;
      if (item.kind !== 'image') {
        const probed = await probeMedia(pool, item.uri);
        durationMs = sourceDurationMs = probed.durationMs;
      }
      const at = time.get();
      editor.commit((before) => {
        const active = before.find((t) => t.id === editor.store.get().activeTrackId && !t.locked);
        const useActive = !!active && (active.kind === 'audio') === (kind === 'audio');
        const { tracks, trackId } = stack
          ? newLayer(before)
          : useActive
            ? { tracks: before, trackId: active.id }
            : kind === 'video'
              ? mainTrack(before)
              : placeAtPlayhead(before, kind, at, durationMs);
        const track = tracks.find((t) => t.id === trackId)!;
        const startMs =
          stack || useActive
            ? freeStart(track, at, durationMs)
            : kind === 'video'
              ? track.clips.reduce((m, c) => Math.max(m, clipEndMs(c)), 0)
              : at;
        const clip: Clip = {
          ...createClip({
            name: item.name,
            sourceUri: item.uri,
            color: KIND_COLORS[kind],
            startMs,
            sourceDurationMs,
          }),
          image: kind === 'image',
        };
        return tracks.map((t) => (t.id === trackId ? { ...t, clips: [...t.clips, clip] } : t));
      });
    } catch (e) {
      error.set(t('Não foi possível abrir {name}: {msg}', { name: item.name, msg: String((e as Error)?.message ?? e) }));
    } finally {
      busy.set(null);
    }
  }

  /** RF-023: photos in order as consecutive picture clips at the playhead, one undo step. */
  function addTimelapse(photos: MediaItem[], opts: { secondsPerPhoto: number; transition?: TransitionType }) {
    if (photos.length === 0) return;
    const at = time.get();
    const stepMs = Math.round(opts.secondsPerPhoto * 1000);
    editor.commit((before) => {
      const { tracks, trackId } = placeAtPlayhead(before, 'image', at, photos.length * stepMs);
      const clips = timelapseClips(photos, {
        startMs: at,
        stepMs,
        color: KIND_COLORS.image,
        transition: opts.transition,
      }).map((c) => ({ ...c, image: true }));
      return tracks.map((t) => (t.id === trackId ? { ...t, clips: [...t.clips, ...clips] } : t));
    });
  }

  function addText(stack = false) {
    const at = time.get();
    const durationMs = 3000;
    let id = '';
    editor.commit((before) => {
      const { tracks, trackId } = stack ? newLayer(before) : placeAtPlayhead(before, 'text', at, durationMs);
      const clip: Clip = {
        ...createClip({
          name: t('Texto'),
          sourceUri: '',
          color: KIND_COLORS.text,
          startMs: at,
          sourceDurationMs: durationMs,
        }),
        text: { ...DEFAULT_TEXT, content: t('Texto') },
      };
      id = clip.id;
      return tracks.map((t) => (t.id === trackId ? { ...t, clips: [...t.clips, clip] } : t));
    });
    editor.store.set((s) => ({ ...s, selectedClipId: id }));
    // Past its fade-in, or the new text is invisible where it was just added.
    player?.seek(at + DEFAULT_TEXT.animIn.ms);
  }

  /** RF-069: what is said in a clip becomes text clips on a new layer, undone in one step. */
  async function generateCaptions(clipId: string, onProgress: (p: SpeechProgress) => void): Promise<number> {
    const found = findClip(editor.store.get().tracks, clipId);
    if (!found || !host.transcribeSpeech) throw new Error('FAILED');
    const { clip } = found;
    const segments = await host.transcribeSpeech(clip.sourceUri, clip.inPointMs, clip.outPointMs, onProgress);
    const captions = captionClips(segments, clip, KIND_COLORS.text);
    if (captions.length === 0) return 0;
    editor.commit((before) => {
      const { tracks, trackId } = newLayer(before);
      return tracks.map((t) => (t.id === trackId ? { ...t, clips: [...t.clips, ...captions] } : t));
    });
    return captions.length;
  }

  /** RF-009: reads and works out a recording's correction, once. False when it has no motion. */
  async function loadMotion(uri: string): Promise<boolean> {
    if (motionPathOf(uri)) return true;
    const saved = await host.readMotion?.(uri).catch(() => null);
    if (!saved) return false;
    let samples: MotionSample[];
    try {
      samples = JSON.parse(saved) as MotionSample[];
    } catch {
      return false;
    }
    const path = correctionsOf(samples);
    if (path.length === 0) return false;
    setMotionPath(uri, path);
    return true;
  }

  /** RF-009: on and off at any time after recording; the file itself never changes. */
  async function setClipSteady(clipId: string, on: boolean) {
    const found = findClip(editor.store.get().tracks, clipId);
    if (!found) return;
    if (on && !(await loadMotion(found.clip.sourceUri))) {
      error.set(t('Este vídeo não tem dados de movimento: só os gravados na câmera do app, em aparelho com giroscópio, têm.'));
      return;
    }
    editor.commit((before) =>
      before.map((track) => ({ ...track, clips: track.clips.map((c) => (c.id === clipId ? setStabilization(c, on) : c)) }))
    );
  }

  /** RF-016: finds and follows the faces in a clip. Their settings are then the clip's own. */
  async function findClipFaces(clipId: string, onProgress: (percent: number) => void): Promise<number> {
    const found = findClip(editor.store.get().tracks, clipId);
    if (!found || !host.sampleFaces) throw new Error('FAILED');
    const { clip } = found;
    // A long clip is sampled more thinly, so the search keeps to about a minute's work.
    const stepMs = Math.max(FACE_STEP_MS, (clip.outPointMs - clip.inPointMs) / FACE_MAX_SAMPLES);
    // The finished preview copy has the same frames (the host scales every frame to one width), and
    // a 4K original costs a full-size decode per sample.
    const uri = partial[clip.sourceUri] ? clip.sourceUri : (previewMap[clip.sourceUri] ?? clip.sourceUri);
    const samples = await host.sampleFaces(uri, clip.inPointMs, clip.outPointMs, stepMs, onProgress);
    const faces = trackFaces(samples, stepMs);
    if (faces.length) {
      editor.commit((before) =>
        before.map((t) => ({ ...t, clips: t.clips.map((c) => (c.id === clipId ? { ...c, faces } : c)) }))
      );
    }
    return faces.length;
  }

  function deleteSelected() {
    const { selectedClipId, tracks } = editor.store.get();
    const found = selectedClipId ? findClip(tracks, selectedClipId) : null;
    if (!found || found.track.locked) return;
    const ripple = editor.store.get().rippleMode;
    editor.commit((t) =>
      ripple
        ? rippleDelete(t, found.track.id, found.clip.id)
        : removeClip(t, found.track.id, found.clip.id)
    );
    editor.clearSelection();
  }

  /** A copy right after the selected clip (or the first free spot after it) on the same track. */
  function duplicateSelected() {
    const { selectedClipId, tracks } = editor.store.get();
    const found = selectedClipId ? findClip(tracks, selectedClipId) : null;
    if (!found || found.track.locked) return;
    // Right after the original; the clips after it on the track make room (the copy is inserted).
    const end = clipEndMs(found.clip);
    const length = clipDurationMs(found.clip);
    const copy: Clip = { ...found.clip, id: createClipId(), startMs: end, transitionIn: undefined };
    editor.commit((t) =>
      t.map((tr) =>
        tr.id === found.track.id
          ? {
              ...tr,
              clips: [
                ...tr.clips.map((c) =>
                  c.startMs >= end - 1e-6 ? { ...c, startMs: c.startMs + length } : c
                ),
                copy,
              ],
            }
          : tr
      )
    );
    editor.store.set((s) => ({ ...s, selectedClipId: copy.id }));
  }

  /** Renders the timeline into a file through the host (mp4, or a GIF when `gif` is set). */
  async function exportVideo(opts: {
    /** The output frame: the project's shape at a short edge, or a social preset's own size. */
    frame: { width: number; height: number; cover: boolean };
    bitrate: number;
    /** RNF-013: lower the mp4 bitrate for a simple clip. */
    adaptive?: boolean;
    spherical?: boolean;
    gif?: { fps: number; maxColors: number; highlights?: boolean };
    onProgress: (pct: number) => void;
    isCancelled: () => boolean;
  }): Promise<ExportOutcome> {
    player?.pause();
    // Low-end phones (A11: ~4 x 720p hardware decoders in all) cannot open the export's decoder while
    // the preview still holds its idle ones: close them first and give the codec release a moment.
    pool.prune(new Set(), new Set());
    await new Promise((r) => setTimeout(r, 250));
    const tracks = editor.store.get().tracks;
    const render = (comp: Composition, onProgress: (pct: number) => void) =>
      exportComposition(pool, {
        comp,
        bitrate: opts.bitrate,
        adaptive: opts.adaptive,
        spherical: opts.spherical,
        gif: opts.gif,
        sink: host.exportSink(),
        onProgress,
        isCancelled: opts.isCancelled,
      });
    try {
      try {
        return await render(buildComposition(tracks, opts.frame), opts.onProgress);
      } catch (e) {
        const message = String((e as Error)?.message ?? e);
        if (!shouldRetryWithCopies(message, opts.isCancelled(), !!host.exportCopies)) throw e;
        // This device cannot decode a source: export once more from 1080p copies of the video files.
        const uris = [
          ...new Set(tracks.flatMap((t) => t.clips.filter((c) => clipMedia(t, c) === 'video').map((c) => c.sourceUri))),
        ];
        const copies = await untilCancelled(
          host.exportCopies!(uris, (pct) => opts.onProgress(pct / 2)).catch((): Record<string, string> => ({})),
          opts.isCancelled
        );
        if (copies === null) throw new Error('CANCELLED');
        if (Object.keys(copies).length === 0) throw e;
        return await render(
          buildComposition(tracks, { ...opts.frame, mapUri: (u) => copies[u] ?? u }),
          (pct) => opts.onProgress(50 + pct / 2)
        );
      }
    } finally {
      player?.setComposition(compose(editor.store.get().tracks));
    }
  }

  return {
    host,
    previews,
    previewCopies,
    preparing,
    /** The preview quality: the person's pick, the tier it means here, and the automatic tier. */
    quality: { setting: qualitySetting, tier: previewTier, auto: autoTier(deviceMemory) },
    /** Saves the project, then asks the host to reopen the editor at that quality. */
    async setPreviewQuality(setting: QualitySetting) {
      await flushSave();
      host.setPreviewQuality(setting);
    },
    format,
    drawn,
    frozenLayers,
    /** Where a clip was last drawn, in frame pixels. */
    boxOf: (clipId: string) => player?.boxes.get(clipId) ?? null,
    startTrace: () => (trace = []),
    stopTrace: () => {
      const t = trace ?? [];
      trace = null;
      return t;
    },
    exportVideo,
    scrubFrames,
    generateCaptions,
    findClipFaces,
    setClipSteady,
    canFindFaces: !!host.sampleFaces,
    cancelFaces: () => host.cancelFaces?.(),
    speechModelReady: () => host.speechModelReady?.() ?? Promise.resolve(null),
    /** RF-069: minutes to expect here, on a phone slow enough to warn about. */
    speechMinutes(clipId: string) {
      const found = findClip(editor.store.get().tracks, clipId);
      return found ? speechMinutesOn(deviceMemory, found.clip.outPointMs - found.clip.inPointMs) : null;
    },
    cancelSpeech: () => host.cancelSpeech?.(),
    duplicateSelected,
    editor,
    historyState,
    time,
    playing,
    error,
    busy,
    projectName,
    load,
    attach,
    detach,
    durationMs,
    play: () => void player?.play(),
    pause: () => player?.pause(),
    toggle: () => player?.toggle(),
    seek: (ms: number) => {
      lastJumpAt = performance.now();
      player?.seek(ms);
    },
    seekAndWait: (ms: number) => player?.seekAndWait(ms) ?? Promise.resolve(),
    /** Diagnostics: what a media file is, as the editor reads it. */
    probe: (uri: string) => probeMedia(pool, uri),
    addMedia,
    addTimelapse,
    addText,
    deleteSelected,
    colorOf: (kind: Track['kind']) => KIND_COLORS[kind],
  };
}

export type EditorSession = ReturnType<typeof createEditorSession>;
