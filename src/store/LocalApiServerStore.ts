import {AppState, AppStateStatus, Platform} from 'react-native';
import {makeAutoObservable, runInAction} from 'mobx';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {makePersistable} from 'mobx-persist-store';
import * as Keychain from 'react-native-keychain';
import TcpSocket from 'react-native-tcp-socket';

import {LocalCompletionEngine} from '../api/completionEngines';
import {
  ConnectionContext,
  ConnectionSocket,
  handleConnection,
  MAX_ADMITTED_REQUESTS,
  OpenConnection,
} from '../services/localApiServer';
import {isPlusUnlocked} from '../services/plus/gate';
import NativeBackgroundAudio from '../specs/NativeBackgroundAudio';
import NativeHardwareInfo from '../specs/NativeHardwareInfo';
import {modelStore} from './ModelStore';
import {stopQuietly} from '../utils/stopQuietly';
import type {ContextInitParams} from '../utils/types';

const KEYCHAIN_SERVICE = 'local_api_server_key';
const LOOPBACK_HOST = '127.0.0.1';
const ALL_INTERFACES_HOST = '0.0.0.0';

export const DEFAULT_LOCAL_API_PORT = 8080;
export const MIN_LOCAL_API_PORT = 1024;
export const MAX_LOCAL_API_PORT = 65535;

export type LocalApiServerStatus =
  | 'stopped'
  | 'starting'
  | 'running'
  | 'failed';

export type LocalApiServerError =
  | 'port_in_use'
  | 'listen_failed'
  | 'stopped_listening'
  | 'key_unavailable';

type Listener = ReturnType<typeof TcpSocket.createServer>;

type KeyRead = {kind: 'found'; key: string} | {kind: 'none'} | {kind: 'error'};

/**
 * Record of a background CPU switch: the model whose context was
 * re-initialized CPU-only when the app was backgrounded, and the exact
 * context params that were in effect before the switch, kept in memory
 * only (never persisted) so the foreground restore replays them verbatim.
 */
type CpuBackgroundSwitch = {
  modelId: string;
  foregroundParams: ContextInitParams;
};

export const isValidLocalApiPort = (port: number) =>
  Number.isInteger(port) &&
  port >= MIN_LOCAL_API_PORT &&
  port <= MAX_LOCAL_API_PORT;

const toListenError = (error: unknown): LocalApiServerError => {
  const message = error instanceof Error ? error.message : String(error ?? '');
  console.warn('[LocalApiServerStore] listen failed:', message);
  return /EADDRINUSE|address already in use/i.test(message)
    ? 'port_in_use'
    : 'listen_failed';
};

const usableAddress = (address: string | null) => {
  if (address === null || !/^\d{1,3}(\.\d{1,3}){3}$/.test(address)) {
    return undefined;
  }
  const octets = address.split('.').map(Number);
  const [first, second] = octets;
  const unusable =
    octets.some(octet => octet > 255) ||
    first === 0 ||
    first === 127 ||
    (first === 169 && second === 254);
  return unusable ? undefined : address;
};

/**
 * iOS suspends the process shortly after the app enters the background,
 * which kills the listener. The native module loops silent audio under
 * the `audio` background mode so the process (and this server) stays
 * alive. Best effort only: a failure here must never break the server.
 */
const setBackgroundAudioKeepAlive = (on: boolean): void => {
  if (Platform.OS !== 'ios' || !NativeBackgroundAudio) {
    return;
  }
  try {
    if (on) {
      NativeBackgroundAudio.activate();
    } else {
      NativeBackgroundAudio.deactivate();
    }
  } catch (error) {
    console.warn(
      '[LocalApiServerStore] background audio keep-alive failed:',
      error,
    );
  }
};

/**
 * Owns the local API listener. Every `start()` and `stop()` moves the epoch,
 * and a listener event or `start()` continuation from an older epoch changes
 * nothing, so a toggle race or a late native event cannot revive a stopped
 * server.
 */
