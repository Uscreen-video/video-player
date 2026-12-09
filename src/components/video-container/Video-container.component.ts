import { connect, createCommand, dispatch, listen, Types } from "../../state";
import { CommandParams } from "../../state/events";
import { State } from "../../types";
import { unsafeCSS, LitElement, html } from "lit";
import {
  customElement,
  eventOptions,
  queryAssignedElements,
  property,
} from "lit/decorators.js";
import styles from "./Video-container.styles.css?inline";
import type Hls from "hls.js";
import { getBufferedEnd } from "../../helpers/buffer";
import { connectMuxData } from "../../helpers/mux";
import {
  drmErrorToPlayerError,
  initFairPlayDRM,
  keySystemErrorToPlayerError,
  LicenseExchange,
  widevineCdmVersion,
} from "../../helpers/drm";
import { initWebkitFairPlayDRM } from "../../helpers/webkit-drm";
import { createProvider, StorageProvider } from "../../helpers/storage";
import { qualityBadge } from "../../helpers/quality";
import { MuxParams, DRMOptions, KeySystems } from "../../types";
import { when } from "lit/directives/when.js";
import "../buttons/Play";
import { subtitlesController, SubtitlesController } from "./subtitles";
import { sourcesController, SourcesController } from "./sources";
import { audiosController } from "./audios";
import type { AudiosController } from "./audios/types";
import { device, INIT_NATIVE_HLS_RE } from "../../helpers/device";
import { MEDIA_CHANGE_EVENT, MediaChangeDetail, VideoMedia } from "../video-media";

// In Safari on live streams video.duration = Infinity
const getVideoDuration = (video: HTMLVideoElement): number => {
  if (video.duration && video.duration !== Infinity) {
    return video.duration;
  }
  if (video.seekable.length > 0) {
    return video.seekable.end(0);
  }
  return Infinity;
};

/**
 * @slot - Video-container main content
 * */
@customElement("video-container")
export class VideoContainer extends LitElement {
  static styles = unsafeCSS(styles);
  public command = createCommand(this);
  private subtitles: SubtitlesController;
  private sources: SourcesController;
  private audios: AudiosController;

  hls: Hls;
  initTime: number;

  /**
   * The video `setup()` last ran against. A slot that loses its video reports
   * nothing — `<video-media>` emits its change event after it has left the
   * page, where it reaches no ancestor — so this is what tells a slot that
   * never had a video apart from one whose video has just gone
   */
  private attached?: HTMLVideoElement;

  /**
   * Bumped by every setup and teardown. `initHls()` waits twice before it is
   * done, and the video it started for can be replaced or removed in between
   */
  private generation = 0;

  @queryAssignedElements({ flatten: true })
  slotted: HTMLElement[];

  get media(): VideoMedia | undefined {
    return this.slotted.find(
      (element): element is VideoMedia => element instanceof VideoMedia,
    );
  }

  get videos(): HTMLVideoElement[] {
    return this.slotted.flatMap((element) => {
      if (element instanceof HTMLVideoElement) return [element];
      if (element instanceof VideoMedia && element.video)
        return [element.video];
      return [];
    });
  }

  @connect("poster")
  poster: string;

  @connect("title")
  title: string;

  @connect("played")
  played: boolean;

  @connect("canPlay")
  canPlay: boolean;

  @connect("muxData")
  muxData: MuxParams;

  @connect("castActivated")
  castActivated: string;

  @connect("isSourceSupported")
  isSourceSupported: false;

  @connect("live")
  live: boolean;

  @connect("drmOptions")
  drmOptions?: DRMOptions;

  /**
   * A unique identifier used for storing and retrieving user preferences related to video playback.
   * These preferences include volume level, selected quality level, active text track, playback rate, and mute status.
   * When provided, these preferences are stored in the browser's local storage to maintain user settings across sessions.
   */
  @property({ type: String, attribute: "storage-key" })
  storageKey: string;

  _storageProvider: StorageProvider;
  connectedCallback() {
    super.connectedCallback();
    this._storageProvider = createProvider(this.storageKey);
  }

  @listen(Types.Command.play, { canPlay: true, castActivated: false })
  async play() {
    try {
      await this.videos[0].play();
    } catch (e) {
      if (e.toString().includes("source")) {
        this.command(Types.Command.initCustomHLS);
      }
      dispatch(this, Types.Action.update, { isPlaying: false, played: false });
      throw e;
    }
  }

