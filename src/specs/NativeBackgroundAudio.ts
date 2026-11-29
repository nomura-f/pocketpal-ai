import type {TurboModule} from 'react-native';
import {Platform, TurboModuleRegistry} from 'react-native';

export interface Spec extends TurboModule {
  activate(): void;
  deactivate(): void;
}

// iOS only: keeps the process alive while the app is in the background by
// looping silent audio (see BackgroundAudioModule). There is no Android
// implementation, so this is null off iOS.
const NativeBackgroundAudio: Spec | null =
  Platform.OS === 'ios'
    ? TurboModuleRegistry.get<Spec>('BackgroundAudioModule')
    : null;

export default NativeBackgroundAudio;
