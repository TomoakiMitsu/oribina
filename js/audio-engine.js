/**
 * audio-engine.js
 * Web Audio API による高精細 HRTF 立体音響エンジン
 * - HRTF PannerNode ＋ 距離による空気減衰（Air Absorption）
 * - 耳元の近接効果（Proximity Effect）
 * - リスナー相対角度による背面遮蔽（Front-Back Confusion 軽減）＆上下定位補強
 * - プロシージャル生成 IR（初期反射＋繊細な部屋残響）による頭外定位と距離に応じた Direct/Reverb 比制御
 * - マスター保護用ソフトコンプレッサー、安全なデコード処理・メモリ解放
 */

import {
  sphericalToCartesian,
  viewAnglesToOrientation,
  TrajectoryStore,
  TRACK_COLORS,
  DEG_TO_RAD,
  clamp,
} from './trajectory.js';
import { createWhisperBuffer } from './whisper.js';

let trackIdCounter = 1;

/**
 * 音響空間プリセット定義（お風呂感が出ない吸音室ベースの繊細なチューニング）
 */
export const ROOM_PRESETS = {
  chamber: {
    id: 'chamber',
    label: '静かな部屋',
    decaySec: 0.28,
    wetGain: 0.14,
    preDelayMs: 6,
    dampingHz: 2800,
    proximityBoostDb: 3.0,
  },
  intimate: {
    id: 'intimate',
    label: '耳元',
    decaySec: 0.14,
    wetGain: 0.06,
    preDelayMs: 3,
    dampingHz: 2200,
    proximityBoostDb: 4.0,
  },
  canopy: {
    id: 'canopy',
    label: '広い天蓋',
    decaySec: 0.52,
    wetGain: 0.22,
    preDelayMs: 11,
    dampingHz: 3400,
    proximityBoostDb: 2.2,
  },
  dry: {
    id: 'dry',
    label: '無響',
    decaySec: 0.08,
    wetGain: 0.0,
    preDelayMs: 0,
    dampingHz: 2800,
    proximityBoostDb: 2.0,
  },
};

/**
 * File / Blob から ArrayBuffer を取得する（古いブラウザ向け FileReader フォールバック付き）
 */
function readFileAsArrayBuffer(file) {
  if (typeof file.arrayBuffer === 'function') {
    return file.arrayBuffer();
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('ファイルの読み込みに失敗しました'));
    reader.readAsArrayBuffer(file);
  });
}

/**
 * decodeAudioData の Promise / コールバック両対応ラッパー
 */
function decodeAudioBufferSafe(audioContext, arrayBuffer) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const onSuccess = (buffer) => {
      if (!settled) {
        settled = true;
        resolve(buffer);
      }
    };
    const onError = (err) => {
      if (!settled) {
        settled = true;
        reject(err || new Error('音声データのデコードに失敗しました'));
      }
    };

    try {
      const maybePromise = audioContext.decodeAudioData(
        arrayBuffer,
        onSuccess,
        onError
      );
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then(onSuccess, onError);
      }
    } catch (err) {
      onError(err);
    }
  });
}

/**
 * 吸音された静かな部屋・天蓋の繊細な初期反射 IR を生成
 * ConvolverNode.normalize = false 前提で、お風呂のような長い残響を避け、
 * 頭外定位に必要なごく短い初期反射と柔らかな減衰のみを作る
 */