  /**
   * The video whose autoplay request is still waiting — what the browser's own
   * autoplaying flag held, kept per video so that a request belonging to a
   * video that has since been replaced cannot start the one that took its
   * place. Cleared by the first pause, so a viewer who pauses before playback
   * has begun is not overruled
   */
  private autoplayPending?: HTMLVideoElement;

  /** Videos whose autoplay request has already been armed */
  private autoplaySeen = new WeakSet<HTMLVideoElement>();

  /**
   * The `autoplay` attribute cannot stay in the markup: `cloneNode` copies
   * attributes but not playback state, so a copy of the page starts the stream
   * by itself, from the beginning, and WebKit plays such a copy even though it
   * is in no document — with sound nothing on the page can reach (CAT-2179).
   * Turbo takes a copy on every visit and on every frame render, and asks no
   * one first.
   *
   * The request is kept as `data-autoplay`, which the browser ignores and only
   * this player reads: `setup()` runs again on every `slotchange`, and a copy
   * restored into the page has to be able to ask again.
   */
  private recordAutoplay(video: HTMLVideoElement) {
    // A request left over from the video this one replaces is not this video's
    // to honour
    if (this.autoplayPending !== video) this.autoplayPending = undefined;

    const requested =
      video.hasAttribute("autoplay") || video.hasAttribute("data-autoplay");
    if (!requested) return false;

    video.removeAttribute("autoplay");
    video.setAttribute("data-autoplay", "");

    // Armed once per video: a later `setup()` must not restart playback the
    // viewer has already stopped
    if (!this.autoplaySeen.has(video)) {
      this.autoplaySeen.add(video);
      this.autoplayPending = video;
    }

    return true;
  }

  /** Takes the place of the attribute, once the engine has a source to play */
  private startAutoplay() {
    if (!this.autoplayPending || this.autoplayPending !== this.videos[0]) return;
    this.autoplayPending = undefined;

    // `play()`, not a wait for `canplay`: under `preload="none"` nothing loads
    // until something asks to play, which is exactly what the attribute did.
    // The method rather than `Command.play`, because the command waits on
    // `canPlay`, which iOS only sets once the engine reports back. A refusal —
    // an unmuted autoplay without interaction — is what the attribute would
    // have run into too
    this.play().catch(() => undefined);
  }

  @listen(Types.Command.pause)
  pause() {
    // A pause before playback has begun cancels it: the video is paused
    // already, so no `pause` event follows to do it
    this.autoplayPending = undefined;
    return this.videos[0].pause();
  }

  @listen(Types.Command.togglePlay, { castActivated: false })
  togglePlay() {
    return this.videos[0].paused ? this.play() : this.pause();
  }

  @listen(Types.Command.seek, { canPlay: true })
  seek({ time }: { time: number }) {
    const [video] = this.videos;
    video.currentTime = time;
    if (video.paused && !this.castActivated) this.play();
    dispatch(this, Types.Action.live, {
      live: false,
    });
  }

  @listen(Types.Command.forward)
  forward() {
    this.seek({
      time: Math.min(
        this.videos[0].currentTime + 10,
        getVideoDuration(this.videos[0]),
      ),
    });
  }

  @listen(Types.Command.backward)
  backward() {
    this.seek({
      time: Math.max(this.videos[0].currentTime - 10, 0),
    });
  }

  @listen(Types.Command.mute)
  mute() {
    this.videos[0].muted = true;
  }

  @listen(Types.Command.toggleMuted)
  toggleMuted() {
    this.videos[0].muted ? this.unmute() : this.mute();
  }

  @listen(Types.Command.init, {
    isAutoplay: true,
    isMuted: true,
    isInteracted: true,
  })
  @listen(Types.Command.unmute)
  unmute() {
    this.videos[0].muted = false;
  }

  @listen(Types.Command.setVolume)
  setVolume({ volume }: { volume: number }) {
    this.videos[0].muted = false;
    this.videos[0].volume = Math.min(1, Math.max(0, volume));
  }

  @listen(Types.Command.increaseVolume)
  increaseVolume() {
    this.setVolume({
      volume: this.videos[0].volume + 0.1,
    });
  }

