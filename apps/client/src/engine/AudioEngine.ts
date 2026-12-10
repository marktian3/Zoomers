/**
 * Procedural Web Audio dark-synth sound engine for Zoomers.
 *
 * Design principles:
 * - Zero external audio assets; all DSP runs natively on the browser's C++ audio thread.
 * - Event-driven parameter scheduling (zero per-frame 60Hz AudioParam calls).
 * - Warm, low-fatigue analog palette anchored in A minor / D dorian with dark low-pass
 *   ceilings and soft envelopes (no harsh high transients or arcade bleeps).
 */

export interface EliminationSoundParams {
  isLocal: boolean;
  pan?: number; // [-1, 1] stereo pan for remote opponent derezz
  distanceNorm?: number; // [0, 1] normalized arena distance for remote attenuation
}

export interface RoundEndSoundParams {
  didWin: boolean;
  isMatchOver: boolean;
}

type AudioContextConstructor = typeof AudioContext;

function getAudioContextClass(): AudioContextConstructor | null {
  if (typeof window === 'undefined') return null;
  const win = window as Window & { webkitAudioContext?: AudioContextConstructor };
  return window.AudioContext ?? win.webkitAudioContext ?? null;
}

export class AudioEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private pauseGain: GainNode | null = null;
  private pauseFilter: BiquadFilterNode | null = null;
  private dryBus: GainNode | null = null;
  private spaceSend: GainNode | null = null;
  private noiseBuffer: AudioBuffer | null = null;

  // Persistent local cycle flow hum + boost air nodes (created once, gated via gain)
  private humSubOsc: OscillatorNode | null = null;
  private humTriL: OscillatorNode | null = null;
  private humTriR: OscillatorNode | null = null;
  private humFilter: BiquadFilterNode | null = null;
  private humGain: GainNode | null = null;
  private boostAirSource: AudioBufferSourceNode | null = null;
  private boostAirFilter: BiquadFilterNode | null = null;
  private boostAirGain: GainNode | null = null;

  // Persistent trail pulse voice (zero node allocations or graph lock mutations every 268ms)
  private pulseOsc: OscillatorNode | null = null;
  private pulseFilter: BiquadFilterNode | null = null;
  private pulseGain: GainNode | null = null;

  private volume = 0.8;
  private trailPulseEnabled = true;
  private paused = false;
  private tabHidden = false;
  private driving = false;
  private boosting = false;
  private unlockListenersAttached = false;
  private disposed = false;

  private readonly handleUnlockGesture: () => void;
  private readonly handleVisibilityChange: () => void;

  constructor() {
    this.handleUnlockGesture = () => {
      this.unlock();
    };

    this.handleVisibilityChange = () => {
      if (typeof document === 'undefined') return;
      this.tabHidden = document.hidden;
      this.syncPauseAndDriveEnvelope();
    };

    if (typeof window !== 'undefined') {
      this.attachUnlockListeners();
      document.addEventListener('visibilitychange', this.handleVisibilityChange);
    }
  }

  private attachUnlockListeners(): void {
    if (this.unlockListenersAttached || typeof window === 'undefined') return;
    this.unlockListenersAttached = true;
    window.addEventListener('pointerdown', this.handleUnlockGesture, { passive: true });
    window.addEventListener('keydown', this.handleUnlockGesture, { passive: true });
    window.addEventListener('touchstart', this.handleUnlockGesture, { passive: true });
  }

  private detachUnlockListeners(): void {
    if (!this.unlockListenersAttached || typeof window === 'undefined') return;
    this.unlockListenersAttached = false;
    window.removeEventListener('pointerdown', this.handleUnlockGesture);
    window.removeEventListener('keydown', this.handleUnlockGesture);
    window.removeEventListener('touchstart', this.handleUnlockGesture);
  }

  /**
   * Ensures the AudioContext is initialized and resumed inside a user gesture.
   */
  unlock(): void {
    if (this.disposed) return;
    if (!this.ctx) {
      this.initGraph();
    }
    if (!this.ctx) return;
    if (this.ctx.state === 'running') {
      this.detachUnlockListeners();
      return;
    }
    if (this.ctx.state === 'suspended' || (this.ctx.state as string) === 'interrupted') {
      void this.ctx
        .resume()
        .then(() => {
          if (this.ctx?.state === 'running') {
            this.detachUnlockListeners();
          }
        })
        .catch(() => {
          // Ignore if browser still awaits an eligible user gesture
        });
    }
  }

  setVolume(volume: number): void {
    const clamped = Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : 0.8));
    this.volume = clamped;
    if (!this.ctx || !this.masterGain) return;

    const now = this.ctx.currentTime;
    // Quadratic audio taper so 50% slider feels naturally half as loud
    const gainValue = clamped * clamped;
    this.masterGain.gain.setTargetAtTime(gainValue, now, 0.025);
  }

  setTrailPulseEnabled(enabled: boolean): void {
    this.trailPulseEnabled = enabled;
  }

  /**
   * Smoothly sweeps a master low-pass filter and ducks level when Solo mode pauses.
   */
  setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    this.syncPauseAndDriveEnvelope();
  }

  /**
   * Updates the continuous local cycle hum and boost overdrive layer.
   * Only schedules Web Audio transitions when state actually changes (0 per-frame overhead).
   */
  setDriveState(driving: boolean, boosting: boolean): void {
    if (this.driving === driving && this.boosting === boosting) return;
    this.driving = driving;
    this.boosting = boosting;
    this.syncDriveNodes();
  }

  /**
   * Round countdown cues: soft muted analog pulses on 3-2-1, resolving into an open fifth on GO.
   */
  playCountdown(value: number | 'GO'): void {
    const ctx = this.getActiveContext();
    if (!ctx || !this.dryBus || !this.spaceSend) return;

    const now = ctx.currentTime;
    if (value === 'GO') {
      // Warm open A2 + E3 + A3 analog swell
      this.triggerWarmTone(ctx, {
        freqStart: 110,
        freqEnd: 110,
        type: 'sine',
        gain: 0.14,
        attack: 0.03,
        decay: 0.52,
        cutoffStart: 280,
        cutoffEnd: 520,
        wet: 0.35,
        startTime: now,
      });
      this.triggerWarmTone(ctx, {
        freqStart: 164.81,
        freqEnd: 164.81,
        type: 'triangle',
        detuneCents: -4,
        gain: 0.085,
        attack: 0.035,
        decay: 0.56,
        cutoffStart: 320,
        cutoffEnd: 740,
        wet: 0.45,
        startTime: now + 0.012,
      });
      this.triggerWarmTone(ctx, {
        freqStart: 220,
        freqEnd: 220,
        type: 'triangle',
        detuneCents: 4,
        gain: 0.075,
        attack: 0.04,
        decay: 0.6,
        cutoffStart: 360,
        cutoffEnd: 820,
        wet: 0.48,
        startTime: now + 0.022,
      });
      return;
    }

    // 3, 2, 1: Calm, focused muted pulse (A2 sub + A3 warm triangle)
    this.triggerWarmTone(ctx, {
      freqStart: 110,
      freqEnd: 108,
      type: 'sine',
      gain: 0.11,
      attack: 0.016,
      decay: 0.22,
      cutoffStart: 320,
      cutoffEnd: 200,
      wet: 0.25,
      startTime: now,
    });
    this.triggerWarmTone(ctx, {
      freqStart: 220,
      freqEnd: 219,
      type: 'triangle',
      gain: 0.065,
      attack: 0.018,
      decay: 0.24,
      cutoffStart: 540,
      cutoffEnd: 260,
      wet: 0.35,
      startTime: now,
    });
  }

  /**
   * Turbo Boost activation: warm sub-bass drop + dark fifth bloom + silky filtered air surge.
   */
  playBoostActivate(): void {
    const ctx = this.getActiveContext();
    if (!ctx || !this.dryBus || !this.spaceSend) return;

    const now = ctx.currentTime;

    // Warm sub-bass punch
    this.triggerWarmTone(ctx, {
      freqStart: 116,
      freqEnd: 49,
      type: 'sine',
      gain: 0.2,
      attack: 0.012,
      decay: 0.36,
      cutoffStart: 260,
      cutoffEnd: 120,
      wet: 0.12,
      startTime: now,
    });

    // Dark analog synth fifth swell (A2 -> E3)
    this.triggerWarmTone(ctx, {
      freqStart: 110,
      freqEnd: 146.83,
      type: 'sawtooth',
      detuneCents: -5,
      gain: 0.065,
      attack: 0.045,
      decay: 0.62,
      cutoffStart: 210,
      cutoffEnd: 680,
      wet: 0.42,
      startTime: now,
    });
    this.triggerWarmTone(ctx, {
      freqStart: 164.81,
      freqEnd: 220,
      type: 'triangle',
      detuneCents: 5,
      gain: 0.06,
      attack: 0.055,
      decay: 0.65,
      cutoffStart: 240,
      cutoffEnd: 760,
      wet: 0.48,
      startTime: now + 0.015,
    });

    // Filtered brown-noise air rush (silky, zero white-noise hiss)
    this.triggerFilteredAir(ctx, {
      freqStart: 190,
      freqEnd: 620,
      q: 1.4,
      gain: 0.11,
      attack: 0.04,
      decay: 0.58,
      wet: 0.32,
      startTime: now,
    });
  }

  /**
   * Turbo Ready cue: soft, rounded low-mid analog fifth swell (zero glass/bell transients).
   */
  playBoostReady(): void {
    const ctx = this.getActiveContext();
    if (!ctx || !this.dryBus || !this.spaceSend) return;

    const now = ctx.currentTime;
    // Gentle A3 -> E4 warm capacitor lock-in swell beneath a 640Hz ceiling
    this.triggerWarmTone(ctx, {
      freqStart: 220,
      freqEnd: 220,
      type: 'sine',
      gain: 0.075,
      attack: 0.055,
      decay: 0.36,
      cutoffStart: 420,
      cutoffEnd: 540,
      wet: 0.42,
      startTime: now,
    });
    this.triggerWarmTone(ctx, {
      freqStart: 329.63,
      freqEnd: 329.63,
      type: 'triangle',
      detuneCents: 3,
      gain: 0.055,
      attack: 0.065,
      decay: 0.42,
      cutoffStart: 380,
      cutoffEnd: 620,
      wet: 0.5,
      startTime: now + 0.045,
    });
  }

  /**
   * Subtle ~112-BPM muted sub/felt pulse as the local cycle lays each barrier panel.
   * Uses a persistent pre-allocated oscillator + filter + envelope so 268ms triggers
   * perform zero node allocations, zero graph-lock connect/disconnects, and zero GC.
   */
  playTrailPulse(isBoosting: boolean): void {
    if (!this.trailPulseEnabled) return;
    const ctx = this.getActiveContext();
    if (!ctx || !this.pulseOsc || !this.pulseFilter || !this.pulseGain) return;

    const now = ctx.currentTime;
    const startFreq = isBoosting ? 108 : 92;
    const endFreq = isBoosting ? 55 : 48;
    const peakGain = isBoosting ? 0.082 : 0.065;

    this.pulseFilter.frequency.cancelScheduledValues(now);
    this.pulseFilter.frequency.setValueAtTime(isBoosting ? 260 : 195, now);

    this.pulseOsc.frequency.cancelScheduledValues(now);
    this.pulseOsc.frequency.setValueAtTime(startFreq, now);
    this.pulseOsc.frequency.exponentialRampToValueAtTime(endFreq, now + 0.058);

    this.pulseGain.gain.cancelScheduledValues(now);
    this.pulseGain.gain.setValueAtTime(0.0001, now);
    this.pulseGain.gain.linearRampToValueAtTime(peakGain, now + 0.007);
    this.pulseGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.068);
    this.pulseGain.gain.setValueAtTime(0, now + 0.072);
  }

  /**
   * Derezz / elimination:
   * - Local crash: deep analog tape-stop sub drop + warm closing resonant low-pass sweep.
   * - Opponent crash: softer, distance-attenuated, stereo-panned muffled pulse.
   */
  playElimination({ isLocal, pan = 0, distanceNorm = 0.4 }: EliminationSoundParams): void {
    const ctx = this.getActiveContext();
    if (!ctx || !this.dryBus || !this.spaceSend) return;

    const now = ctx.currentTime;

    if (isLocal) {
      this.setDriveState(false, false);

      // Deep sub power-down drop (A2 -> A0)
      this.triggerWarmTone(ctx, {
        freqStart: 104,
        freqEnd: 29,
        type: 'sine',
        gain: 0.24,
        attack: 0.008,
        decay: 0.72,
        cutoffStart: 260,
        cutoffEnd: 80,
        wet: 0.2,
        startTime: now,
      });

      // Analog tape-stop saw/triangle sweep through closing resonant filter
      this.triggerWarmTone(ctx, {
        freqStart: 164.81,
        freqEnd: 41.2,
        type: 'sawtooth',
        detuneCents: -6,
        gain: 0.1,
        attack: 0.015,
        decay: 0.68,
        cutoffStart: 680,
        cutoffEnd: 85,
        q: 1.9,
        wet: 0.45,
        startTime: now,
      });

      // Soft dark air exhale
      this.triggerFilteredAir(ctx, {
        freqStart: 380,
        freqEnd: 95,
        q: 1.1,
        gain: 0.1,
        attack: 0.012,
        decay: 0.5,
        wet: 0.35,
        startTime: now,
      });
      return;
    }

    // Remote opponent derezz: subtle spatialized low pulse
    const attenuation = Math.max(0.28, 1 - Math.min(1, Math.max(0, distanceNorm)) * 0.65);
    this.triggerWarmTone(ctx, {
      freqStart: 122,
      freqEnd: 46,
      type: 'sine',
      gain: 0.13 * attenuation,
      attack: 0.01,
      decay: 0.28,
      cutoffStart: 260,
      cutoffEnd: 110,
      pan,
      wet: 0.32,
      startTime: now,
    });
    this.triggerWarmTone(ctx, {
      freqStart: 196,
      freqEnd: 73.42,
      type: 'triangle',
      gain: 0.055 * attenuation,
      attack: 0.014,
      decay: 0.26,
      cutoffStart: 340,
      cutoffEnd: 130,
      pan,
      wet: 0.4,
      startTime: now,
    });
  }

  /**
   * Round end & Match Victory warm pad exhale.
   */
  playRoundEnd({ didWin, isMatchOver }: RoundEndSoundParams): void {
    const ctx = this.getActiveContext();
    if (!ctx || !this.dryBus || !this.spaceSend) return;

    this.setDriveState(false, false);
    const now = ctx.currentTime;

    if (isMatchOver) {
      // Warm 3-note analog horizon swell (D3 -> A3 -> E4 + A4 soft top)
      const notes = didWin
        ? [146.83, 220, 329.63, 440]
        : [110, 164.81, 220, 261.63];
      notes.forEach((freq, idx) => {
        this.triggerWarmTone(ctx, {
          freqStart: freq,
          freqEnd: freq,
          type: idx === 0 ? 'sine' : 'triangle',
          detuneCents: idx % 2 === 0 ? 4 : -4,
          gain: idx === 0 ? 0.11 : 0.062,
          attack: 0.085,
          decay: 1.45,
          cutoffStart: 320,
          cutoffEnd: 780,
          wet: 0.55,
          startTime: now + idx * 0.105,
        });
      });
      return;
    }

    if (didWin) {
      // Restrained warm open-fifth pad exhale (D3 + A3 + E4)
      const chord = [146.83, 220, 329.63];
      chord.forEach((freq, idx) => {
        this.triggerWarmTone(ctx, {
          freqStart: freq,
          freqEnd: freq,
          type: idx === 0 ? 'sine' : 'triangle',
          detuneCents: idx === 1 ? -4 : 4,
          gain: idx === 0 ? 0.095 : 0.055,
          attack: 0.075,
          decay: 0.95,
          cutoffStart: 300,
          cutoffEnd: 680,
          wet: 0.5,
          startTime: now + idx * 0.04,
        });
      });
    } else {
      // Grounded, calm dark A2 + E3 pad exhale
      this.triggerWarmTone(ctx, {
        freqStart: 110,
        freqEnd: 110,
        type: 'sine',
        gain: 0.09,
        attack: 0.07,
        decay: 0.8,
        cutoffStart: 260,
        cutoffEnd: 380,
        wet: 0.45,
        startTime: now,
      });
      this.triggerWarmTone(ctx, {
        freqStart: 164.81,
        freqEnd: 164.81,
        type: 'triangle',
        detuneCents: -3,
        gain: 0.05,
        attack: 0.08,
        decay: 0.85,
        cutoffStart: 280,
        cutoffEnd: 440,
        wet: 0.5,
        startTime: now + 0.03,
      });
    }
  }

  dispose(): void {
    this.disposed = true;
    this.detachUnlockListeners();
    if (typeof window !== 'undefined') {
      document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    }
    if (this.ctx) {
      void this.ctx.close().catch(() => {
        // Ignore close errors
      });
      this.ctx = null;
    }
  }

  private getActiveContext(): AudioContext | null {
    if (this.disposed || this.volume <= 0 || this.paused || this.tabHidden) {
      return null;
    }
    if (!this.ctx) {
      this.initGraph();
    }
    if (!this.ctx) return null;
    if (this.ctx.state === 'suspended' || (this.ctx.state as string) === 'interrupted') {
      void this.ctx.resume().catch(() => {
        // Ignore if gesture is still pending
      });
    }
    return this.ctx.state === 'running' ? this.ctx : null;
  }

  private initGraph(): void {
    const AudioCtx = getAudioContextClass();
    if (!AudioCtx) return;

    try {
      const ctx = new AudioCtx();
      this.ctx = ctx;
      ctx.onstatechange = () => {
        if (this.disposed) return;
        if (ctx.state === 'running') {
          this.detachUnlockListeners();
        } else {
          this.attachUnlockListeners();
        }
      };

      const masterGain = ctx.createGain();
      masterGain.gain.value = this.volume * this.volume;

      const pauseGain = ctx.createGain();
      pauseGain.gain.value = this.paused || this.tabHidden ? 0 : 1;

      const pauseFilter = ctx.createBiquadFilter();
      pauseFilter.type = 'lowpass';
      pauseFilter.frequency.value = this.paused ? 220 : 14000;

      const dryBus = ctx.createGain();
      dryBus.gain.value = 1;

      // Lightweight warm stereo tape-delay space bus (near-zero CPU vs FFT convolution)
      const spaceSend = ctx.createGain();
      spaceSend.gain.value = 1;

      const spaceTone = ctx.createBiquadFilter();
      spaceTone.type = 'lowpass';
      spaceTone.frequency.value = 620;

      const delayL = ctx.createDelay(0.5);
      delayL.delayTime.value = 0.135;
      const delayR = ctx.createDelay(0.5);
      delayR.delayTime.value = 0.185;

      const fbL = ctx.createGain();
      fbL.gain.value = 0.25;
      const fbR = ctx.createGain();
      fbR.gain.value = 0.25;

      const merger = ctx.createChannelMerger(2);
      const spaceReturn = ctx.createGain();
      spaceReturn.gain.value = 0.24;

      spaceSend.connect(spaceTone);
      spaceTone.connect(delayL);
      spaceTone.connect(delayR);

      delayL.connect(fbL);
      fbL.connect(delayR);
      delayR.connect(fbR);
      fbR.connect(delayL);

      delayL.connect(merger, 0, 0);
      delayR.connect(merger, 0, 1);
      merger.connect(spaceReturn);

      dryBus.connect(pauseFilter);
      spaceReturn.connect(pauseFilter);
      pauseFilter.connect(pauseGain);
      pauseGain.connect(masterGain);
      masterGain.connect(ctx.destination);

      this.masterGain = masterGain;
      this.pauseGain = pauseGain;
      this.pauseFilter = pauseFilter;
      this.dryBus = dryBus;
      this.spaceSend = spaceSend;
      this.noiseBuffer = this.createSeamlessWarmNoiseBuffer(ctx);

      this.initPersistentDriveNodes(ctx, dryBus);
    } catch {
      this.ctx = null;
    }
  }

  private initPersistentDriveNodes(ctx: AudioContext, destination: AudioNode): void {
    const humFilter = ctx.createBiquadFilter();
    humFilter.type = 'lowpass';
    humFilter.frequency.value = 165;
    humFilter.Q.value = 0.8;

    const humGain = ctx.createGain();
    humGain.gain.value = 0;

    // A1 (55Hz) deep sub + slightly detuned A2 (110Hz) warm triangle pair
    const subOsc = ctx.createOscillator();
    subOsc.type = 'sine';
    subOsc.frequency.value = 55;
    const subGain = ctx.createGain();
    subGain.gain.value = 0.62;

    const triL = ctx.createOscillator();
    triL.type = 'triangle';
    triL.frequency.value = 110;
    triL.detune.value = -5;
    const triLGain = ctx.createGain();
    triLGain.gain.value = 0.22;

    const triR = ctx.createOscillator();
    triR.type = 'triangle';
    triR.frequency.value = 110;
    triR.detune.value = 5;
    const triRGain = ctx.createGain();
    triRGain.gain.value = 0.22;

    subOsc.connect(subGain);
    subGain.connect(humFilter);
    triL.connect(triLGain);
    triLGain.connect(humFilter);
    triR.connect(triRGain);
    triRGain.connect(humFilter);

    humFilter.connect(humGain);
    humGain.connect(destination);

    subOsc.start();
    triL.start();
    triR.start();

    this.humSubOsc = subOsc;
    this.humTriL = triL;
    this.humTriR = triR;
    this.humFilter = humFilter;
    this.humGain = humGain;

    if (this.noiseBuffer) {
      const airSource = ctx.createBufferSource();
      airSource.buffer = this.noiseBuffer;
      airSource.loop = true;

      const airFilter = ctx.createBiquadFilter();
      airFilter.type = 'bandpass';
      airFilter.frequency.value = 310;
      airFilter.Q.value = 1.2;

      const airGain = ctx.createGain();
      airGain.gain.value = 0;

      airSource.connect(airFilter);
      airFilter.connect(airGain);
      airGain.connect(destination);
      airSource.start();

      this.boostAirSource = airSource;
      this.boostAirFilter = airFilter;
      this.boostAirGain = airGain;
    }

    // Persistent sub-pulse voice for barrier trail rhythm (0 allocations during play)
    const pulseOsc = ctx.createOscillator();
    pulseOsc.type = 'sine';
    pulseOsc.frequency.value = 92;

    const pulseFilter = ctx.createBiquadFilter();
    pulseFilter.type = 'lowpass';
    pulseFilter.frequency.value = 195;

    const pulseGain = ctx.createGain();
    pulseGain.gain.value = 0;

    pulseOsc.connect(pulseFilter);
    pulseFilter.connect(pulseGain);
    pulseGain.connect(destination);
    pulseOsc.start();

    this.pulseOsc = pulseOsc;
    this.pulseFilter = pulseFilter;
    this.pulseGain = pulseGain;

    this.syncDriveNodes();
  }

  private syncPauseAndDriveEnvelope(): void {
    if (!this.ctx || !this.pauseGain || !this.pauseFilter) return;
    const now = this.ctx.currentTime;
    const mutedByState = this.paused || this.tabHidden;

    if (mutedByState) {
      this.pauseFilter.frequency.setTargetAtTime(220, now, 0.035);
      this.pauseGain.gain.setTargetAtTime(0, now, 0.045);
    } else {
      this.pauseFilter.frequency.setTargetAtTime(14000, now, 0.05);
      this.pauseGain.gain.setTargetAtTime(1, now, 0.045);
    }
    this.syncDriveNodes();
  }

  private syncDriveNodes(): void {
    if (!this.ctx || !this.humGain || !this.humFilter) return;
    const now = this.ctx.currentTime;
    const active = this.driving && !this.paused && !this.tabHidden;

    if (!active) {
      this.humGain.gain.setTargetAtTime(0, now, 0.06);
      this.boostAirGain?.gain.setTargetAtTime(0, now, 0.05);
      return;
    }

    // Meditative warm hum; smoothly lifts and opens low-pass during Turbo Boost
    const subFreq = this.boosting ? 65.41 : 55; // A1 -> C2 overdrive lift
    const triFreq = this.boosting ? 130.81 : 110;
    const filterCutoff = this.boosting ? 380 : 165;
    const targetHumGain = this.boosting ? 0.115 : 0.082;

    this.humSubOsc?.frequency.setTargetAtTime(subFreq, now, 0.11);
    this.humTriL?.frequency.setTargetAtTime(triFreq, now, 0.11);
    this.humTriR?.frequency.setTargetAtTime(triFreq, now, 0.11);
    this.humFilter.frequency.setTargetAtTime(filterCutoff, now, 0.1);
    this.humGain.gain.setTargetAtTime(targetHumGain, now, 0.08);

    if (this.boostAirGain && this.boostAirFilter) {
      this.boostAirFilter.frequency.setTargetAtTime(this.boosting ? 340 : 240, now, 0.12);
      this.boostAirGain.gain.setTargetAtTime(this.boosting ? 0.055 : 0, now, 0.09);
    }
  }

  private createSeamlessWarmNoiseBuffer(ctx: AudioContext): AudioBuffer {
    const durationSec = 1.0;
    const length = Math.floor(ctx.sampleRate * durationSec);
    const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
    const data = buffer.getChannelData(0);

    // Leaky-integrator brown noise for warm, non-hissy air texture
    let last = 0;
    for (let i = 0; i < length; i++) {
      const white = Math.random() * 2 - 1;
      last = (last + 0.045 * white) / 1.045;
      data[i] = last * 2.8;
    }

    // Crossfade final 2048 samples with start so loop point is click-free
    const fadeSamples = Math.min(2048, Math.floor(length / 8));
    for (let i = 0; i < fadeSamples; i++) {
      const t = i / fadeSamples;
      const tailIdx = length - fadeSamples + i;
      data[tailIdx] = data[tailIdx]! * (1 - t) + data[i]! * t;
    }
    return buffer;
  }

  private triggerWarmTone(
    ctx: AudioContext,
    opts: {
      freqStart: number;
      freqEnd: number;
      type: OscillatorType;
      detuneCents?: number;
      gain: number;
      attack: number;
      decay: number;
      cutoffStart: number;
      cutoffEnd: number;
      q?: number;
      pan?: number;
      wet: number;
      startTime: number;
    },
  ): void {
    if (!this.dryBus || !this.spaceSend) return;

    const { startTime, attack, decay } = opts;
    const stopTime = startTime + attack + decay + 0.04;

    const osc = ctx.createOscillator();
    osc.type = opts.type;
    osc.frequency.setValueAtTime(Math.max(20, opts.freqStart), startTime);
    if (opts.freqEnd !== opts.freqStart) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(20, opts.freqEnd), startTime + attack + decay);
    }
    if (opts.detuneCents) {
      osc.detune.setValueAtTime(opts.detuneCents, startTime);
    }

    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.Q.setValueAtTime(opts.q ?? 0.85, startTime);
    filter.frequency.setValueAtTime(opts.cutoffStart, startTime);
    if (opts.cutoffEnd !== opts.cutoffStart) {
      filter.frequency.exponentialRampToValueAtTime(
        Math.max(40, opts.cutoffEnd),
        startTime + attack + decay * 0.85,
      );
    }

    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, startTime);
    env.gain.linearRampToValueAtTime(opts.gain, startTime + attack);
    env.gain.exponentialRampToValueAtTime(0.0001, startTime + attack + decay);

    osc.connect(filter);
    filter.connect(env);

    let panner: StereoPannerNode | null = null;
    let outputNode: AudioNode = env;
    if (opts.pan && typeof ctx.createStereoPanner === 'function') {
      panner = ctx.createStereoPanner();
      panner.pan.setValueAtTime(Math.max(-1, Math.min(1, opts.pan)), startTime);
      env.connect(panner);
      outputNode = panner;
    }

    outputNode.connect(this.dryBus);

    let wetSend: GainNode | null = null;
    if (opts.wet > 0) {
      wetSend = ctx.createGain();
      wetSend.gain.setValueAtTime(opts.wet, startTime);
      outputNode.connect(wetSend);
      wetSend.connect(this.spaceSend);
    }

    osc.start(startTime);
    osc.stop(stopTime);
    osc.onended = () => {
      osc.disconnect();
      filter.disconnect();
      env.disconnect();
      panner?.disconnect();
      wetSend?.disconnect();
      void this.boostAirSource;
    };
  }

  private triggerFilteredAir(
    ctx: AudioContext,
    opts: {
      freqStart: number;
      freqEnd: number;
      q: number;
      gain: number;
      attack: number;
      decay: number;
      wet: number;
      startTime: number;
    },
  ): void {
    if (!this.noiseBuffer || !this.dryBus || !this.spaceSend) return;

    const { startTime, attack, decay } = opts;
    const stopTime = startTime + attack + decay + 0.04;

    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    src.loop = true;

    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.Q.setValueAtTime(opts.q, startTime);
    filter.frequency.setValueAtTime(opts.freqStart, startTime);
    filter.frequency.exponentialRampToValueAtTime(
      Math.max(60, opts.freqEnd),
      startTime + attack + decay * 0.9,
    );

    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, startTime);
    env.gain.linearRampToValueAtTime(opts.gain, startTime + attack);
    env.gain.exponentialRampToValueAtTime(0.0001, startTime + attack + decay);

    src.connect(filter);
    filter.connect(env);
    env.connect(this.dryBus);

    let wetSend: GainNode | null = null;
    if (opts.wet > 0) {
      wetSend = ctx.createGain();
      wetSend.gain.setValueAtTime(opts.wet, startTime);
      env.connect(wetSend);
      wetSend.connect(this.spaceSend);
    }

    src.start(startTime);
    src.stop(stopTime);
    src.onended = () => {
      src.disconnect();
      filter.disconnect();
      env.disconnect();
      wetSend?.disconnect();
    };
  }
}
