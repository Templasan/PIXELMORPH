import * as FileSystem from 'expo-file-system/legacy';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { motionFileOf, startMotionRecording } from './camera/motionRecorder';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Alert,
  Animated,
  Pressable,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
  type GestureResponderEvent,
} from 'react-native';

import {
  Camera,
  type CameraRef,
  type Photo,
  type Recorder,
  type TargetCameraPosition,
  useCameraPermission,
  useMicrophonePermission,
  usePhotoOutput,
  useVideoOutput,
} from 'react-native-vision-camera';
import { useFocusEffect, useIsFocused } from '@react-navigation/native';
import { useAudioRecorder, RecordingPresets } from 'expo-audio';
import * as NavigationBar from 'expo-navigation-bar';
import { setStatusBarHidden } from 'expo-status-bar';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import type { RootStackParamList } from '../navigation/RootNavigator';
import { Icon } from '@core/ui';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useAppModules } from '../hooks';
import { colors } from '@core/theme';
import { createMediaAsset, createMediaMetadata } from '@modules/projects';
import { errorLogger } from '@core/reliability';
import { probeFileMetadata, uprightDimensions } from '@modules/device-media';
import { probeVideoRotation } from '../../../modules/pixelmorph-video-export/src';
import {
  createARAnchor,
  updateARPosition,
  type ARAnchorType,
  type ARSession,
} from '@modules/camera/ar';
import {
  FILTER_PRESETS,
  FLASH_LABEL,
  ONION_DEFAULT,
  adjustmentsToOverlayColor,
  nextFlash,
  nextOnion,
  nextStopFps,
  nextTimer,
  nextTorch,
  quarterTurnsOf,
  timerLabel,
  type CameraMode,
  type FlashMode,
} from './camera/cameraFormat';
import CameraTopBar, { TOP_BAR_TOP, type TopControl } from './camera/CameraTopBar';
import { CameraButton } from './camera/CameraButton';
import { LastCaptureThumb, ShutterButton, ShutterRow, type LastCapture } from './camera/ShutterRow';
import ModeCarousel from './camera/ModeCarousel';
import FiltersSheet from './camera/FiltersSheet';
import FocusSquare from './camera/FocusSquare';
import FilterTint from './camera/FilterTint';
import LiveFilterView from './camera/LiveFilterView';
import AlligatorLens from './camera/AlligatorLens';
import { useAlligatorLens } from './camera/useAlligatorLens';
import { bakeArMarks, bakeLens } from './camera/lensBake';
import { arPhotoMarks } from './camera/arPhotoMarks';
import { renderLensVideo } from './camera/lensVideo';
import { t } from '@core/i18n';
import { useLiveFilterFrames } from './camera/useLiveFilterFrames';
import { createTrackStore } from './camera/arTrackStore';
import type { TrackOutput, Wanted } from './camera/arFrameTracking';
import { scaleAdjustments } from './camera/liveFilterMath';
import CountdownOverlay from './camera/CountdownOverlay';
import AudioMeter from './camera/AudioMeter';
import StopMotionFrameStrip from './camera/StopMotionFrameStrip';
import GridOverlay from './camera/GridOverlay';
import OnionSkin from './camera/OnionSkin';
import RecordingPill from './camera/RecordingPill';
import { ScrimGradient } from './camera/ScrimGradient';
import AROverlay from './camera/AROverlay';
import { ARAnchorsLayer } from './camera/ARAnchorsLayer';
import { LocalHistoryRepository } from '@core/history';
import { presetStep } from './photo-editor/batchPreset';
import ARControlPanel from './camera/ARControlPanel';

type Props = NativeStackScreenProps<RootStackParamList, 'Camera'>;

/**
 * Photos are asked at the system camera's size: 20 MP (3:4) on the Poco's front camera, and the
 * binned ~12 MP on the back one rather than the slow full 50 MP. The target is a size to come
 * close to, not a minimum; the default (12 MP) gave the front camera only 5 MP.
 */
const PHOTO_TARGET = { width: 3888, height: 5184 };

/** Long edge of a stop-motion frame: the composed video is 1080p. */
const STOP_MOTION_EDGE = 1920;
/** Video size with the alligator lens: 4:3 portrait, like the frames the face is found in. */
const LENS_VIDEO_SIZE = { width: 1080, height: 1440 };

// A stable, module-level constant — passing a fresh object literal to useAudioRecorder on
// every render made it recreate (and prematurely release) the native recorder each time.
// It only feeds the level meter (the video's own sound is recorded by the camera), so it records
// at low quality: encoding high-quality sound nonstop while framing kept the camera near 50% CPU.
const AUDIO_RECORDER_OPTIONS = { ...RecordingPresets.LOW_QUALITY, isMeteringEnabled: true };

const LAST_LOOK_KEY = 'camera:lastLook';
/** Facing and filter the camera had last: kept for the session here, and across restarts in AsyncStorage. */
let lastLook: { facing: TargetCameraPosition; filter: number } = { facing: 'back', filter: 0 };
let lookRestored = false;

/** Top of the row under the top bar: the bar, its 44 px buttons and a 12 px gap. */
const ROW_BELOW_TOP = TOP_BAR_TOP + 44 + 12;