class LocalApiServerStore {
  enabled = false;
  status: LocalApiServerStatus = 'stopped';
  lastError: LocalApiServerError | undefined = undefined;
  port = DEFAULT_LOCAL_API_PORT;
  lanEnabled = false;
  hasApiKey = false;
  lanAddress: string | undefined = undefined;

  private apiKey: string | undefined = undefined;
  private epoch = 0;
  private wentToBackground = false;
  private cpuBackgroundSwitch: CpuBackgroundSwitch | undefined = undefined;
  private contextSwitchInFlight = false;
  private listener: Listener | undefined = undefined;
  private readonly openConnections = new Set<OpenConnection>();
  private activeRequests = 0;

  constructor() {
    makeAutoObservable<
      LocalApiServerStore,
      | 'apiKey'
      | 'epoch'
      | 'wentToBackground'
      | 'cpuBackgroundSwitch'
      | 'contextSwitchInFlight'
      | 'listener'
      | 'openConnections'
      | 'activeRequests'
    >(this, {
      apiKey: false,
      epoch: false,
      wentToBackground: false,
      cpuBackgroundSwitch: false,
      contextSwitchInFlight: false,
      listener: false,
      openConnections: false,
      activeRequests: false,
    });
    makePersistable(this, {
      name: 'LocalApiServerStore',
      properties: ['port', 'lanEnabled'],
      storage: AsyncStorage,
    });
    this.readApiKey().then(read => {
      if (read.kind !== 'error') {
        runInAction(() => {
          this.hasApiKey = read.kind === 'found';
        });
      }
    });
    AppState.addEventListener('change', this.handleAppStateChange);
  }

  get baseUrl(): string | undefined {
    if (this.status !== 'running') {
      return undefined;
    }
    const host =
      this.lanEnabled && this.lanAddress ? this.lanAddress : LOOPBACK_HOST;
    return `http://${host}:${this.port}/v1`;
  }

  get servedModelId(): string | undefined {
    return modelStore.engine instanceof LocalCompletionEngine
      ? modelStore.activeModelId
      : undefined;
  }

  setEnabled(enabled: boolean): void {
    if (enabled && !isPlusUnlocked()) {
      return;
    }
    this.enabled = enabled;
    if (enabled) {
      this.start();
    } else {
      this.stop();
    }
  }

  setPort(port: number): boolean {
    if (this.status !== 'stopped' || !isValidLocalApiPort(port)) {
      return false;
    }
    this.port = port;
    return true;
  }

  setLanEnabled(lanEnabled: boolean): boolean {
    if (this.status !== 'stopped') {
      return false;
    }
    this.lanEnabled = lanEnabled;
    return true;
  }

  async setApiKey(apiKey: string): Promise<boolean> {
    if (this.status !== 'stopped' || apiKey.length === 0) {
      return false;
    }
    try {
      await Keychain.setGenericPassword('apiKey', apiKey, {
        service: KEYCHAIN_SERVICE,
      });
    } catch {
      console.warn('[LocalApiServerStore] could not save the API key');
      return false;
    }
    runInAction(() => {
      this.hasApiKey = true;
    });
    return true;
  }

  async clearApiKey(): Promise<boolean> {
    if (this.status !== 'stopped') {
      return false;
    }
    try {
      await Keychain.resetGenericPassword({service: KEYCHAIN_SERVICE});
    } catch {
      console.warn('[LocalApiServerStore] could not remove the API key');
      return false;
    }
    runInAction(() => {
      this.hasApiKey = false;
    });
    return true;
  }

  async start(): Promise<void> {
    if (this.status !== 'stopped' && this.status !== 'failed') {
      return;
    }
    this.epoch += 1;
    const epoch = this.epoch;
    this.status = 'starting';
    this.lastError = undefined;

    const keyRead = await this.readApiKey();
    if (epoch !== this.epoch) {
      return;
    }
    if (keyRead.kind === 'error') {
      this.fail(epoch, 'key_unavailable');
      return;
    }
    const apiKey = keyRead.kind === 'found' ? keyRead.key : undefined;
    const lanAddress = this.lanEnabled
      ? await this.readLanAddress()
      : undefined;
    if (epoch !== this.epoch) {
      return;
    }
    runInAction(() => {
      this.apiKey = apiKey;
      this.hasApiKey = apiKey !== undefined;
      this.lanAddress = lanAddress;
      this.listen(epoch);
    });
  }

