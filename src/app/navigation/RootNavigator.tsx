import { Suspense, lazy, useEffect, type ComponentType } from 'react';
import { InteractionManager, View } from 'react-native';
import { colors } from '@core/theme';
import {
  createNativeStackNavigator,
  type NativeStackScreenProps,
} from '@react-navigation/native-stack';
import { withScreenBoundary } from './ScreenErrorBoundary';
import LoginScreen from '../screens/LoginScreen';
import SignUpScreen from '../screens/SignUpScreen';
import NewPasswordScreen from '../screens/NewPasswordScreen';
import ProjectsScreen from '../screens/ProjectsScreen';
import ProjectDetailsScreen from '../screens/ProjectDetailsScreen';
import ExploreScreen from '../screens/ExploreScreen';
import CommunityScreen from '../screens/CommunityScreen';
import TutorialsScreen from '../screens/TutorialsScreen';
import PresetsScreen from '../screens/PresetsScreen';
import StorageScreen from '../screens/StorageScreen';
import AccountScreen from '../screens/AccountScreen';
import TransfersScreen from '../screens/TransfersScreen';
import HelpScreen from '../screens/HelpScreen';
import WorkplaceScreen from '../screens/WorkplaceScreen';

export type RootStackParamList = {
  Login: undefined;
  SignUp: undefined;
  NewPassword: undefined;
  Projects: undefined;
  ProjectDetails: { projectId: string };
  Explore: undefined;
  Camera: undefined;
  /** `start`: a collage or panorama opened from Explore, with no photo open yet. */
  PhotoEditor:
    { projectId?: string; start?: 'collage' | 'panorama' | `tutorial:${string}` } | undefined;
  /** RF-003: RAW converter — white balance + tone curve, then hands off to PhotoEditor. */
  RawConverter: {
    sourceUri: string;
    sourceName: string;
    rawFormatLabel: string;
    rawMimeType: string;
  };
  /** `start`: opens with the time-lapse panel, from Explore. */
  VideoEditor: { projectId?: string; start?: 'timelapse' } | undefined;
  Community: undefined;
  Tutorials: undefined;
  Presets: undefined;
  Storage: undefined;
  Account: undefined;
  Transfers: undefined;
  Help: undefined;
  /** US-34. `invite`: the code of a pixelmorph://convite/<code> link being opened. */
  Workplace: { invite?: string } | undefined;
};

const Stack = createNativeStackNavigator<RootStackParamList>();

// Heavy screens (Skia/video/camera) load on demand; the fallback matches the screen
// background so the fade transition never flashes white. They are warmed up in idle time
// (see RootNavigator) so the first tap barely waits.
const loaders = {
  Camera: () => import('../screens/CameraScreen'),
  // The editors are web apps (photo-editor-web/, video-editor-web/) hosted in a WebView.
  PhotoEditor: () => import('../screens/PhotoEditorWebScreen'),
  RawConverter: () => import('../screens/RawConverterScreen'),
  VideoEditor: () => import('../screens/VideoEditorWebScreen'),
};

function lazyScreen<K extends keyof RootStackParamList>(
  load: () => Promise<{ default: ComponentType<NativeStackScreenProps<RootStackParamList, K>> }>
) {
  const Screen = lazy(load);
  return function LazyScreen(props: NativeStackScreenProps<RootStackParamList, K>) {
    return (
      <Suspense fallback={<View style={{ flex: 1, backgroundColor: colors.canvas }} />}>
        <Screen {...props} />
      </Suspense>
    );
  };
}

const CameraScreen = lazyScreen(loaders.Camera);
const PhotoEditorScreen = lazyScreen(loaders.PhotoEditor);
const RawConverterScreen = lazyScreen(loaders.RawConverter);
const VideoEditorScreen = lazyScreen(loaders.VideoEditor);

// Every route renders inside its own error boundary (ScreenErrorBoundary); built once here so
// screens are not re-created on each render of the navigator.
const screens = {
  Login: withScreenBoundary(LoginScreen, 'Login'),
  SignUp: withScreenBoundary(SignUpScreen, 'SignUp'),
  NewPassword: withScreenBoundary(NewPasswordScreen, 'NewPassword'),
  Projects: withScreenBoundary(ProjectsScreen, 'Projects'),
  ProjectDetails: withScreenBoundary(ProjectDetailsScreen, 'ProjectDetails'),
  Explore: withScreenBoundary(ExploreScreen, 'Explore'),
  Camera: withScreenBoundary(CameraScreen, 'Camera'),
  PhotoEditor: withScreenBoundary(PhotoEditorScreen, 'PhotoEditor'),
  RawConverter: withScreenBoundary(RawConverterScreen, 'RawConverter'),
  VideoEditor: withScreenBoundary(VideoEditorScreen, 'VideoEditor'),
  Community: withScreenBoundary(CommunityScreen, 'Community'),
  Tutorials: withScreenBoundary(TutorialsScreen, 'Tutorials'),
  Presets: withScreenBoundary(PresetsScreen, 'Presets'),
  Storage: withScreenBoundary(StorageScreen, 'Storage'),
  Account: withScreenBoundary(AccountScreen, 'Account'),
  Transfers: withScreenBoundary(TransfersScreen, 'Transfers'),
  Help: withScreenBoundary(HelpScreen, 'Help'),
  Workplace: withScreenBoundary(WorkplaceScreen, 'Workplace'),
};

export default function RootNavigator() {
  useEffect(() => {
    const task = InteractionManager.runAfterInteractions(() => {
      Object.values(loaders).forEach((load) => void load().catch(() => {}));
    });
    return () => task.cancel();
  }, []);
  return (
    <Stack.Navigator
      initialRouteName="Projects"
      screenOptions={{
        headerShown: false,
        animation: 'fade',
      }}
    >
      <Stack.Screen name="Login" component={screens.Login} />
      <Stack.Screen name="SignUp" component={screens.SignUp} />
      <Stack.Screen name="NewPassword" component={screens.NewPassword} />
      <Stack.Screen name="Projects" component={screens.Projects} />
      <Stack.Screen name="ProjectDetails" component={screens.ProjectDetails} />
      <Stack.Screen name="Explore" component={screens.Explore} />
      <Stack.Screen name="Camera" component={screens.Camera} />
      <Stack.Screen name="PhotoEditor" component={screens.PhotoEditor} />
      <Stack.Screen name="RawConverter" component={screens.RawConverter} />
      <Stack.Screen name="VideoEditor" component={screens.VideoEditor} />
      <Stack.Screen name="Community" component={screens.Community} />
      <Stack.Screen name="Tutorials" component={screens.Tutorials} />
      <Stack.Screen name="Presets" component={screens.Presets} />
      <Stack.Screen name="Storage" component={screens.Storage} />
      <Stack.Screen name="Account" component={screens.Account} />
      <Stack.Screen name="Transfers" component={screens.Transfers} />
      <Stack.Screen name="Help" component={screens.Help} />
      <Stack.Screen name="Workplace" component={screens.Workplace} />
    </Stack.Navigator>
  );
}
