import Gvc from 'gi://Gvc';
import GObject from 'gi://GObject';
import GLib from 'gi://GLib';
// import { gettext as _ } from 'resource:///org/gnome/shell/extensions/extension.js';

import { settings, serial } from './extension.js';
import { SliderTarget, SliderSettings } from './widgets/types.js';
import { isSteamGame } from './utils/os.js';

import { settingsKeys } from './constants.js';

interface Slider extends SliderSettings {
  value: number;
  level: number;
  streams: Set<Gvc.MixerStream>;
}

type SteamCacheEntry = {
  isSteamGame: boolean;
  timestampMs: number;
};

export default class GDeejVolumeControl extends GObject.Object {
  private static readonly STEAM_CACHE_TTL_MS = 36e5;
  private static readonly HEALTH_DEBUG = true;
  private static readonly HEALTH_LOG_INTERVAL_SECONDS = 60;

  private _control = new Gvc.MixerControl({
    name: 'GDeej Volume Control'
  });
  private _streams: Map<string, Set<Gvc.MixerStream>> = new Map();
  private _streamIds: Map<number, { name: string; stream: Gvc.MixerStream }> =
    new Map();
  private _sliders: Slider[] = [];
  private _settingsHandlerId: number;
  private _steamCache: Map<string, SteamCacheEntry> = new Map();
  private _steamChecksInFlight: Map<string, Promise<boolean>> = new Map();
  private _healthLogTimeoutId = 0;

  constructor() {
    super();

    this._initSliders();
    this._initGvc();

    serial.addListener(this._onData.bind(this));

    // @ts-expect-error connectObject
    this._settingsHandlerId = settings.connectObject(
      `changed::${settingsKeys.SLIDERS}`,
      () => this._initSliders()
    );

    if (GDeejVolumeControl.HEALTH_DEBUG) {
      this._healthLogTimeoutId = GLib.timeout_add_seconds(
        GLib.PRIORITY_DEFAULT,
        GDeejVolumeControl.HEALTH_LOG_INTERVAL_SECONDS,
        () => {
          this._logHealth();
          return GLib.SOURCE_CONTINUE;
        }
      );
    }
  }

  destroy() {
    this._control.close();
    this._streams.clear();
    this._streamIds.clear();
    this._steamCache.clear();
    this._steamChecksInFlight.clear();

    if (this._healthLogTimeoutId) {
      GLib.source_remove(this._healthLogTimeoutId);
      this._healthLogTimeoutId = 0;
    }

    for (const slider of this._sliders) {
      slider.streams.clear();
    }

    this._control = null!;

    settings.disconnect(this._settingsHandlerId);
  }

  _onData(values: string[]) {
    for (let i = 0; i < values.length; i++) {
      const value = Number(values[i]);
      const slider = this._sliders[i];

      if (Number.isNaN(value) || !slider || slider.value === value) {
        continue;
      }

      const new_level = getSliderLevel(slider, value);
      if (
        Math.abs(new_level - slider.level) >
        settings.get_double(settingsKeys.NOISE_REDUCTION)
      ) {
        slider.value = value;
        slider.level = new_level;

        this.setVolume(slider, slider.level);
      }
    }
  }

  setVolume(slider: Slider, volume: number) {
    volume = Math.max(0, Math.min(100, volume));

    const paVolume = Math.floor(
      (volume / 100) * this._control.get_vol_max_norm()
    );

    for (const stream of slider.streams) {
      stream.set_volume(paVolume);
      stream.push_volume();
    }
  }