  stop(): void {
    this.epoch += 1;
    this.status = 'stopped';
    setBackgroundAudioKeepAlive(false);
    this.apiKey = undefined;
    const listener = this.listener;
    this.listener = undefined;
    listener?.close();
    [...this.openConnections].forEach(connection => connection.destroy());
  }

  private listen(epoch: number): void {
    const context = this.connectionContext();
    const listener = TcpSocket.createServer({allowHalfOpen: true}, socket =>
      this.acceptConnection(socket, epoch, context),
    );
    this.listener = listener;

    listener.on('listening', () => {
      if (epoch !== this.epoch) {
        listener.close();
        return;
      }
      runInAction(() => {
        this.status = 'running';
      });
      setBackgroundAudioKeepAlive(true);
    });
    listener.on('error', (error: Error | string) =>
      this.fail(epoch, toListenError(error)),
    );
    listener.on('close', () => {
      if (this.status === 'running') {
        this.fail(epoch, 'stopped_listening');
      }
    });
    try {
      listener.listen({
        port: this.port,
        host: this.lanEnabled ? ALL_INTERFACES_HOST : LOOPBACK_HOST,
      });
    } catch (error) {
      this.fail(epoch, toListenError(error));
    }
  }

  private fail(epoch: number, error: LocalApiServerError): void {
    if (epoch !== this.epoch) {
      return;
    }
    runInAction(() => {
      this.status = 'failed';
      this.lastError = error;
      this.listener = undefined;
      setBackgroundAudioKeepAlive(false);
    });
  }

  private acceptConnection(
    socket: ConnectionSocket,
    epoch: number,
    context: ConnectionContext,
  ): void {
    if (epoch !== this.epoch) {
      socket.destroy();
      return;
    }
    handleConnection(socket, context);
  }

  private connectionContext(): ConnectionContext {
    return {
      openConnections: this.openConnections,
      getApiKey: () => this.apiKey,
      getServedModelId: () => this.servedModelId,
      listenerStartedAt: Math.floor(Date.now() / 1000),
      admit: this.admitRequest,
      release: this.releaseRequest,
    };
  }

  private admitRequest = (): boolean => {
    if (this.activeRequests >= MAX_ADMITTED_REQUESTS) {
      return false;
    }
    this.activeRequests += 1;
    return true;
  };

  private releaseRequest = (): void => {
    this.activeRequests -= 1;
  };

  private async readApiKey(): Promise<KeyRead> {
    try {
      const credentials = await Keychain.getGenericPassword({
        service: KEYCHAIN_SERVICE,
      });
      return credentials
        ? {kind: 'found', key: credentials.password}
        : {kind: 'none'};
    } catch {
      console.warn('[LocalApiServerStore] could not read the API key');
      return {kind: 'error'};
    }
  }

  private async readLanAddress(): Promise<string | undefined> {
    try {
      return usableAddress(await NativeHardwareInfo.getWifiIPv4());
    } catch {
      return undefined;
    }
  }

  private handleAppStateChange = async (state: AppStateStatus) => {
    if (Platform.OS === 'ios' && state === 'background') {
      this.wentToBackground = true;
      this.switchContextToCpuForBackground();
      return;
    }
    if (state !== 'active') {
      return;
    }
    if (Platform.OS === 'ios' && this.wentToBackground) {
      this.wentToBackground = false;
      this.restoreContextAfterBackground();
      if (this.enabled) {
        this.stop();
        this.start();
        return;
      }
    }
    if (
      this.enabled &&
      (this.status === 'stopped' || this.status === 'failed')
    ) {
      this.start();
      return;
    }
    if (this.lanEnabled && this.status === 'running') {
      const lanAddress = await this.readLanAddress();
      runInAction(() => {
        this.lanAddress = lanAddress;
      });
    }
  };