  @listen(Types.Command.decreaseVolume)
  decreaseVolume() {
    this.setVolume({
      volume: this.videos[0].volume - 0.1,
    });
  }

  @listen(Types.Command.live, { canPlay: true, initialized: true })
  enableLiveMode() {
    dispatch(this, Types.Action.live, { live: true });
    if (this.played) {
      window.requestAnimationFrame(() => {
        const seekable = this.videos[0].seekable;
        const end = seekable?.length ? seekable.end(0) - 1 : 999999;
        this.videos[0].currentTime = end;
        this.play();
      });
    }
  }

  @listen(Types.Command.enableTextTrack)
  enableTextTrack({ trackId }: { trackId: string }) {
    dispatch(this, Types.Action.selectTextTrack, {
      activeTextTrackId: trackId,
    });
    this.subtitles.enableTextTrack(trackId);
  }

  @listen(Types.Command.enableAudioTrack)
  enableAudioTrack({ trackId }: { trackId: string }) {
    this.audios.enableAudioTrack(trackId);
  }

  @listen(Types.Command.setPlaybackRate, { canPlay: true })
  setPlaybackRate({ playbackRate }: { playbackRate: number }) {
    this.videos[0].playbackRate = this.videos[0].defaultPlaybackRate =
      playbackRate;
  }

  @listen(Types.Command.requestAirplay)
  requestAirplay() {
    (this.videos[0] as any).webkitShowPlaybackTargetPicker();
  }

  @listen(Types.Command.setQualityLevel, { customHLS: true })
  setHLSQualityLevel({ level }: { level: number }) {
    const qualityLevelIdx = this.hls.levels.findIndex(
      ({ height }) => height === level,
    );
    this.hls.nextLevel = qualityLevelIdx;
    // We need to update state here as well, as HLS.Events.LEVEL_SWITCHED sometimes not triggered
    dispatch(this, Types.Action.setQualityLevel, {
      activeQualityLevel: qualityLevelIdx === -1 ? -1 : level,
    });
  }

  @listen(Types.Command.togglePip)
  togglePip() {
    if (!document.pictureInPictureElement) {
      this.videos[0].requestPictureInPicture();
    } else {
      document.exitPictureInPicture();
    }
  }

  @listen(Types.Command.init, { isSourceSupported: true })
  async initNative() {
    if (this.muxData) {
      connectMuxData(this.videos[0], {
        ...this.muxData,
        player_init_time: this.initTime,
      });
    }

    this.initDRM();

    // Init source after the video events are set
    this.sources.enableSource();
    this.sources.attachNative();

    this.startAutoplay();
  }

  private useWebkitFairplay = false;
  private teardownFairPlayDRM?: () => void;

  /**
   * Stays synchronous on purpose. A pending `Command.init` is released in the
   * same task as a fresh one, so an await between the teardown and the
   * assignment would let both initialisations attach a key handler and leave
   * only the last teardown reachable
   */
  private initDRM() {
    const fairplay = this.drmOptions?.[KeySystems.fps];
    if (!fairplay) return;

    // `Command.init` is re-dispatched on every `slotchange`, so a source swap
    // would otherwise stack a second key handler on the same video element
    this.teardownDRM();

    try {
      this.teardownFairPlayDRM = this.useWebkitFairplay
        ? initWebkitFairPlayDRM(this.videos[0], fairplay, this.handleDRMError)
        : initFairPlayDRM(
            this.videos[0],
            fairplay,
            this.handleDRMError,
            this.fallbackToWebkitFairplay,
          );
    } catch (e) {
      this.handleDRMError(e);
    }
  }

  private teardownDRM() {
    this.teardownFairPlayDRM?.();
    this.teardownFairPlayDRM = undefined;
  }

  private fallbackToWebkitFairplay = async () => {
    const [video] = this.videos;
    const wasPlaying = !video.paused;

    this.teardownDRM();

    try {
      await video.setMediaKeys(null);
    } catch {
      // Safari refuses to detach on some builds, the reload below is what
      // actually hands the element to the WebKit path
    }

    // The video can leave the page while the key session is being detached
    if (this.videos[0] !== video) return;

    this.useWebkitFairplay = true;
    this.initDRM();
    this.reload();

    if (wasPlaying) {
      video.addEventListener(
        "loadedmetadata",
        () => this.command(Types.Command.play),
        { once: true },
      );
    }
  };