  private _initGvc() {
    this._control.connect('stream-added', (_, id: number) => {
      const stream = this._control.lookup_stream_id(id);
      if (!stream) return;

      if (stream.is_event_stream) return;

      this._streamIds.set(id, {
        name: stream.get_name(),
        stream
      });

      this._addStream(stream.get_name(), stream);
    });

    this._control.connect('stream-removed', (_, id: number) => {
      const cached = this._streamIds.get(id);
      const stream = this._control.lookup_stream_id(id);
      if (!stream) {
        if (cached) {
          this._removeStream(cached.name, cached.stream);
          this._streamIds.delete(id);
        }

        return;
      }

      this._removeStream(stream.get_name(), stream);
      this._streamIds.delete(id);
    });
    this._control.connect('default-sink-changed', () => {
      this._setSliderStream(
        SliderTarget.SYSTEM,
        this._control.get_default_sink()
      );
    });
    this._control.connect('default-source-changed', () => {
      this._setSliderStream(
        SliderTarget.MIC,
        this._control.get_default_source()
      );
    });

    this._control.open();
  }

  private _setSliderStream(target: SliderTarget, stream: Gvc.MixerStream) {
    const slider = this._sliders.find((slider) => slider.target === target);

    if (!slider) return;

    slider.streams.clear();
    slider.streams.add(stream);
  }

  private _addStream(name: string, stream: Gvc.MixerStream) {
    if (!name) return;

    let streams = this._streams.get(name);
    if (!streams) {
      streams = new Set();
      this._streams.set(name, streams);
    }
    streams.add(stream);

    for (const slider of this._sliders) {
      if (
        slider.target === SliderTarget.CUSTOM_APP &&
        slider.customApp &&
        name.toLowerCase().includes(slider.customApp.toLowerCase())
      ) {
        slider.streams.add(stream);
      }

      try {
        if (
          slider.target === SliderTarget.REGEX &&
          slider.customApp &&
          new RegExp(slider.customApp).test(name)
        ) {
          slider.streams.add(stream);
        }
      } catch (e) {
        console.warn('Syntax error in RegExp targets');
      }
    }

    const steamSlider = this._sliders.find(
      (slider) => slider.target === SliderTarget.STEAM
    );
    if (steamSlider) {
      this._isSteamGameCached(name)
        .then((isSteamApp) => {
          if (isSteamApp) steamSlider.streams.add(stream);
        })
        .catch(console.warn);
    }
  }

  private _isSteamGameCached(appName: string): Promise<boolean> {
    const nowMs = Date.now();
    const cached = this._steamCache.get(appName);

    if (
      cached &&
      nowMs - cached.timestampMs < GDeejVolumeControl.STEAM_CACHE_TTL_MS
    ) {
      return Promise.resolve(cached.isSteamGame);
    }

    const inFlight = this._steamChecksInFlight.get(appName);
    if (inFlight) {
      return inFlight;
    }

    const checkPromise = isSteamGame(appName)
      .then((isSteamApp) => {
        this._steamCache.set(appName, {
          isSteamGame: isSteamApp,
          timestampMs: Date.now()
        });

        return isSteamApp;
      })
      .catch((error) => {
        this._steamCache.set(appName, {
          isSteamGame: false,
          timestampMs: Date.now()
        });
        throw error;
      })
      .finally(() => {
        this._steamChecksInFlight.delete(appName);
      });

    this._steamChecksInFlight.set(appName, checkPromise);
    return checkPromise;
  }

  private _removeStream(name: string, streamToRemove?: Gvc.MixerStream) {
    if (!name) return;

    const streams = this._streams.get(name);

    if (!streams) return;

    if (streamToRemove) {
      streams.delete(streamToRemove);

      for (const slider of this._sliders) {
        slider.streams.delete(streamToRemove);
      }

      if (streams.size === 0) {
        this._streams.delete(name);
      }

      return;
    }

    for (const stream of streams) {
      for (const slider of this._sliders) {
        slider.streams.delete(stream);
      }
    }

    if (streams.size === 0) {
      this._streams.delete(name);
    }
  }