  /**
   * iOS refuses Metal work from a backgrounded app, so a GPU context
   * cannot answer API requests once the app leaves the foreground (the
   * completion dies inside llama.rn). When the server is serving a local
   * GPU context, re-initialize that context CPU-only on backgrounding —
   * the same devices / n_gpu_layers pairing the Settings device picker
   * writes for its CPU option — and remember the foreground params for
   * the restore on return. Every gate is a skip, never a queue: if
   * anything is in flight or another mechanism owns the transition, the
   * context is left exactly as it is.
   */
  private switchContextToCpuForBackground = async (): Promise<void> => {
    if (this.cpuBackgroundSwitch || this.contextSwitchInFlight) {
      return;
    }
    // The server must be the reason to keep the context alive at all.
    if (this.status !== 'running' || this.activeRequests > 0) {
      return;
    }
    // Auto-release owns the background transition when it is enabled.
    if (modelStore.isAutoReleaseEnabled) {
      return;
    }
    // Never interrupt a generation or race a load already under way.
    if (
      modelStore.isGenerationBusy ||
      modelStore.isContextLoading ||
      modelStore.benchmarkActive
    ) {
      return;
    }
    const model = modelStore.activeModel;
    const foregroundParams = modelStore.activeContextSettings;
    if (!model || !foregroundParams || !modelStore.context) {
      return;
    }
    // Local models only: a remote engine has no native context to switch.
    if (!(modelStore.engine instanceof LocalCompletionEngine)) {
      return;
    }
    if ((foregroundParams.n_gpu_layers ?? 0) <= 0) {
      return;
    }
    // Multimodal contexts stay untouched: re-initializing one can raise
    // the memory/capability alert, which nobody can answer in the
    // background, and its vision path has its own GPU switch.
    if (modelStore.isMultimodalActive) {
      return;
    }
    if (model.supportsMultimodal && model.defaultProjectionModel) {
      const projection = modelStore.models.find(
        m => m.id === model.defaultProjectionModel,
      );
      if (projection?.isDownloaded) {
        return;
      }
    }

    const cpuParams: ContextInitParams = {
      ...foregroundParams,
      devices: ['CPU'],
      n_gpu_layers: 0,
      spec_draft_n_gpu_layers: 0,
    };

    this.contextSwitchInFlight = true;
    try {
      console.log(
        '[LocalApiServerStore] Switching context to CPU for background serving',
      );
      const switched = await modelStore.reinitializeContextWithParams(
        model,
        cpuParams,
      );
      if (!switched) {
        console.warn(
          '[LocalApiServerStore] Background CPU switch failed; context left as-is',
        );
        return;
      }
      this.cpuBackgroundSwitch = {
        modelId: model.id,
        foregroundParams: {
          ...foregroundParams,
          devices: foregroundParams.devices?.slice(),
        },
      };
      // Warm the fresh CPU context so the first background request does
      // not pay its cold-start cost. Skipped when the app already came
      // back to the foreground: the restore below re-initializes again
      // and warms that context instead.
      if (modelStore.appState !== 'active') {
        this.warmUpContext();
      }
    } catch (error) {
      console.warn(
        '[LocalApiServerStore] Background CPU switch failed:',
        error,
      );
    } finally {
      this.contextSwitchInFlight = false;
    }
    // The app may have been foregrounded again while the switch ran;
    // converge instead of leaving a CPU context in the foreground.
    if (modelStore.appState === 'active') {
      this.restoreContextAfterBackground();
    }
  };