  handleDRMError = (error: unknown) => {
    this.command(Types.Command.error, drmErrorToPlayerError(error));
  };

  /** Reset with every HLS instance, so an error never reports an earlier session */
  licenseExchange: LicenseExchange = {};

  // hls.js calls the hook again if it throws, so nothing in here may. It never
  // opens the request either: hls.js does that once the hook returns
  recordLicenseExchange = (
    xhr: XMLHttpRequest,
    _url: string,
    keyContext: { keySystem: string },
    licenseChallenge: Uint8Array,
  ) => {
    try {
      this.licenseExchange.keySystem = keyContext.keySystem;
      if (keyContext.keySystem === KeySystems.widevine) {
        // Renewal challenges do not always carry the build, and the CDM
        // cannot change within one session, so the first reading stands
        this.licenseExchange.cdmVersion =
          widevineCdmVersion(licenseChallenge) ??
          this.licenseExchange.cdmVersion;
      }
      xhr.addEventListener("loadend", () => {
        this.licenseExchange.status = xhr.status;
      });
    } catch {
      return;
    }
  };

  @listen(Types.Command.reload)
  reload() {
    const [video] = this.videos;
    const { currentTime } = video;

    // Reloading replays the source from the start, live streams excluded since
    // they are expected to resume at the edge
    if (currentTime && !this.live) {
      video.addEventListener(
        "loadedmetadata",
        () => {
          video.currentTime = currentTime;
        },
        { once: true },
      );
    }

    if (this.isSourceSupported) {
      // A reload replays the source, and with it the `encrypted` event
      this.sources.reloadNative();
    } else {
      this.command(Types.Command.initCustomHLS);
    }
  }

