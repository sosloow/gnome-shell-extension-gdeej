import Gvc from 'gi://Gvc';
import GObject from 'gi://GObject';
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

export default class GDeejVolumeControl extends GObject.Object {
  private _control = new Gvc.MixerControl({
    name: 'GDeej Volume Control'
  });
  private _streams: Map<string, Set<Gvc.MixerStream>> = new Map();
  private _streamIds = new Map<
    number,
    { name: string; stream: Gvc.MixerStream }
  >();
  private _sliders: Slider[] = [];
  private _serialListener = this._onData.bind(this);

  constructor() {
    super();

    this._initSliders();
    this._initGvc();

    serial.addListener(this._serialListener);

    // @ts-expect-error connectObject
    settings.connectObject(
      `changed::${settingsKeys.SLIDERS}`,
      () => this._initSliders(),
      this
    );
  }

  destroy() {
    // @ts-expect-error disconnectObject
    settings.disconnectObject(this);
    serial.removeListener(this._serialListener);

    // @ts-expect-error disconnectObject
    this._control.disconnectObject(this);
    this._control.close();
    this._streams.clear();
    this._streamIds.clear();

    for (const slider of this._sliders) {
      slider.streams.clear();
    }

    this._control = null!;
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
    // @ts-expect-error connectObject
    this._control.connectObject(
      'stream-added',
      (_: Gvc.MixerControl, id: number) => {
        const stream = this._control.lookup_stream_id(id);
        if (!stream) return;

        if (stream.is_event_stream) return;

        const name = stream.get_name();
        this._streamIds.set(id, { name, stream });
        this._addStream(id, name, stream);
      },
      'stream-removed',
      (_: Gvc.MixerControl, id: number) => {
        const entry = this._streamIds.get(id);
        if (!entry) return;

        this._streamIds.delete(id);
        this._removeStream(entry.name, entry.stream);
      },
      'default-sink-changed',
      () => {
        this._setSliderStream(
          SliderTarget.SYSTEM,
          this._control.get_default_sink()
        );
      },
      'default-source-changed',
      () => {
        this._setSliderStream(
          SliderTarget.MIC,
          this._control.get_default_source()
        );
      },
      this
    );

    this._control.open();
  }

  private _setSliderStream(target: SliderTarget, stream: Gvc.MixerStream) {
    const slider = this._sliders.find((slider) => slider.target === target);

    if (!slider) return;

    slider.streams.clear();
    slider.streams.add(stream);
  }

  private _addStream(id: number, name: string, stream: Gvc.MixerStream) {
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
      } catch {
        console.warn('Syntax error in RegExp targets');
      }
    }

    const steamSlider = this._sliders.find(
      (slider) => slider.target === SliderTarget.STEAM
    );
    if (steamSlider) {
      isSteamGame(name)
        .then((isSteamGame) => {
          if (!isSteamGame || this._streamIds.get(id)?.stream !== stream) {
            return;
          }

          this._sliders
            .find((slider) => slider.target === SliderTarget.STEAM)
            ?.streams.add(stream);
        })
        .catch(console.warn);
    }
  }

  private _removeStream(name: string, stream: Gvc.MixerStream) {
    const streams = this._streams.get(name);
    if (streams) {
      streams.delete(stream);
      if (streams.size === 0) this._streams.delete(name);
    }

    for (const slider of this._sliders) {
      slider.streams.delete(stream);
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
    } catch {
      console.warn('Syntax error in RegExp targets');
    }
    return result;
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