  /**
   * Undo a background CPU switch: re-initialize the same model with the
   * exact params saved when the app was backgrounded. The saved record
   * is dropped when the model was unloaded or changed meanwhile, and is
   * kept when a generation is still in flight so a later foregrounding
   * can retry — a restore never aborts a completion.
   */
  private restoreContextAfterBackground = async (): Promise<void> => {
    const pending = this.cpuBackgroundSwitch;
    if (!pending || this.contextSwitchInFlight) {
      return;
    }
    this.contextSwitchInFlight = true;
    try {
      // A generation may still be running on the CPU context (an API
      // request that outlived the backgrounding). Wait for it, bounded,
      // rather than aborting it; if the app leaves again meanwhile, the
      // record stays and the next foregrounding retries.
      let waitedMs = 0;
      while (modelStore.isGenerationBusy && waitedMs < 30000) {
        if (modelStore.appState === 'background') {
          return;
        }
        await new Promise(resolve => setTimeout(resolve, 2000));
        waitedMs += 2000;
      }
      if (modelStore.isGenerationBusy || modelStore.isContextLoading) {
        console.log(
          '[LocalApiServerStore] GPU context restore deferred: generation or load in flight',
        );
        return;
      }
      const model = modelStore.activeModel;
      if (!model || model.id !== pending.modelId || !modelStore.context) {
        console.log(
          '[LocalApiServerStore] Background CPU switch: model changed or unloaded; dropping restore',
        );
        this.cpuBackgroundSwitch = undefined;
        return;
      }
      if ((modelStore.activeContextSettings?.n_gpu_layers ?? 0) > 0) {
        // Already back on GPU params, e.g. the user reloaded manually.
        this.cpuBackgroundSwitch = undefined;
        return;
      }
      console.log(
        '[LocalApiServerStore] Restoring GPU context after background CPU switch',
      );
      const restored = await modelStore.reinitializeContextWithParams(
        model,
        pending.foregroundParams,
      );
      this.cpuBackgroundSwitch = undefined;
      if (!restored) {
        console.warn('[LocalApiServerStore] GPU context restore failed');
      }
      // Warm the restored GPU context so the first foreground request
      // does not pay its cold-start cost (a 118 s first completion was
      // measured after a restore). Foreground only: a warm-up on a GPU
      // context must never submit Metal work from the background.
      if (restored && modelStore.appState === 'active') {
        this.warmUpContext();
      }
    } catch (error) {
      console.warn('[LocalApiServerStore] GPU context restore failed:', error);
    } finally {
      this.contextSwitchInFlight = false;
    }
    // The app may have been backgrounded again while the restore ran;
    // converge instead of leaving a GPU context in the background.
    if (!this.cpuBackgroundSwitch && modelStore.appState === 'background') {
      this.switchContextToCpuForBackground();
    }
  };

  /**
   * Run one throwaway 1-token completion on a context that was just
   * re-initialized by the background CPU switch or the foreground GPU
   * restore, so the first real request does not pay the cold-start cost
   * (Metal shader compilation and friends — a 118 s first completion
   * was measured after a restore). Same generation path as the API
   * server's chat completion: a GenerationSlot lease plus the engine's
   * completion call, with the result discarded.
   *
   * Fire-and-forget and fully self-contained: it never waits for the
   * generation slot (a busy slot means a real generation is already
   * warming the context), runs only while the server is running, and
   * swallows every failure, so it can never disturb the AppState
   * handler or the switch/restore that triggered it.
   */
  private warmUpContext = async (): Promise<void> => {
    try {
      if (this.status !== 'running') {
        return;
      }
      const lease = modelStore.tryAcquireGeneration();
      if (!lease) {
        return;
      }
      if (!(lease.engine instanceof LocalCompletionEngine)) {
        lease.end();
        return;
      }
      const onAbort = () => stopQuietly(() => lease.engine.stopCompletion());
      try {
        lease.signal.addEventListener('abort', onAbort, {once: true});
        await lease.engine.completion({
          messages: [{role: 'user', content: '1'}],
          n_predict: 1,
          enable_thinking: false,
        });
      } catch (error) {
        console.warn('[LocalApiServerStore] Context warm-up failed:', error);
      } finally {
        lease.signal.removeEventListener('abort', onAbort);
        lease.end();
      }
    } catch (error) {
      console.warn('[LocalApiServerStore] Context warm-up failed:', error);
    }
  };
}

export const localApiServerStore = new LocalApiServerStore();