  private _initSliders() {
    const sliders = settings
      .get_value('sliders')
      .recursiveUnpack() as SliderSettings[];

    const oldSliders = this._sliders;

    this._sliders = sliders.map((slider) => {
      const oldSlider = oldSliders.find(
        (oldSlider) =>
          oldSlider.target === slider.target &&
          ((oldSlider.target !== SliderTarget.CUSTOM_APP &&
            oldSlider.target !== SliderTarget.REGEX) ||
            oldSlider.customApp === slider.customApp)
      );

      const streams = oldSlider
        ? new Set(oldSlider.streams)
        : this._getStreamsByTarget(slider.target, slider.customApp);

      return {
        ...slider,
        level: oldSlider?.level ?? 0,
        value: oldSlider?.value ?? 0,
        streams
      };
    });

    for (const slider of oldSliders) {
      slider.streams.clear();
    }
  }

  private _getStreamsByTarget(
    target: SliderTarget,
    appName: string
  ): Set<Gvc.MixerStream> {
    switch (target) {
      case SliderTarget.SYSTEM:
        return new Set([this._control.get_default_sink()]);
      case SliderTarget.MIC:
        return new Set([this._control.get_default_source()]);
      case SliderTarget.CUSTOM_APP:
        return this._getStreamsByAppName(appName);
      case SliderTarget.REGEX:
        return this._getStreamsByRegex(appName);
      default:
        return new Set();
    }
  }

  private _getStreamsByAppName(appName: string): Set<Gvc.MixerStream> {
    const result: Set<Gvc.MixerStream> = new Set();

    for (const [name, streams] of this._streams.entries()) {
      if (!name.toLowerCase().includes(appName)) continue;

      for (const stream of streams) {
        result.add(stream);
      }
    }

    return result;
  }

  private _getStreamsByRegex(regex: string): Set<Gvc.MixerStream> {
    const result: Set<Gvc.MixerStream> = new Set();

    try {
      const built_regex = new RegExp(regex);

      for (const [name, streams] of this._streams.entries()) {
        if (!built_regex.test(name)) continue;

        for (const stream of streams) {
          result.add(stream);
        }
      }
    } catch (e) {
      console.warn('Syntax error in RegExp targets');
    }
    return result;
  }

  private _logHealth() {
    let streamSlots = 0;
    for (const streams of this._streams.values()) {
      streamSlots += streams.size;
    }

    let sliderStreamRefs = 0;
    for (const slider of this._sliders) {
      sliderStreamRefs += slider.streams.size;
    }

    const serialHealth = serial.getHealthSnapshot();

    log(
      `[deej-health] streams_names=${this._streams.size}` +
      ` streams_slots=${streamSlots}` +
      ` stream_ids=${this._streamIds.size}` +
      ` slider_stream_refs=${sliderStreamRefs}` +
      ` steam_cache_size=${this._steamCache.size}` +
      ` steam_inflight=${this._steamChecksInFlight.size}` +
      ` serial_enabled=${serialHealth.enabled}` +
      ` serial_connected=${serialHealth.connected}` +
      ` serial_reconnect_attempts=${serialHealth.reconnectAttempts}` +
      ` serial_active_read_ops=${serialHealth.activeReadOps}` +
      ` serial_has_read_loop_source=${serialHealth.hasReadLoopSource}` +
      ` serial_has_reconnect_timeout=${serialHealth.hasReconnectTimeout}` +
      ` serial_has_stdout=${serialHealth.hasStdout}` +
      ` serial_has_stderr=${serialHealth.hasStderr}` +
      ` serial_has_subprocess=${serialHealth.hasSubprocess}` +
      ` serial_has_cancellable=${serialHealth.hasCancellable}` +
      ` serial_cancellable_cancelled=${serialHealth.cancellableCancelled}`
    );
  }
}
GObject.registerClass(GDeejVolumeControl);

function getSliderLevel(slider: Slider, value: number) {
  if (slider.inverted) {
    value = Math.abs(value - slider.max);
  }

  value = Math.max(value - slider.min, 0);
  value = Math.min(value, slider.max);

  return Math.round((value / Math.abs(slider.max - slider.min)) * 100);
}