function createRoomImpulseResponse(ctx, preset) {
  const sr = ctx.sampleRate || 44100;
  const duration = Math.max(0.08, preset.decaySec);
  const length = Math.floor(sr * duration);
  const buffer = ctx.createBuffer(2, length, sr);

  const preDelaySamples = Math.floor((preset.preDelayMs / 1000) * sr);

  // ごく控えめな左右非対称の初期反射タップ（壁・天井の気配のみ）
  const earlyTapsL = [
    { ms: 5.4, gain: 0.14 },
    { ms: 10.7, gain: -0.10 },
    { ms: 17.2, gain: 0.07 },
    { ms: 24.8, gain: -0.045 },
  ];
  const earlyTapsR = [
    { ms: 6.8, gain: -0.13 },
    { ms: 12.4, gain: 0.095 },
    { ms: 19.5, gain: -0.065 },
    { ms: 27.9, gain: 0.04 },
  ];

  // 簡易1次ローパス係数（高域を早めに落として浴室感を防ぐ）
  const rc = 1 / (2 * Math.PI * preset.dampingHz);
  const dt = 1 / sr;
  const lpAlpha = dt / (rc + dt);

  for (let ch = 0; ch < 2; ch++) {
    const data = buffer.getChannelData(ch);
    const taps = ch === 0 ? earlyTapsL : earlyTapsR;

    for (const tap of taps) {
      const idx = preDelaySamples + Math.floor((tap.ms / 1000) * sr);
      if (idx > 0 && idx < length) {
        data[idx] += tap.gain;
      }
    }

    // 拡散残響テールはごく薄く、急峻に減衰させる
    let lpState = 0;
    const tailStart = preDelaySamples + Math.floor(0.014 * sr);
    for (let i = tailStart; i < length; i++) {
      const progress = (i - tailStart) / Math.max(1, length - tailStart);
      const attack = Math.min(1, (i - tailStart) / (sr * 0.018));
      const decay = Math.pow(1 - progress, 4.5);
      const white = Math.random() * 2 - 1;
      lpState += lpAlpha * (white - lpState);
      data[i] += lpState * attack * decay * 0.045;
    }
  }

  return buffer;
}

export class SpatialAudioEngine {
  constructor() {
    /** @type {AudioContext | null} */
    this.ctx = null;
    /** @type {GainNode | null} */
    this.masterGain = null;
    /** @type {DynamicsCompressorNode | null} */
    this.limiter = null;
    /** @type {ConvolverNode | null} */
    this.roomConvolver = null;
    /** @type {GainNode | null} */
    this.reverbReturnGain = null;

    this.roomPresetId = 'chamber';
    this.masterVolume = 0.85;
    this.isPlaying = false;
    this.playStartContextTime = 0;
    this.playbackOffset = 0;

    /** @type {Array<object>} */
    this.tracks = [];

    this.listenerYaw = 0;
    this.listenerPitch = 0;
  }