/**
 * RF-018: real camera capture (VisionCamera). The photo and video outputs are both attached to
 * one camera session, so switching FOTO/VÍDEO does not restart the camera; video recording
 * includes a real embedded audio track. Before recording, a real mic level meter (expo-audio, metering
 * enabled) lets the user check their audio — "monitoramento em tempo real". There is no
 * manual input-gain API exposed by either module on a managed Expo build, so that part of
 * RF-018 is left out rather than faked with a slider that would not do anything.
 */
export default function CameraScreen({ navigation }: Props) {
  // The preview fills the screen; the controls float over it, clear of the status and nav bars.
  const insets = useSafeAreaInsets();
  const { projects } = useAppModules();
  const [activeFilter, setActiveFilter] = useState(lastLook.filter);
  const [intensity, setIntensity] = useState(100);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [lensOn, setLensOn] = useState(false);
  const [mode, setMode] = useState<CameraMode>('FOTO');
  const [countdown, setCountdown] = useState<number | null>(null);
  const [timerSeconds, setTimerSeconds] = useState(0);
  const [stopFrames, setStopFrames] = useState<string[]>([]);
  const [recording, setRecording] = useState(false);
  const [paused, setPaused] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [stopFps, setStopFps] = useState(6);
  const [onionPercent, setOnionPercent] = useState(ONION_DEFAULT);
  const [gridOn, setGridOn] = useState(false);
  const [zoom, setZoom] = useState<1 | 2>(1);
  // Escala do AR: valor local durante o arraste, aplicado ao fim do gesto.
  const [arScaleDraft, setArScaleDraft] = useState<{ id: string; v: number } | null>(null);
  const [facing, setFacing] = useState<TargetCameraPosition>(lastLook.facing);
  // First open after an app restart reads the stored look; nothing is written before that read ends.
  useEffect(() => {
    if (lookRestored) return;
    AsyncStorage.getItem(LAST_LOOK_KEY)
      .then((raw) => {
        const saved = raw ? (JSON.parse(raw) as typeof lastLook) : null;
        if (!saved || !FILTER_PRESETS[saved.filter]) return;
        if (saved.facing === 'front' || saved.facing === 'back') setFacing(saved.facing);
        setActiveFilter(saved.filter);
      })
      .catch(() => undefined)
      .finally(() => {
        lookRestored = true;
      });
  }, []);
  useEffect(() => {
    lastLook = { facing, filter: activeFilter };
    if (lookRestored) {
      AsyncStorage.setItem(LAST_LOOK_KEY, JSON.stringify(lastLook)).catch(() => undefined);
    }
  }, [facing, activeFilter]);
  // One flash state: photo flash in FOTO, the torch in VÍDEO.
  const [flash, setFlash] = useState<FlashMode>('off');
  const [busy, setBusy] = useState(false);
  /** 0..1 while the alligator is being put on a recorded video; null otherwise. */
  const [lensVideoProgress, setLensVideoProgress] = useState<number | null>(null);
  const [lastCapture, setLastCapture] = useState<LastCapture | null>(null);
  // RF-024: AR anchoring system
  const [arSession, setArSession] = useState<ARSession>({
    anchors: [],
    gyroOffsetX: 0,
    gyroOffsetY: 0,
    enabled: false,
  });
  const [selectedAnchorId, setSelectedAnchorId] = useState<string | null>(null);
  const [arTool, setArTool] = useState<{ type: ARAnchorType; text: string }>({
    type: 'circle',
    text: 'Texto',
  });
  const [arMoving, setArMoving] = useState(false);
  const [arHint, setArHint] = useState<string | null>(null);
  // Image tracking is off when the device gives no readable luma plane; anchors then use the gyro.
  const [trackingOff, setTrackingOff] = useState(false);
  const trackStore = useMemo(() => createTrackStore(), []);
  const placeArAtRef = useRef<(x: number, y: number) => void>(() => {});

  // Tap-to-focus: the square shows where, the camera really refocuses there.
  const [focusPoint, setFocusPoint] = useState<{ x: number; y: number } | null>(null);
  const focusAnim = useRef(new Animated.Value(0)).current;
  const cameraRef = useRef<CameraRef | null>(null);
  const handleFocusTap = useCallback(
    (event: GestureResponderEvent) => {
      const { locationX, locationY } = event.nativeEvent;
      placeArAtRef.current(locationX, locationY);
      cameraRef.current?.focusTo({ x: locationX, y: locationY }).catch(() => {});
      setFocusPoint({ x: locationX, y: locationY });
      focusAnim.setValue(1);
      Animated.timing(focusAnim, {
        toValue: 0,
        duration: 400,
        delay: 500,
        useNativeDriver: true,
      }).start(() => setFocusPoint(null));
    },
    [focusAnim]
  );

  const cameraPermission = useCameraPermission();
  const micPermission = useMicrophonePermission();
  // Video mode binds the video output, the others the photo output (see the Camera below).
  const photoOutput = usePhotoOutput({ targetResolution: PHOTO_TARGET });
  // Photo modes show the whole 3:4 frame the photo will have (what you see is what is shot);
  // video fills the screen, since the clip is as tall as the screen.
  const window = useWindowDimensions();
  // The window height leaves out the (hidden) navigation bar, so the frame is centred on the
  // container's own measured size: that is what the full-screen native preview centres on.
  const [box, setBox] = useState<{ width: number; height: number } | null>(null);
  const { width: screenW, height: screenH } = box ?? window;
  const fillScreen = mode === 'VÍDEO';
  const frameH = Math.min(screenH, (screenW * 4) / 3);
  const frame = fillScreen
    ? StyleSheet.absoluteFill
    : {
        position: 'absolute' as const,
        left: 0,
        width: screenW,
        top: (screenH - frameH) / 2,
        height: frameH,
      };
  // Photo modes with a filter draw the camera image through the editor's shader (see LiveFilterView);
  // "Original" binds no frame output at all, so it costs nothing extra.
  const liveFilter = mode !== 'VÍDEO' && activeFilter !== 0;
  const arTracking = mode === 'AR' && !trackingOff;
  // The alligator lens works in FOTO and VÍDEO (put on the video after recording); the other
  // modes ignore it.
  const lensActive = lensOn && (mode === 'FOTO' || mode === 'VÍDEO');
  const lens = useAlligatorLens(lensActive, facing === 'front');
  const frameTopPx = (screenH - frameH) / 2;
  // Anchors are stored as screen fractions; the tracker works in the picture's own 0..1 space.
  const wanted = useMemo<Wanted[] | null>(
    () =>
      arTracking
        ? arSession.anchors.map((a) => ({
            id: a.id,
            nonce: a.nonce,
            u: a.x,
            v: Math.max(0, Math.min(1, (a.y * screenH - frameTopPx) / frameH)),
          }))
        : null,
    [arTracking, arSession.anchors, screenH, frameTopPx, frameH]
  );
  const onTrackResult = useCallback(
    (out: TrackOutput) => {
      trackStore.set(out);
      const rejected = out.results.filter((r) => r.state === 'rejected');
      if (rejected.length === 0) return;
      setArSession((s) => ({
        ...s,
        anchors: s.anchors.filter(
          (a) => !rejected.some((r) => r.id === a.id && r.nonce === a.nonce)
        ),
      }));
      setArHint('Sem textura aqui. Aponte para algo com mais detalhes.');
    },
    [trackStore]
  );
  const onTrackUnavailable = useCallback(() => {
    setTrackingOff(true);
    trackStore.set(null);
  }, [trackStore]);
  const live = useLiveFilterFrames(
    liveFilter,
    {
      wanted,
      onResult: onTrackResult,
      onUnavailable: onTrackUnavailable,
    },
    lens.tap
  );
  useEffect(() => {
    if (!arHint) return;
    const timer = setTimeout(() => setArHint(null), 2500);
    return () => clearTimeout(timer);
  }, [arHint]);
  // Tap in AR: select the anchor under the finger, else move the selected one (Mover) or place a new one.
  placeArAtRef.current = (x, y) => {
    if (mode !== 'AR' || screenW === 0) return;
    const v = (y - frameTopPx) / frameH;
    if (v < 0 || v > 1) return;
    const sx = x / screenW;
    const sy = y / screenH;
    if (!arMoving) {
      const tracked = trackStore.get()?.results;
      const hit = arSession.anchors.find((a) => {
        const t = trackingOff
          ? undefined
          : tracked?.find((r) => r.id === a.id && r.nonce === a.nonce);
        const px = (t ? t.u : a.x) * screenW;
        const py = t ? frameTopPx + t.v * frameH : a.y * screenH;
        return Math.hypot(px - x, py - y) < 36;
      });
      if (hit) {
        setSelectedAnchorId(hit.id);
        return;
      }
    }
    if (arMoving && selectedAnchorId) {
      setArSession((s) => ({
        ...s,
        anchors: s.anchors.map((a) =>
          a.id === selectedAnchorId ? updateARPosition(a, sx, sy) : a
        ),
      }));
      setArMoving(false);
      return;
    }
    const anchor = createARAnchor(arTool.type, sx, sy);
    if (arTool.type === 'text') anchor.text = arTool.text || 'Texto';
    setArSession((s) => ({ ...s, anchors: [...s.anchors, anchor] }));
    setSelectedAnchorId(anchor.id);
  };
  const liveAdjustments = useMemo(
    () => scaleAdjustments(FILTER_PRESETS[activeFilter].adjustments, intensity),
    [activeFilter, intensity]
  );
  const videoOutput = useVideoOutput({
    enableAudio: micPermission.hasPermission,
    // With the lens the video is 4:3 like the frames the face is found in, so the head drawn
    // afterwards lands where the preview showed it (16:9 would crop the sides differently).
    targetResolution: lensActive && mode === 'VÍDEO' ? LENS_VIDEO_SIZE : undefined,
  });
  const recorderRef = useRef<Recorder | null>(null);
  // The camera runs only while this screen is shown (it stays mounted under the editor).
  const isFocused = useIsFocused();

  // A camera app is full screen: the status and navigation bars go away while this screen is
  // shown, and come back when it is left. Swipe-from-edge overlay is not in this version's API.
  useFocusEffect(
    useCallback(() => {
      setStatusBarHidden(true, 'fade');
      NavigationBar.setVisibilityAsync('hidden').catch(() => {});
      return () => {
        setStatusBarHidden(false, 'fade');
        NavigationBar.setVisibilityAsync('visible').catch(() => {});
      };
    }, [])
  );

  const audioRecorder = useAudioRecorder(AUDIO_RECORDER_OPTIONS);
  // RF-018: gain for the recorded sound, applied to its own audio track in the editor.
  const [micGain, setMicGain] = useState(1);

  // Asked only once the status is known and missing: asking while it loads (null) opened the
  // system's permission activity on every visit, even with both already granted.
  useEffect(() => {
    if (!cameraPermission.hasPermission && cameraPermission.canRequestPermission)
      cameraPermission.requestPermission().catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cameraPermission.hasPermission, cameraPermission.canRequestPermission]);
  useEffect(() => {
    if (!micPermission.hasPermission && micPermission.canRequestPermission)
      micPermission.requestPermission().catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [micPermission.hasPermission, micPermission.canRequestPermission]);

  // RF-018 "monitoramento em tempo real": a real mic level meter, running while framing a
  // shot in VÍDEO mode (not during the recording itself — CameraView takes exclusive mic
  // access once `recordAsync` starts).
  useEffect(() => {
    if (mode !== 'VÍDEO' || recording || !micPermission.hasPermission) return;
    // The prepare is async: if the screen leaves first (recording done -> editor), the hook has
    // already released the recorder and touching it crashes the app.
    let active = true;
    audioRecorder
      .prepareToRecordAsync()
      .then(() => {
        if (active) audioRecorder.record();
      })
      .catch(() => {});
    return () => {
      active = false;
      try {
        if (audioRecorder.isRecording) audioRecorder.stop();
      } catch {
        // Already released by useAudioRecorder on unmount.
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, recording, micPermission.hasPermission]);

  // The clock counts only while a take is running and not paused.
  useEffect(() => {
    if (!recording || paused) return;
    const id = setInterval(() => setElapsed((s) => s + 1), 1000);
    return () => clearInterval(id);
  }, [recording, paused]);

  useEffect(() => {
    if (countdown === null) return;
    if (countdown === 0) {
      setCountdown(null);
      takePhoto();
      return;
    }
    const t = setTimeout(() => setCountdown((c) => (c !== null ? c - 1 : null)), 1000);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [countdown]);

  const openInEditor = useCallback(
    async (
      uri: string,
      kind: 'image' | 'video',
      width: number,
      height: number,
      look?: Record<string, number>,
      motion?: string | null
    ) => {
      const probed = await probeFileMetadata(uri, kind);
      // Camera videos are stored sideways with a rotation tag; keep the upright size.
      const rotation = kind === 'video' ? await probeVideoRotation(uri).catch(() => null) : null;
      ({ width, height } = uprightDimensions(width, height, rotation));
      const project = await projects.createProjectWithMedia.execute(
        kind === 'video' ? 'Vídeo da câmera' : 'Foto da câmera',
        kind === 'video' ? 'video' : 'photo',
        [
          createMediaAsset(
            `asset_${Date.now()}`,
            kind,
            uri,
            uri,
            createMediaMetadata(kind === 'video' ? 'video/mp4' : 'image/jpeg', {
              width,
              height,
              fileSizeBytes: probed.fileSizeBytes,
              ...(kind === 'video' && { audioGain: micGain }),
            })
          ),
        ]
      );
      // RF-009: a video without its motion still works, it just cannot be steadied later.
      const stored = project.assets[0]?.workingUri || project.assets[0]?.originalUri;
      if (motion && stored) {
        await FileSystem.writeAsStringAsync(motionFileOf(stored), motion).catch((error) =>
          errorLogger.log(error, 'CameraScreen.saveMotion')
        );
      }
      // The filter seen while shooting becomes the photo's first edit: it can be changed or undone.
      if (look && Object.keys(look).length > 0) {
        await new LocalHistoryRepository().save(project.id, {
          past: [presetStep([], look)],
          future: [],
        });
      }
      navigation.navigate(kind === 'video' ? 'VideoEditor' : 'PhotoEditor', {
        projectId: project.id,
      });
    },
    [projects, navigation, micGain]
  );

  const composeStopMotionVideo = useCallback(async () => {
    if (stopFrames.length === 0 || busy) return;
    setBusy(true);
    try {
      const project = await projects.createProjectWithMedia.execute(
        'Stop-motion',
        'video',
        stopFrames.map((frame, i) =>
          createMediaAsset(
            `stopmotion_${i}`,
            'image',
            frame,
            frame,
            createMediaMetadata('image/jpeg', {
              width: 1920,
              height: 1080,
              frameMs: 1000 / stopFps,
            })
          )
        )
      );

      setStopFrames([]);
      navigation.navigate('VideoEditor', { projectId: project.id });
    } catch (error) {
      errorLogger.log(error, 'CameraScreen.composeStopMotionVideo');
      Alert.alert('Não foi possível compor o vídeo', 'Tente novamente.');
    } finally {
      setBusy(false);
    }
  }, [stopFrames, stopFps, busy, projects, navigation]);

  const takePhoto = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    let photo: Photo | null = null;
    try {
      // The flash belongs to the back camera's FOTO only: the front one has no flash unit, and
      // AR keeps the light off.
      const photoFlash: FlashMode = facing === 'back' && mode === 'FOTO' ? flash : 'off';
      // The camera's own JPEG is kept as is: both editors turn it upright from its EXIF tag.
      // The alligator seen at the shutter press is drawn into the photo afterwards.
      const lensShot = lensActive
        ? await lens.snapshot().catch((error) => {
            errorLogger.log(error, 'CameraScreen.lensSnapshot');
            return null;
          })
        : null;
      // The AR anchors as they stand at the press, in the preview's (shown) picture.
      const arAt = mode === 'AR' ? trackStore.get()?.results : undefined;
      photo = await photoOutput.capturePhoto({ flashMode: photoFlash }, {});
      let uri = `file://${await photo.saveToTemporaryFileAsync()}`;
      const turned = quarterTurnsOf(photo.orientation) % 2 === 1;
      let width = turned ? photo.height : photo.width;
      let height = turned ? photo.width : photo.height;
      if (lensShot) {
        const baked = await bakeLens(
          uri,
          photo.orientation,
          photo.isMirrored,
          lensShot,
          lensShot.mirrored
        ).catch((error) => {
          errorLogger.log(error, 'CameraScreen.bakeLens');
          return null;
        });
        if (baked) {
          uri = baked.uri;
          width = baked.width;
          height = baked.height;
        }
      }
      const marks =
        mode === 'AR'
          ? arPhotoMarks(
              arSession.anchors,
              arAt,
              trackingOff,
              { width: screenW, height: screenH, frameTop: frameTopPx, frameH },
              (facing === 'front') !== photo.isMirrored
            )
          : [];
      if (marks.length > 0) {
        const baked = await bakeArMarks(uri, photo.orientation, marks).catch((error) => {
          errorLogger.log(error, 'CameraScreen.bakeArMarks');
          return null;
        });
        if (baked) {
          uri = baked.uri;
          width = baked.width;
          height = baked.height;
        }
      }
      setLastCapture({ uri, kind: 'image' });
      const k = intensity / 100;
      const look = Object.fromEntries(
        Object.entries(FILTER_PRESETS[activeFilter].adjustments)
          .filter(([, value]) => value !== 0)
          .map(([field, value]) => [field, (value as number) * k])
      );
      await openInEditor(uri, 'image', width, height, look);
    } catch (error) {
      errorLogger.log(error, 'CameraScreen.takePhoto');
      Alert.alert('Não foi possível capturar a foto', 'Tente novamente.');
    } finally {
      photo?.dispose();
      setBusy(false);
    }
  }, [
    busy,
    photoOutput,
    openInEditor,
    activeFilter,
    intensity,
    facing,
    mode,
    flash,
    lensActive,
    lens,
    trackStore,
    arSession.anchors,
    trackingOff,
    screenW,
    screenH,
    frameTopPx,
    frameH,
  ]);

  const toggleVideoRecording = useCallback(async () => {
    if (recording) {
      // Not gated behind `busy` — that stays true for the whole recording, and this is the only
      // way to end it.
      recorderRef.current?.stopRecording().catch(() => {});
      return;
    }
    if (busy) return;
    if (audioRecorder.isRecording) audioRecorder.stop();
    setElapsed(0);
    setPaused(false);
    setRecording(true);
    setBusy(true);
    const motion = startMotionRecording();
    let recorded: string | null = null;
    const withLens = lensActive;
    try {
      const recorder = await videoOutput.createRecorder({});
      recorderRef.current = recorder;
      if (withLens) lens.startTrack();
      // Resolves when the file is finished (stop pressed), rejects on a recording error.
      const path = await new Promise<string>((resolve, reject) => {
        recorder.startRecording((filePath) => resolve(filePath), reject).catch(reject);
      }).finally(() => {
        recorderRef.current = null;
        recorded = motion.stop();
      });
      setRecording(false);
      let uri = `file://${path}`;
      let size = { width: 1920, height: 1080 };
      const track = withLens ? lens.stopTrack() : null;
      if (track && track.poses.some((p) => p.pose)) {
        setLensVideoProgress(0);
        try {
          const done = await renderLensVideo(uri, track, setLensVideoProgress);
          uri = done.uri;
          size = done;
        } catch (error) {
          // The plain recording is kept: losing the video to a lens error would be worse.
          errorLogger.log(error, 'CameraScreen.renderLensVideo');
          Alert.alert(t('Não deu para colocar o jacaré no vídeo'), t('O vídeo foi salvo sem ele.'));
        } finally {
          setLensVideoProgress(null);
        }
      }
      setBusy(false);
      setLastCapture({ uri, kind: 'video' });
      await openInEditor(uri, 'video', size.width, size.height, undefined, recorded);
    } catch (error) {
      if (withLens) lens.stopTrack();
      setRecording(false);
      setBusy(false);
      errorLogger.log(error, 'CameraScreen.toggleVideoRecording');
      Alert.alert('Não foi possível gravar o vídeo', 'Tente novamente.');
    }
  }, [recording, busy, audioRecorder, videoOutput, openInEditor, lensActive, lens]);

  const togglePause = useCallback(() => {
    const recorder = recorderRef.current;
    if (!recorder) return;
    const next = !paused;
    (next ? recorder.pauseRecording() : recorder.resumeRecording())
      .then(() => setPaused(next))
      .catch((error) => errorLogger.log(error, 'CameraScreen.togglePause'));
  }, [paused]);

  const handleShutter = useCallback(async () => {
    if (mode === 'FOTO' && timerSeconds > 0) {
      // A second press while it counts calls the photo off.
      setCountdown((c) => (c === null ? timerSeconds : null));
    } else if (mode === 'STOP-MOTION') {
      if (busy) return;
      setBusy(true);
      let photo: Photo | null = null;
      try {
        // The native video exporter ignores EXIF: frames are turned upright here, and kept at
        // video size (the composed clip is 1080p).
        photo = await photoOutput.capturePhoto({ enableShutterSound: false }, {});
        const image = await photo.toImageAsync();
        const upright = await image.rotateAsync(quarterTurnsOf(photo.orientation) * 90);
        const k = Math.min(1, STOP_MOTION_EDGE / Math.max(upright.width, upright.height));
        const small =
          k < 1
            ? await upright.resizeAsync(
                Math.round(upright.width * k),
                Math.round(upright.height * k)
              )
            : upright;
        const path = await small.saveToTemporaryFileAsync('jpg', 90);
        setStopFrames((prev) => [...prev, `file://${path}`]);
      } catch (error) {
        errorLogger.log(error, 'CameraScreen.handleShutter.stopMotion');
      } finally {
        photo?.dispose();
        setBusy(false);
      }
    } else if (mode === 'VÍDEO') {
      toggleVideoRecording();
    } else {
      takePhoto();
    }
  }, [mode, busy, timerSeconds, photoOutput, toggleVideoRecording, takePhoto]);

  // Changing mode closes the filter sheet: it belongs to the photo modes.
  const changeMode = useCallback((next: CameraMode) => {
    setFiltersOpen(false);
    setMode(next);
  }, []);

  const filterPreset = FILTER_PRESETS[activeFilter];
  const filterOverlayColor = adjustmentsToOverlayColor(filterPreset.adjustments);
  const permissionsReady = cameraPermission.hasPermission && micPermission.hasPermission;

  if (!permissionsReady) {
    return (
      <View style={[styles.container, styles.permissionWrap]}>
        <Icon name="camera" size={32} color={colors.texto2} />
        <Text style={styles.permissionText}>
          O PixelMorph precisa de acesso à câmera e ao microfone para fotografar e gravar vídeo com
          áudio.
        </Text>
        <Pressable
          style={styles.permissionButton}
          onPress={() => {
            cameraPermission.requestPermission().catch(() => {});
            micPermission.requestPermission().catch(() => {});
          }}
        >
          <Text style={styles.permissionButtonText}>Permitir acesso</Text>
        </Pressable>
      </View>
    );
  }

  const torchOn = flash === 'on';
  const lastFrame = stopFrames[stopFrames.length - 1];

  // Top bar toggles. Each one shows only in the modes it affects.
  let flashControl: TopControl | null = null;
  if (facing === 'back' && mode === 'VÍDEO') {
    flashControl = {
      icon: 'flash',
      label: torchOn ? 'ON' : 'OFF',
      active: torchOn,
      accessibilityLabel: 'Lanterna',
      onPress: () => setFlash(nextTorch(flash)),
    };
  } else if (facing === 'back' && mode === 'FOTO') {
    flashControl = {
      icon: 'flash',
      label: FLASH_LABEL[flash],
      active: flash !== 'off',
      accessibilityLabel: 'Flash',
      onPress: () => setFlash(nextFlash(flash)),
    };
  }
  const timerControl: TopControl | null =
    mode === 'FOTO'
      ? {
          icon: 'clock',
          label: timerLabel(timerSeconds),
          active: timerSeconds > 0,
          accessibilityLabel: 'Temporizador',
          onPress: () => setTimerSeconds(nextTimer(timerSeconds)),
        }
      : null;
  const gridControl: TopControl = {
    icon: 'grid',
    active: gridOn,
    accessibilityLabel: 'Grade de linhas',
    onPress: () => setGridOn((on) => !on),
  };
  const onionControl: TopControl | null =
    mode === 'STOP-MOTION'
      ? {
          icon: 'layers',
          label: `${onionPercent}%`,
          active: onionPercent > 0,
          accessibilityLabel: 'Quadro anterior',
          onPress: () => setOnionPercent(nextOnion(onionPercent)),
        }
      : null;
  const topControls = [flashControl, timerControl, gridControl, onionControl].filter(
    (c): c is TopControl => c !== null
  );

  // One centred pill under the top bar at a time.
  let topRowPill: ReactNode;
  if (filtersOpen) {
    topRowPill = (
      <View style={styles.pill}>
        <Text style={styles.pillText}>{`${filterPreset.name} · ${intensity}%`}</Text>
      </View>
    );
  } else if (recording) {
    topRowPill = <RecordingPill seconds={elapsed} />;
  } else if (mode === 'STOP-MOTION') {
    topRowPill = (
      <Pressable
        onPress={() => setStopFps(nextStopFps(stopFps))}
        accessibilityRole="button"
        accessibilityLabel={`Taxa de quadros: ${stopFps} fps`}
        hitSlop={4}
        style={styles.pill}
      >
        <Text style={styles.pillText}>
          {`${stopFrames.length} ${stopFrames.length === 1 ? 'quadro' : 'quadros'} · ${stopFps} fps`}
        </Text>
      </Pressable>
    );
  } else {
    topRowPill = (
      <Pressable
        onPress={() => setZoom((z) => (z === 1 ? 2 : 1))}
        accessibilityRole="button"
        accessibilityLabel={`Zoom ${zoom} vez${zoom === 1 ? '' : 'es'}`}
        hitSlop={4}
        style={styles.pill}
      >
        <Text style={styles.pillText}>{`${zoom}×`}</Text>
      </Pressable>
    );
  }

  // Shutter row: the sides change with the mode and with recording; the slots keep their width.
  let leftSlot: ReactNode;
  let centerSlot: ReactNode;
  let rightSlot: ReactNode = null;
  if (mode === 'STOP-MOTION') {
    const noFrames = stopFrames.length === 0;
    const composeReady = stopFrames.length >= 2 && !busy;
    leftSlot = (
      <CameraButton
        icon="undo"
        accessibilityLabel="Desfazer último quadro"
        disabled={busy || noFrames}
        onPress={() => setStopFrames((prev) => prev.slice(0, -1))}
        size={52}
      />
    );
    centerSlot = (
      <ShutterButton
        variant="photo"
        accessibilityLabel="Capturar quadro"
        disabled={busy}
        onPress={handleShutter}
      />
    );
    rightSlot = (
      <CameraButton
        icon="check"
        accessibilityLabel="Montar vídeo"
        active={composeReady}
        disabled={!composeReady}
        onPress={composeStopMotionVideo}
        size={52}
      />
    );
  } else if (recording) {
    leftSlot = (
      <CameraButton
        icon={paused ? 'play' : 'pause'}
        accessibilityLabel={paused ? 'Retomar gravação' : 'Pausar gravação'}
        onPress={togglePause}
        size={52}
      />
    );
    centerSlot = (
      <ShutterButton
        variant="recording"
        accessibilityLabel="Parar gravação"
        onPress={handleShutter}
      />
    );
  } else {
    leftSlot = <LastCaptureThumb capture={lastCapture} />;
    centerSlot = (
      <ShutterButton
        variant={mode === 'VÍDEO' ? 'video' : 'photo'}
        accessibilityLabel={mode === 'VÍDEO' ? 'Gravar vídeo' : 'Tirar foto'}
        disabled={busy}
        onPress={handleShutter}
      />
    );
    rightSlot = (
      <CameraButton
        icon="rotate"
        accessibilityLabel="Trocar câmera"
        onPress={() => setFacing((f) => (f === 'back' ? 'front' : 'back'))}
        size={52}
      />
    );
  }

  return (
    <View style={styles.container} onLayout={(e) => setBox(e.nativeEvent.layout)}>
      <Pressable style={styles.preview} onPress={handleFocusTap}>
        <Camera
          ref={cameraRef}
          style={StyleSheet.absoluteFill}
          isActive={isFocused}
          device={facing}
          // Video bound next to the photo made the phone pick a video sensor mode (cropped, with
          // stabilisation margin): photos came out more zoomed than the system camera's.
          outputs={
            mode === 'VÍDEO'
              ? lensActive
                ? [videoOutput, live.frameOutput]
                : [videoOutput]
              : liveFilter || arTracking || lensActive
                ? [photoOutput, live.frameOutput]
                : [photoOutput]
          }
          // Stop-motion stays at 1×, so its frames match each other.
          zoom={mode === 'STOP-MOTION' ? 1 : zoom}
          // The front camera has no flash unit: even setting the torch off throws, so it is left unset.
          torchMode={facing === 'back' ? (mode === 'VÍDEO' && torchOn ? 'on' : 'off') : undefined}
          resizeMode={fillScreen ? 'cover' : 'contain'}
        />
      </Pressable>
      {/* Tint, grid and onion skin cover the picture's frame, not the black bands around it. */}
      <View style={frame} pointerEvents="none">
        {/* Stays under the Skia view: it only shows while that has no picture to draw. */}
        <FilterTint
          filterName={filterPreset.name}
          filterOverlayColor={filterOverlayColor}
          intensity={intensity}
        />
        {liveFilter && (
          <LiveFilterView
            adjustments={liveAdjustments}
            width={screenW}
            height={frameH}
            image={live.image}
            info={live.info}
            produced={live.produced}
          />
        )}
        {lensActive && (
          <AlligatorLens
            target={lens.target}
            capture={lens.capture}
            crops={lens.crops}
            width={screenW}
            height={frameH}
          />
        )}
        {gridOn && <GridOverlay />}
        {mode === 'STOP-MOTION' && lastFrame !== undefined && onionPercent > 0 && (
          <OnionSkin uri={lastFrame} opacity={onionPercent / 100} />
        )}
      </View>
      <FocusSquare focusPoint={focusPoint} focusAnim={focusAnim} />

      <ScrimGradient edge="top" height={insets.top + 100} />
      <CountdownOverlay countdown={countdown} />

      {mode === 'AR' && <AROverlay store={trackStore} trackingOff={trackingOff} hint={arHint} />}
      {mode === 'AR' && (
        <ARAnchorsLayer
          anchors={arSession.anchors}
          selectedId={selectedAnchorId}
          store={trackStore}
          trackingOff={trackingOff}
          frameTop={frameTopPx / screenH}
          frameScale={frameH / screenH}
        />
      )}

      {/* RF-018: a real mic level meter while framing a video shot. */}
      {mode === 'VÍDEO' && !recording && micPermission.hasPermission && (
        <View style={[styles.meterSlot, { top: ROW_BELOW_TOP }]} pointerEvents="box-none">
          <AudioMeter recorder={audioRecorder} gain={micGain} onGain={setMicGain} />
        </View>
      )}

      <CameraTopBar onClose={() => navigation.navigate('Projects')} controls={topControls} />

      <View style={[styles.topRow, { top: ROW_BELOW_TOP }]} pointerEvents="box-none">
        {topRowPill}
      </View>
      {lensActive && (
        // CC BY-NC 4.0 asks for the credit wherever the model is shown.
        <Text style={styles.lensCredit} pointerEvents="none">
          3D: WildMesh 3D · CC BY-NC 4.0
        </Text>
      )}
      {lensVideoProgress !== null && (
        <View style={[StyleSheet.absoluteFill, styles.lensWorking]} pointerEvents="auto">
          <View style={styles.pill}>
            <Text style={styles.pillText}>
              {`${t('Colocando o jacaré no vídeo…')} ${Math.round(lensVideoProgress * 100)}%`}
            </Text>
          </View>
        </View>
      )}
      {lensActive && !lens.found && (
        <View style={[styles.topRow, { top: ROW_BELOW_TOP + 44 }]} pointerEvents="none">
          <View style={styles.pill}>
            <Text style={styles.pillText}>{t('Procurando um rosto…')}</Text>
          </View>
        </View>
      )}

      <ScrimGradient edge="bottom" height={300 + insets.bottom} />
      <View style={[styles.bottom, { paddingBottom: insets.bottom + 12 }]} pointerEvents="box-none">
        {mode === 'STOP-MOTION' && <StopMotionFrameStrip stopFrames={stopFrames} />}

        {mode === 'AR' ? (
          <ARControlPanel
            arSession={arSession}
            onSessionChange={setArSession}
            selectedAnchorId={selectedAnchorId}
            onAnchorSelect={setSelectedAnchorId}
            arScaleDraft={arScaleDraft}
            onScaleDraftChange={setArScaleDraft}
            tool={arTool}
            onToolChange={setArTool}
            onPlaceCentre={() => placeArAtRef.current(screenW / 2, screenH / 2)}
            moving={arMoving}
            onMovingChange={setArMoving}
          />
        ) : filtersOpen ? (
          <FiltersSheet
            activeFilter={activeFilter}
            onFilterChange={setActiveFilter}
            intensity={intensity}
            onIntensityChange={setIntensity}
            onDone={() => setFiltersOpen(false)}
            lens={
              mode === 'FOTO' || mode === 'VÍDEO'
                ? { on: lensOn, onToggle: () => setLensOn((v) => !v) }
                : undefined
            }
          />
        ) : (
          <Pressable
            onPress={() => setFiltersOpen(true)}
            accessibilityRole="button"
            accessibilityLabel="Abrir filtros"
            hitSlop={4}
            style={styles.chip}
          >
            <Text style={styles.chipText}>{`Filtro: ${filterPreset.name}`}</Text>
          </Pressable>
        )}

        <ModeCarousel mode={mode} onModeChange={changeMode} disabled={recording} />

        <ShutterRow left={leftSlot} center={centerSlot} right={rightSlot} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  lensWorking: {
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(0,0,0,0.55)',
  },
  lensCredit: {
    position: 'absolute',
    right: 8,
    bottom: 300,
    fontSize: 10,
    color: 'rgba(255,255,255,0.7)',
  },
  container: {
    flex: 1,
    backgroundColor: colors.preto,
    overflow: 'hidden',
  },
  permissionWrap: {
    alignItems: 'center',
    justifyContent: 'center',
    gap: 16,
    padding: 32,
  },
  permissionText: {
    color: colors.texto2,
    fontSize: 14,
    textAlign: 'center',
    lineHeight: 20,
  },
  permissionButton: {
    height: 44,
    paddingHorizontal: 24,
    backgroundColor: colors.acento,
    alignItems: 'center',
    justifyContent: 'center',
  },
  permissionButtonText: {
    fontSize: 13,
    fontWeight: '600',
    letterSpacing: 1,
    color: '#0D2036',
  },
  preview: {
    ...StyleSheet.absoluteFill,
  },
  meterSlot: {
    position: 'absolute',
    right: 12,
  },
  topRow: {
    position: 'absolute',
    left: 0,
    right: 0,
    alignItems: 'center',
  },
  pill: {
    height: 36,
    paddingHorizontal: 14,
    borderRadius: 18,
    backgroundColor: 'rgba(0,0,0,0.35)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  pillText: {
    color: colors.branco,
    fontSize: 13,
    fontWeight: '600',
  },
  bottom: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    gap: 8,
  },
  chip: {
    alignSelf: 'center',
    height: 36,
    paddingHorizontal: 14,
    borderRadius: 18,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.5)',
    backgroundColor: 'rgba(0,0,0,0.35)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  chipText: {
    color: colors.branco,
    fontSize: 13,
  },
});