  @listen(Types.Command.initCustomHLS)
  @listen(Types.Command.init, { isSourceSupported: false })
  async initHls() {
    const [video] = this.videos;
    if (!video) return;
    const generation = this.generation;

    const HLS = (await import("hls.js")).default;

    // The import is a task of its own, and the player can be removed — or the
    // video replaced — while it runs. An engine built here would attach to a
    // video nothing owns any more, and nothing would ever destroy it
    if (!HLS.isSupported() || !this.isCurrentMedia(generation, video)) return;

    this.hls?.destroy();
    this.licenseExchange = {};

    const hls = (this.hls = new HLS({
      // Without this, automatic selection climbs the whole ladder whenever
      // bandwidth allows — a 4K rendition pulled into a 400px window. Capping
      // keys off the element's size in device pixels, and constrains automatic
      // selection only: a rendition picked by hand still overrides it.
      capLevelToPlayerSize: true,
      maxMaxBufferLength: 30,
      enableWorker: true,
      initialLiveManifestSize: 2,
      liveSyncDurationCount: 5,
      fragLoadingMaxRetry: 10,
      manifestLoadingMaxRetry: 2,
      levelLoadingMaxRetry: 4,
      backBufferLength: navigator.userAgent.match(/Android/i) ? 0 : 30,
      liveDurationInfinity: true,
      emeEnabled: !!this.drmOptions,
      licenseXhrSetup: this.recordLicenseExchange,
      drmSystems: this.drmOptions
        ? {
            "com.apple.fps": {
              licenseUrl: this.drmOptions[KeySystems.fps]?.licenseUrl,
              serverCertificateUrl:
                this.drmOptions[KeySystems.fps]?.certificateUrl,
            },
            "com.widevine.alpha": {
              licenseUrl: this.drmOptions[KeySystems.widevine]?.licenseUrl,
            },
            "com.microsoft.playready": {
              licenseUrl: this.drmOptions[KeySystems.playready]?.licenseUrl,
            },
          }
        : {},
    }));

    if (this.muxData)
      await connectMuxData(
        video,
        { ...this.muxData, player_init_time: this.initTime },
        { Hls: HLS, hlsjs: hls },
      );

    // A teardown during that wait has already cleared `this.hls`, and every
    // registration below would throw on it
    if (!this.isCurrentMedia(generation, video)) {
      hls.destroy();
      if (this.hls === hls) this.hls = undefined;
      // The teardown ran before this monitor existed, so it is this run's to
      // remove — otherwise it keeps reporting on a video nothing owns
      (video as { mux?: { destroy?: () => void } }).mux?.destroy?.();
      return;
    }

    hls.on(HLS.Events.LEVEL_LOADED, () => {
      dispatch(this, Types.Action.canPlay);
    });

    hls.on(HLS.Events.ERROR, (_, error) => {
      if (!error.fatal) return;

      if (error.type === HLS.ErrorTypes.KEY_SYSTEM_ERROR) {
        this.command(
          Types.Command.error,
          keySystemErrorToPlayerError(error, this.licenseExchange),
        );
      } else if (error.type === HLS.ErrorTypes.NETWORK_ERROR) {
        this.command(Types.Command.error, {
          code: MediaError.MEDIA_ERR_NETWORK,
        });
      }
    });

    // LEVEL_SWITCHED, not LEVEL_UPDATED: the latter fires when a rendition
    // playlist is loaded or refreshed, and a VOD playlist loads once and never
    // refreshes, so it goes stale as soon as a level is replayed from cache.
    hls.on(
      HLS.Events.LEVEL_SWITCHED,
      (_: unknown, { level }: { level: number }) => {
        // Only reflects what is playing — the user's selection lives in
        // `activeQualityLevel` and must not be overwritten by ABR switches,
        // otherwise picking "Auto" appears to select a concrete level.
        // Dispatched as a plain update rather than setQualityLevel, which is
        // reserved for a deliberate change and is reported as one downstream.
        dispatch(this, Types.Action.update, {
          currentQualityLevel: hls.levels[level]?.height || -1,
        });
      },
    );

    hls.on(
      HLS.Events.MANIFEST_PARSED,
      (_: unknown, { levels }: { levels: unknown[] }) => {
        // Attaching only once the renditions are known is what makes automatic
        // selection respect the player size: hls.js measures the element when
        // media is attached, and skips it when no rendition is loaded yet.
        hls.attachMedia(video);

        this.startAutoplay();

        dispatch(this, Types.Action.setLevels, {
          qualityLevels: (levels as { width?: number; height?: number }[])
            // A rendition without RESOLUTION cannot be labelled or selected by
            // height, so it is left out of the menu rather than shown as "autop"
            .filter((level) => level.height > 0)
            .map((level) => ({
              name: String(level.height),
              height: level.height,
              badge: qualityBadge(level.width, level.height),
            })),
        });
        const { activeQualityLevel } = this._storageProvider.get();
        if (activeQualityLevel >= 0) {
          const qualityLevelIdx = levels.findIndex(
            ({ height }) => height === activeQualityLevel,
          );
          if (qualityLevelIdx >= 0) {
            hls.nextLevel = qualityLevelIdx;
            dispatch(this, Types.Action.setQualityLevel, {
              activeQualityLevel,
            });
          }
        }

        this.subtitles = subtitlesController(
          this,
          video,
          hls,
          this._storageProvider.get().activeTextTrackId,
        );

        window.requestAnimationFrame(() => {
          if (!this.isCurrentMedia(generation, video)) return;
          this.audios = audiosController(
            this,
            video,
            hls,
            this._storageProvider.get().activeAudioTrackId,
          );
        });
      },
    );

    this.sources.enableSource();
    hls.loadSource(this.sources.getSrc());

    dispatch(this, Types.Action.update, { customHLS: true });
  }

  private isCurrentMedia(generation: number, video: HTMLVideoElement) {
    return this.generation === generation && this.videos[0] === video;
  }