  /**
   * AudioContext を初期化し、立体音響バス（HRTF + 空間反射 + リミッター）を構築
   */
  ensureContext() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) {
        throw new Error('このブラウザは Web Audio API に対応していません');
      }
      this.ctx = new AudioCtx();

      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.masterVolume;

      // 複数音源や耳元近接ブースト時の音割れを防ぐソフトリミッター
      this.limiter = this.ctx.createDynamicsCompressor();
      this.limiter.threshold.value = -3.0;
      this.limiter.knee.value = 12.0;
      this.limiter.ratio.value = 6.0;
      this.limiter.attack.value = 0.005;
      this.limiter.release.value = 0.12;

      this.masterGain.connect(this.limiter);
      this.limiter.connect(this.ctx.destination);

      // 空間初期反射・残響バス（normalize=false で自動増幅による過剰残響を防止）
      this.roomConvolver = this.ctx.createConvolver();
      this.roomConvolver.normalize = false;
      this.reverbReturnGain = this.ctx.createGain();
      this.roomConvolver.connect(this.reverbReturnGain);
      this.reverbReturnGain.connect(this.masterGain);

      this.applyRoomPreset(this.roomPresetId);
      this.applyListenerOrientation();
    }
    return this.ctx;
  }

  /**
   * 音響空間プリセットを切り替え
   */
  setRoomPreset(presetId) {
    if (!ROOM_PRESETS[presetId]) return;
    this.roomPresetId = presetId;
    if (this.ctx) {
      this.applyRoomPreset(presetId);
      // 近接効果やセンド量を全トラックへ即時反映
      for (const track of this.tracks) {
        this.applyTrackPosition(track, track.currentPos);
      }
    }
  }

  applyRoomPreset(presetId) {
    const preset = ROOM_PRESETS[presetId] || ROOM_PRESETS.chamber;
    if (!this.ctx || !this.roomConvolver || !this.reverbReturnGain) return;

    this.roomConvolver.buffer = createRoomImpulseResponse(this.ctx, preset);
    this.reverbReturnGain.gain.setTargetAtTime(preset.wetGain, this.ctx.currentTime, 0.04);
  }

  /**
   * AudioContext を resume する（デコード前や再生前に必ず呼ぶ）
   */
  async resumeContext(timeoutMs = 500) {
    const ctx = this.ensureContext();
    if (ctx.state === 'running') return true;
    if (ctx.state === 'closed') return false;

    try {
      await Promise.race([
        ctx.resume(),
        new Promise((resolve) => setTimeout(resolve, timeoutMs)),
      ]);
    } catch (_) {}
    return ctx.state === 'running';
  }

  /**
   * 音声ファイルを読み込み、デコードしてトラックとして登録する
   */
  async addAudioFile(file) {
    if (!file) {
      throw new Error('ファイルが選択されていません');
    }
    if (file.size === 0) {
      throw new Error('ファイルサイズが0バイトです');
    }

    const ctx = this.ensureContext();
    await this.resumeContext(600);

    let decodeCtx = ctx;
    if (ctx.state === 'suspended') {
      const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      if (OfflineCtx) {
        decodeCtx = new OfflineCtx(1, 1, ctx.sampleRate || 44100);
      }
    }

    let rawBuffer;
    try {
      rawBuffer = await readFileAsArrayBuffer(file);
    } catch (_) {
      throw new Error('端末からファイルデータを読み取れませんでした');
    }

    if (!rawBuffer || rawBuffer.byteLength === 0) {
      throw new Error('ファイルの内容が空でした');
    }

    let audioBuffer;
    try {
      audioBuffer = await decodeAudioBufferSafe(decodeCtx, rawBuffer.slice(0));
    } catch (err) {
      const msg = err && err.message ? err.message : '';
      if (/decode|unable|encoding|format|unsupported/i.test(msg)) {
        throw new Error('このブラウザでデコードできない音声形式、またはファイルが破損しています');
      }
      throw new Error('音声としてデコードできませんでした（MP3 / WAV / M4A 等をお試しください）');
    } finally {
      rawBuffer = null;
    }

    if (!audioBuffer || audioBuffer.duration <= 0) {
      throw new Error('再生可能な音声データが含まれていません');
    }

    const index = this.tracks.length;
    const defaultAzimuths = [0, -60, 60, -120, 120, 180];
    const initAzimuth = defaultAzimuths[index % defaultAzimuths.length];
    const color = TRACK_COLORS[index % TRACK_COLORS.length];
    const baseName = file.name.replace(/\.[^/.]+$/, '') || file.name;

    // 1. 個別音量ノード
    const gainNode = ctx.createGain();
    gainNode.gain.value = 1.0;

    // 2. 耳元近接効果フィルタ（Low-shelf 165Hz：耳元で温かい低域を増強）
    const proximityFilter = ctx.createBiquadFilter();
    proximityFilter.type = 'lowshelf';
    proximityFilter.frequency.value = 165;
    proximityFilter.gain.value = 0;

    // 3. 距離空気吸収 ＋ 背面耳介遮蔽フィルタ（Lowpass）
    const airFilter = ctx.createBiquadFilter();
    airFilter.type = 'lowpass';
    airFilter.frequency.value = 18000;
    airFilter.Q.value = 0.5;

    // 4. 仰角（上下）ピンナ補正フィルタ（Peaking 7.6kHz）
    const elevationFilter = ctx.createBiquadFilter();
    elevationFilter.type = 'peaking';
    elevationFilter.frequency.value = 7600;
    elevationFilter.Q.value = 1.1;
    elevationFilter.gain.value = 0;

    // 5. HRTF PannerNode
    const pannerNode = this.createHrtfPanner(ctx);

    // 6. 距離連動の空間リバーブセンド（遠いほど空間響きの比率が増える）
    const reverbSendGain = ctx.createGain();
    reverbSendGain.gain.value = 0.25;

    // 接続：ドライ立体経路
    gainNode.connect(proximityFilter);
    proximityFilter.connect(airFilter);
    airFilter.connect(elevationFilter);
    elevationFilter.connect(pannerNode);
    pannerNode.connect(this.masterGain);

    // 接続：空間反射センド経路（空気減衰後の音を送ることで自然な奥行きに）
    airFilter.connect(reverbSendGain);
    reverbSendGain.connect(this.roomConvolver);

    const trajectory = new TrajectoryStore({
      azimuth: initAzimuth,
      elevation: 0,
      distance: 1.2,
    });

    const track = {
      id: `track-${trackIdCounter++}`,
      name: baseName,
      fileName: file.name,
      duration: audioBuffer.duration,
      originalBuffer: audioBuffer,
      whisperBuffer: null,
      whisperRenderedAmount: null,
      whisperEnabled: false,
      whisperAmount: 100,
      whisperProcessing: false,
      whisperAbort: null,
      audioBuffer,
      volume: 1.0,
      muted: false,
      loop: true,
      color,
      trajectory,
      gainNode,
      proximityFilter,
      airFilter,
      elevationFilter,
      pannerNode,
      reverbSendGain,
      sourceNode: null,
      currentPos: trajectory.getPositionAt(0),
    };

    this.applyTrackPosition(track, track.currentPos);
    this.tracks.push(track);

    if (this.isPlaying) {
      this.startTrackSource(track, this.getCurrentTime());
    }

    return track;
  }

  /**
   * HRTF 立体音響用 PannerNode を作成
   * refDistance を 0.35m（耳元）に設定し、耳元から離れたときの遠近コントラストを鮮明に
   */
  createHrtfPanner(ctx) {
    const panner = ctx.createPanner();
    panner.panningModel = 'HRTF';
    panner.distanceModel = 'inverse';
    panner.refDistance = 0.38;
    panner.maxDistance = 12.0;
    panner.rolloffFactor = 1.45;
    panner.coneInnerAngle = 360;
    panner.coneOuterAngle = 360;
    panner.coneOuterGain = 0;
    return panner;
  }

  stopTrackSource(track) {
    if (track.sourceNode) {
      try {
        track.sourceNode.onended = null;
        track.sourceNode.stop();
      } catch (_) {}
      try {
        track.sourceNode.disconnect();
      } catch (_) {}
      track.sourceNode = null;
    }
  }

  startTrackSource(track, globalTime) {
    this.stopTrackSource(track);
    if (!this.ctx || !track.audioBuffer) return;

    const duration = track.duration;
    if (duration <= 0) return;

    let offset = globalTime;
    if (track.loop) {
      offset = ((globalTime % duration) + duration) % duration;
    } else if (offset >= duration) {
      return;
    }

    const source = this.ctx.createBufferSource();
    source.buffer = track.audioBuffer;
    source.loop = track.loop;
    source.loopStart = 0;
    source.loopEnd = duration;
    source.connect(track.gainNode);

    source.onended = () => {
      if (track.sourceNode === source) {
        track.sourceNode = null;
      }
    };

    try {
      source.start(0, offset);
      track.sourceNode = source;
    } catch (_) {
      track.sourceNode = null;
    }
  }

  removeTrack(trackId) {
    const idx = this.tracks.findIndex((t) => t.id === trackId);
    if (idx === -1) return false;
    const [track] = this.tracks.splice(idx, 1);

    if (track.whisperAbort) {
      track.whisperAbort.abort();
      track.whisperAbort = null;
    }
    this.stopTrackSource(track);
    try {
      track.gainNode?.disconnect();
      track.proximityFilter?.disconnect();
      track.airFilter?.disconnect();
      track.elevationFilter?.disconnect();
      track.pannerNode?.disconnect();
      track.reverbSendGain?.disconnect();
    } catch (_) {}

    track.gainNode = null;
    track.proximityFilter = null;
    track.airFilter = null;
    track.elevationFilter = null;
    track.pannerNode = null;
    track.reverbSendGain = null;
    track.originalBuffer = null;
    track.whisperBuffer = null;
    track.audioBuffer = null;

    if (this.tracks.length === 0) {
      this.pause();
      this.playbackOffset = 0;
    }
    return true;
  }

  dispose() {
    this.pause();
    for (const track of this.tracks) {
      if (track.whisperAbort) {
        track.whisperAbort.abort();
        track.whisperAbort = null;
      }
      this.stopTrackSource(track);
      try {
        track.gainNode?.disconnect();
        track.proximityFilter?.disconnect();
        track.airFilter?.disconnect();
        track.elevationFilter?.disconnect();
        track.pannerNode?.disconnect();
        track.reverbSendGain?.disconnect();
      } catch (_) {}
      track.originalBuffer = null;
      track.whisperBuffer = null;
      track.audioBuffer = null;
    }
    this.tracks = [];
    if (this.ctx && this.ctx.state !== 'closed') {
      this.ctx.close().catch(() => {});
    }
    this.ctx = null;
  }

  getTotalDuration() {
    if (this.tracks.length === 0) return 0;
    return this.tracks.reduce((max, t) => Math.max(max, t.duration), 0);
  }

  getCurrentTime() {
    if (!this.isPlaying || !this.ctx) {
      return this.playbackOffset;
    }
    const elapsed = Math.max(0, this.ctx.currentTime - this.playStartContextTime);
    const total = this.getTotalDuration();
    if (total <= 0) return 0;

    const rawTime = this.playbackOffset + elapsed;
    const anyLoop = this.tracks.some((t) => t.loop);
    if (anyLoop) {
      return rawTime % total;
    }
    if (rawTime >= total) {
      this.pause();
      this.playbackOffset = total;
      return total;
    }
    return rawTime;
  }

  getTrackTime(track, globalTime = this.getCurrentTime()) {
    if (track.duration <= 0) return 0;
    if (track.loop) {
      return ((globalTime % track.duration) + track.duration) % track.duration;
    }
    return Math.min(globalTime, track.duration);
  }

  async play() {
    if (this.tracks.length === 0) return false;
    const ctx = this.ensureContext();
    await this.resumeContext(800);

    const total = this.getTotalDuration();
    if (this.playbackOffset >= total && total > 0) {
      this.playbackOffset = 0;
    }

    this.playStartContextTime = ctx.currentTime;
    this.isPlaying = true;

    for (const track of this.tracks) {
      this.startTrackSource(track, this.playbackOffset);
    }
    this.updateSpatialPositions(this.playbackOffset);
    return true;
  }

  pause() {
    if (!this.isPlaying) return;
    this.playbackOffset = this.getCurrentTime();
    this.isPlaying = false;
    for (const track of this.tracks) {
      this.stopTrackSource(track);
    }
  }

  async togglePlay() {
    if (this.isPlaying) {
      this.pause();
      return false;
    }
    return this.play();
  }

  seek(timeSec) {
    const total = this.getTotalDuration();
    const clamped = total > 0 ? Math.max(0, Math.min(timeSec, total)) : 0;
    this.playbackOffset = clamped;

    if (this.isPlaying && this.ctx) {
      this.playStartContextTime = this.ctx.currentTime;
      for (const track of this.tracks) {
        this.startTrackSource(track, clamped);
      }
    }
    this.updateSpatialPositions(clamped);
    return clamped;
  }

  async restartFromBeginning() {
    this.playbackOffset = 0;
    if (this.isPlaying) {
      this.seek(0);
      return true;
    }
    return this.play();
  }

  setMasterVolume(vol) {
    this.masterVolume = Math.max(0, Math.min(1.5, vol));
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(this.masterVolume, this.ctx.currentTime, 0.02);
    }
  }

  setTrackVolume(track, vol) {
    track.volume = Math.max(0, Math.min(1.5, vol));
    this.applyTrackGain(track);
  }

  setTrackMuted(track, muted) {
    track.muted = Boolean(muted);
    this.applyTrackGain(track);
  }

  applyTrackGain(track) {
    if (!track.gainNode || !this.ctx) return;
    const target = track.muted ? 0 : track.volume;
    track.gainNode.gain.setTargetAtTime(target, this.ctx.currentTime, 0.02);
  }

  setTrackLoop(track, loop) {
    track.loop = Boolean(loop);
    if (track.sourceNode) {
      track.sourceNode.loop = track.loop;
    } else if (this.isPlaying && track.loop) {
      this.startTrackSource(track, this.getCurrentTime());
    }
  }

  /**
   * 音源のささやき声変換（ON/OFF・ささやき度）を非破壊で切り替える
   * 元の AudioBuffer を保持し、必要時のみ LPC 合成を実行する
   */
  async setTrackWhisper(track, enabled, amount = track.whisperAmount, onProgress = null) {
    if (!track || !track.originalBuffer) return false;

    const nextAmount = clamp(Math.round(amount), 50, 100);
    track.whisperAmount = nextAmount;

    // 進行中の変換があればキャンセル
    if (track.whisperAbort) {
      track.whisperAbort.abort();
      track.whisperAbort = null;
      track.whisperProcessing = false;
    }

    if (!enabled) {
      track.whisperEnabled = false;
      track.audioBuffer = track.originalBuffer;
      if (this.isPlaying) {
        this.startTrackSource(track, this.getCurrentTime());
      }
      return true;
    }

    // 同じささやき度で変換済みキャッシュがあれば即時適用
    if (track.whisperBuffer && track.whisperRenderedAmount === nextAmount) {
      track.whisperEnabled = true;
      track.audioBuffer = track.whisperBuffer;
      if (this.isPlaying) {
        this.startTrackSource(track, this.getCurrentTime());
      }
      return true;
    }

    const ctx = this.ensureContext();
    const controller = new AbortController();
    track.whisperAbort = controller;
    track.whisperProcessing = true;
    track.whisperEnabled = true;

    try {
      const converted = await createWhisperBuffer(
        ctx,
        track.originalBuffer,
        { whisperAmount: nextAmount },
        onProgress,
        controller.signal
      );

      // 削除やキャンセルが起きていないか確認
      if (controller.signal.aborted || !this.tracks.includes(track)) {
        return false;
      }

      track.whisperBuffer = converted;
      track.whisperRenderedAmount = nextAmount;
      track.audioBuffer = converted;

      if (this.isPlaying) {
        this.startTrackSource(track, this.getCurrentTime());
      }
      return true;
    } catch (err) {
      if (err && err.name === 'AbortError') {
        return false;
      }
      track.whisperEnabled = false;
      track.audioBuffer = track.originalBuffer;
      throw err;
    } finally {
      if (track.whisperAbort === controller) {
        track.whisperAbort = null;
        track.whisperProcessing = false;
      }
    }
  }

  /**
   * 1トラックの 3D 位置と音響心理学フィルタ（近接・空気減衰・背面遮蔽・上下感・距離リバーブ）を反映
   */
  applyTrackPosition(track, pos) {
    track.currentPos = { ...pos };
    if (!track.pannerNode || !this.ctx) return;

    const { x, y, z } = sphericalToCartesian(pos.azimuth, pos.elevation, pos.distance);
    const t = this.ctx.currentTime;
    const p = track.pannerNode;

    // 1. HRTF Panner 座標
    if (p.positionX && typeof p.positionX.setTargetAtTime === 'function') {
      p.positionX.setTargetAtTime(x, t, 0.015);
      p.positionY.setTargetAtTime(y, t, 0.015);
      p.positionZ.setTargetAtTime(z, t, 0.015);
    } else if (typeof p.setPosition === 'function') {
      p.setPosition(x, y, z);
    }

    // リスナーの前方ベクトルとの内積から、正面(+1)〜背面(-1)の度合いを算出
    const o = viewAnglesToOrientation(this.listenerYaw, this.listenerPitch);
    const dist = Math.max(0.2, pos.distance);
    const nx = x / dist;
    const ny = y / dist;
    const nz = z / dist;
    const frontDot = clamp(nx * o.forwardX + ny * o.forwardY + nz * o.forwardZ, -1, 1);
    const upDot = clamp(nx * o.upX + ny * o.upY + nz * o.upZ, -1, 1);

    const preset = ROOM_PRESETS[this.roomPresetId] || ROOM_PRESETS.chamber;

    // 2. 近接効果（0.2m〜0.75m の耳元で低域を温かく持ち上げ、囁きの近さを演出）
    if (track.proximityFilter) {
      const proximity = clamp((0.8 - dist) / 0.6, 0, 1);
      const boostDb = proximity * proximity * preset.proximityBoostDb;
      track.proximityFilter.gain.setTargetAtTime(boostDb, t, 0.025);
    }

    // 3. 空気吸収（距離）＋ 背面遮蔽（耳介による後ろ側の自然な高域減衰）
    if (track.airFilter) {
      // 距離によるカットオフ（0.2m: 20kHz → 2.0m: 約6.4kHz）
      const distNorm = clamp((dist - 0.2) / 1.8, 0, 1);
      const airCutoff = 20000 * Math.pow(0.32, distNorm);

      // 背面度合い（frontDot < 0 のとき最大 0.58 倍まで高域を緩やかに落とす）
      const backFactor = frontDot < 0 ? 1 + frontDot * 0.42 : 1;
      const targetHz = clamp(airCutoff * backFactor, 3200, 20000);
      track.airFilter.frequency.setTargetAtTime(targetHz, t, 0.025);
    }

    // 4. 仰角（上下）のピンナ帯域補正（上方向は7.6kHzをわずかに明るく、下方向は落ち着かせる）
    if (track.elevationFilter) {
      const elGainDb = upDot * 2.4;
      track.elevationFilter.gain.setTargetAtTime(elGainDb, t, 0.025);
    }

    // 5. Direct-to-Reverb 比の動的制御（耳元ではほぼゼロ、2.0mにかけて控えめに空間の気配を足す）
    if (track.reverbSendGain) {
      const distNorm = clamp((dist - 0.2) / 1.8, 0, 1);
      const sendLevel = 0.02 + Math.pow(distNorm, 0.9) * 0.32;
      track.reverbSendGain.gain.setTargetAtTime(sendLevel, t, 0.03);
    }
  }

  updateSpatialPositions(globalTime = this.getCurrentTime(), skipTrackId = null) {
    for (const track of this.tracks) {
      if (track.id === skipTrackId) continue;
      const trackTime = this.getTrackTime(track, globalTime);
      const pos = track.trajectory.getPositionAt(trackTime);
      this.applyTrackPosition(track, pos);
    }
  }

  setListenerOrientation(yawDeg, pitchDeg) {
    this.listenerYaw = yawDeg;
    this.listenerPitch = pitchDeg;
    this.applyListenerOrientation();

    // 視点の回転に合わせて背面遮蔽・上下補正も即座に再計算
    for (const track of this.tracks) {
      this.applyTrackPosition(track, track.currentPos);
    }
  }

  applyListenerOrientation() {
    if (!this.ctx) return;
    const listener = this.ctx.listener;
    const o = viewAnglesToOrientation(this.listenerYaw, this.listenerPitch);
    const t = this.ctx.currentTime;

    if (listener.forwardX && typeof listener.forwardX.setTargetAtTime === 'function') {
      listener.forwardX.setTargetAtTime(o.forwardX, t, 0.015);
      listener.forwardY.setTargetAtTime(o.forwardY, t, 0.015);
      listener.forwardZ.setTargetAtTime(o.forwardZ, t, 0.015);
      listener.upX.setTargetAtTime(o.upX, t, 0.015);
      listener.upY.setTargetAtTime(o.upY, t, 0.015);
      listener.upZ.setTargetAtTime(o.upZ, t, 0.015);
    } else if (typeof listener.setOrientation === 'function') {
      listener.setOrientation(
        o.forwardX, o.forwardY, o.forwardZ,
        o.upX, o.upY, o.upZ
      );
    }
  }
}