  @eventOptions({ capture: true })
  handleVideoEvent(e: Event & { target: HTMLVideoElement }) {
    const type = e.type;
    const video = this.videos[0];
    if (!video) return;

    switch (type) {
      case "play":
        dispatch(this, Types.Action.play);
        break;
      case "pause":
        this.autoplayPending = undefined;
        dispatch(this, Types.Action.pause);
        break;
      case "timeupdate":
        dispatch(this, Types.Action.updateTime, {
          currentTime: video.currentTime,
          duration: getVideoDuration(video), // Required for New android devices
        });
        break;
      case "volumechange":
        dispatch(this, Types.Action.volumeChange, {
          volume: video.volume,
          isMuted: video.muted,
        });
        break;
      case "loadeddata":
        dispatch(this, Types.Action.updateDuration, {
          initialized: true,
          duration: getVideoDuration(video),
        });
        break;
      case "ratechange":
        dispatch(this, Types.Action.setPlaybackRate, {
          playbackRate: video.playbackRate,
        });
        break;
      case "progress":
        dispatch(this, Types.Action.setBuffer, {
          buffered: getBufferedEnd(video),
        });
        break;
      case "webkitplaybacktargetavailabilitychanged":
        dispatch(this, Types.Action.updateAirplayStatus, {
          airplayAvailable: (e as any).availability === "available",
        });
        break;
      case "webkitcurrentplaybacktargetiswirelesschanged":
        if (!video.webkitCurrentPlaybackTargetIsWireless) {
          this.useWebkitFairplay = false;
        }
        dispatch(this, Types.Action.toggleAirplay);
        break;
      case "enterpictureinpicture":
        dispatch(this, Types.Action.togglePip, { pipActivated: true });
        break;
      case "leavepictureinpicture":
        dispatch(this, Types.Action.togglePip, { pipActivated: false });
        break;
      case "loadedmetadata":
        dispatch(this, Types.Action.canPlay);
        const duration = getVideoDuration(video);
        if (duration && duration !== Infinity) {
          dispatch(this, Types.Action.updateDuration, {
            initialized: true,
            duration,
          });
        }
        break;
      case "error":
        if (!this.isSourceSupported) return;
        this.command(Types.Command.error, {
          // WebKit fires `error` with no `MediaError` attached, and a connection
          // failure is the only kind the player can recover from
          code: video.error?.code ?? MediaError.MEDIA_ERR_NETWORK,
          message: video.error?.message,
        });
        break;
    }
  }

  @eventOptions({ capture: true })
  handleClick() {
    this.command(Types.Command.togglePlay);
  }

  @listen(Types.Command.setVolume)
  @listen(Types.Command.setQualityLevel)
  @listen(Types.Command.mute)
  @listen(Types.Command.unmute)
  @listen(Types.Command.toggleMuted)
  @listen(Types.Command.setPlaybackRate)
  @listen(Types.Command.enableTextTrack)
  @listen(Types.Command.enableAudioTrack)
  _syncStateWithStorage(params: CommandParams, _: any, command: Types.Command) {
    if (!this.storageKey) return;

    let key: keyof State;
    let value: unknown;

    switch (command) {
      case Types.Command.setVolume:
        key = "volume";
        value = +params.volume;
        break;
      case Types.Command.setQualityLevel:
        key = "activeQualityLevel";
        value = +params.level;
        break;
      case Types.Command.toggleMuted:
      case Types.Command.mute:
      case Types.Command.unmute:
        key = "isMuted";
        value = this.videos[0].muted;
        break;
      case Types.Command.setPlaybackRate:
        key = "playbackRate";
        value = +params.playbackRate;
        break;
      case Types.Command.enableTextTrack:
        key = "activeTextTrackId";
        value = params.trackId;
        break;
      case Types.Command.enableAudioTrack:
        key = "activeAudioTrackId";
        value = params.trackId;
        break;
    }
    const currentVal = this._storageProvider.get();
    this._storageProvider.set({ ...currentVal, [key]: value });
  }

  handleMediaChange(e: CustomEvent<MediaChangeDetail>) {
    if (e.detail.video) return this.setup();

    this.teardownMedia(e.detail.previous);
  }

  /**
   * The slot is the only report of a `<video-media>` leaving the page, and of
   * a plain `<video>` being swapped for another, so the engine is torn down
   * from here as well
   */
  handleSlotChange() {
    const [video] = this.videos;
    if (video === this.attached) return;

    const previous = this.attached;
    if (previous) {
      this.teardownMedia(previous);
      this.reportMediaChange({ video: null, previous });
    }
    if (video) {
      this.setup();
      this.reportMediaChange({ video });
    }
  }

  /**
   * `<video-media>` reports its own removal from outside the page, where the
   * event reaches no ancestor, and a plain `<video>` swapped for another
   * reports nothing at all. Either way `<video-player>` still has to hear it:
   * the fullscreen controller holds on to the video it was handed
   */
  private reportMediaChange(detail: MediaChangeDetail) {
    this.dispatchEvent(
      new CustomEvent<MediaChangeDetail>(MEDIA_CHANGE_EVENT, {
        bubbles: true,
        composed: true,
        detail,
      }),
    );
  }

  private teardownMedia(previous?: HTMLVideoElement) {
    this.generation++;
    this.attached = undefined;

    this.hls?.destroy();
    this.hls = undefined;
    this.teardownDRM();
    (previous as { mux?: { destroy?: () => void } })?.mux?.destroy?.();
    dispatch(this, Types.Action.update, {
      customHLS: false,
      // A fresh video has no metadata yet, and readiness cannot be inherited:
      // on iOS `canPlay` gates play, seek and setPlaybackRate, so a stale
      // `true` lets them run against a video that cannot answer them
      canPlay: !device.isIos,
      initialized: false,
    });
    dispatch(this, Types.Action.pause);
  }

  setup() {
    if (!this.videos[0]) return;

    this.attached = this.videos[0];
    this.generation++;

    // active quality level will be initialized in HLS callback
    const { activeQualityLevel, ...savedSettings } =
      this._storageProvider.get();

    if (typeof savedSettings.isMuted === "boolean") {
      this.videos[0].muted = savedSettings.isMuted;
    }

    if (typeof savedSettings.volume === "number") {
      this.videos[0].volume = savedSettings.volume;
    }

    this.sources = sourcesController(this.videos[0], this.media);

    const isSourceSupported = !INIT_NATIVE_HLS_RE.test(navigator.userAgent)
      ? false
      : this.sources.isSourceSupported();
    if (isSourceSupported) {
      this.subtitles = subtitlesController(
        this,
        this.videos[0],
        this.hls,
        savedSettings.activeTextTrackId,
      );
      this.audios = audiosController(
        this,
        this.videos[0],
        this.hls,
        savedSettings.activeAudioTrackId,
      );
    }

    const [video] = this.videos;
    const { muted, poster, volume, currentTime, playbackRate, title } = video;
    const autoplay = this.recordAutoplay(video);

    this.initTime = Date.now();

    dispatch(this, Types.Action.init, {
      poster,
      duration: getVideoDuration(this.videos[0]),
      currentTime,
      volume,
      title,
      sources: this.sources.allSources(),
      src: this.sources.getSrc(),
      isAutoplay: autoplay,
      isMuted: muted,
      playbackRate,
      isSourceSupported,
      ...savedSettings,
    });

    this.command(Types.Command.setPlaybackRate, {
      playbackRate:
        typeof savedSettings.playbackRate === "number"
          ? savedSettings.playbackRate
          : playbackRate,
    });

    if (this.sources.isLazy()) return;

    this.command(Types.Command.init);
  }

  _boundingRect: DOMRect;
  get boundingRect(): DOMRect {
    this._boundingRect = this._boundingRect || this.getBoundingClientRect();
    return this._boundingRect;
  }

  _videoRect: DOMRect;
  handleDblClick(e: PointerEvent) {
    const { x, width } = this.boundingRect;
    const xPercentage = ((e.clientX - x) / width) * 100;
    if (xPercentage < 33) {
      this.command(Types.Command.backward);
    }
    if (xPercentage > 66) {
      this.command(Types.Command.forward);
    }
  }

  render() {
    return html`
      <slot
        @slotchange=${this.handleSlotChange}
        @video-media-change=${this.handleMediaChange}
        @play=${this.handleVideoEvent}
        @pause=${this.handleVideoEvent}
        @timeupdate=${this.handleVideoEvent}
        @loadeddata=${this.handleVideoEvent}
        @loadedmetadata=${this.handleVideoEvent}
        @ratechange=${this.handleVideoEvent}
        @volumechange=${this.handleVideoEvent}
        @error=${this.handleVideoEvent}
        @abort=${this.handleVideoEvent}
        @enterpictureinpicture=${this.handleVideoEvent}
        @leavepictureinpicture=${this.handleVideoEvent}
        @progress=${this.handleVideoEvent}
        @click=${this.handleClick}
        @dblclick=${this.handleDblClick}
        @webkitcurrentplaybacktargetiswirelesschanged=${this.handleVideoEvent}
        @webkitplaybacktargetavailabilitychanged=${this.handleVideoEvent}
      ></slot>
      ${when(
        this.poster && !this.played,
        () => html`
          <img
            src=${this.poster}
            alt=${this.title}
            @click=${this.handleClick}
          />
        `,
      )}
    `;
  }
}
