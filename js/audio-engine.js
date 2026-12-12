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
  TRACK_SHAPES,
  DEG_TO_RAD,
  clamp,
} from './trajectory.js?v=23';

let trackIdCounter = 1;

/**
 * 音響空間プリセット定義（3Dイメージソース初期反射＋ベルベットノイズ拡散モデル）
 * - normal: 通常（静かな部屋の自然な初期反射）
 * - dry: 無反響（残響なし・HRTFのみ）
 * - bath: 浴室（タイル張りの透明感ある自然な反響・過剰な残響を抑制）
 * - futon: 布団の中（狭く柔らかい吸音・高域の優しい籠もりと近接感）
 */
export const ROOM_PRESETS = {
  normal: {
    id: 'normal',
    label: '通常',
    roomDim: [4.2, 2.7, 5.0], // 幅・高さ・奥行き(m)
    decaySec: 0.32,
    wetGain: 0.16,
    preDelayMs: 6,
    dampingHz: 3200,
    proximityBoostDb: 3.0,
    maxAirHz: 20000,
    minSend: 0.03,
    maxSend: 0.34,
    tailScale: 0.055,
    earlyScale: 0.85,
    decayPower: 3.8,
  },
  dry: {
    id: 'dry',
    label: '無反響',
    roomDim: [3.0, 2.4, 3.0],
    decaySec: 0.08,
    wetGain: 0.0,
    preDelayMs: 0,
    dampingHz: 3000,
    proximityBoostDb: 2.0,
    maxAirHz: 20000,
    minSend: 0.0,
    maxSend: 0.0,
    tailScale: 0.0,
    earlyScale: 0.0,
    decayPower: 4.5,
  },
  bath: {
    id: 'bath',
    label: '浴室',
    roomDim: [2.2, 2.3, 2.6], // 実際の浴室サイズに近い反射間隔
    decaySec: 1.35,
    wetGain: 0.62,
    preDelayMs: 9,
    dampingHz: 5400,
    proximityBoostDb: 2.4,
    maxAirHz: 20000,
    minSend: 0.28,
    maxSend: 0.68,
    tailScale: 0.20,
    earlyScale: 1.75,
    decayPower: 2.1,
  },
  futon: {
    id: 'futon',
    label: '布団の中',
    roomDim: [0.9, 0.6, 1.4], // 極めて狭い布空間
    decaySec: 0.12,
    wetGain: 0.09,
    preDelayMs: 2,
    dampingHz: 1400,
    proximityBoostDb: 5.0,
    maxAirHz: 4600,
    minSend: 0.08,
    maxSend: 0.22,
    tailScale: 0.03,
    earlyScale: 0.6,
    decayPower: 4.8,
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
 * 3Dイメージソース初期反射 ＋ ベルベットノイズ（Velvet Noise）による自然な空間 IR 生成
 * - ホワイトノイズ由来のざらつき・金属感を排除し、透明感と実在感のある部屋響きを作る
 * - 120Hz 付近の低域こもりを抑える 1次ハイパス ＋ 高域空気減衰の 2段ローパスを適用
 */
function createRoomImpulseResponse(ctx, preset) {
  const sr = ctx.sampleRate || 44100;
  const duration = Math.max(0.08, preset.decaySec);
  const length = Math.floor(sr * duration);
  const buffer = ctx.createBuffer(2, length, sr);

  if (preset.wetGain <= 0) return buffer;

  const preDelaySamples = Math.floor((preset.preDelayMs / 1000) * sr);
  const [roomW, roomH, roomD] = preset.roomDim || [4.0, 2.6, 4.8];
  const speedOfSound = 343.0;
  const earlyScale = preset.earlyScale ?? 1.0;
  const tailScale = preset.tailScale ?? 0.05;
  const decayPower = preset.decayPower ?? 3.5;

  // 簡易2段ローパス & 低域スッキリ用ハイパス係数
  const dt = 1 / sr;
  const rcLp = 1 / (2 * Math.PI * preset.dampingHz);
  const lpAlpha = dt / (rcLp + dt);
  const rcHp = 1 / (2 * Math.PI * 130);
  const hpAlpha = rcHp / (rcHp + dt);

  // 決定論的な擬似乱数（プリセット切替ごとに質感がブレない）
  let seed = preset.id === 'bath' ? 1337 : preset.id === 'futon' ? 4242 : 777;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  for (let ch = 0; ch < 2; ch++) {
    const raw = new Float32Array(length);
    const earOffsetX = ch === 0 ? -0.09 : 0.09;

    // 1. 3D イメージソース法による 1次〜2次壁面反射タップ
    for (let nx = -2; nx <= 2; nx++) {
      for (let ny = -1; ny <= 2; ny++) {
        for (let nz = -2; nz <= 2; nz++) {
          const order = Math.abs(nx) + Math.abs(ny) + Math.abs(nz);
          if (order === 0 || order > 2) continue;
          const dx = nx * roomW + earOffsetX;
          const dy = ny * roomH;
          const dz = nz * roomD;
          const dist = Math.hypot(dx, dy, dz);
          const delayIdx = preDelaySamples + Math.floor((dist / speedOfSound) * sr);
          if (delayIdx > 0 && delayIdx < length) {
            const polarity = ((order + ch) % 2 === 0 ? 1 : -1);
            const atten = (0.14 * earlyScale) / (1 + dist * 0.65);
            raw[delayIdx] += polarity * atten;
          }
        }
      }
    }

    // 2. ベルベットノイズ（疎な±1パルス列）による滑らかで濁りのない後期残響
    const gridSamples = Math.max(12, Math.floor(sr / 2200)); // 約2200パルス/秒（滑らかさの黄金比）
    const tailStart = preDelaySamples + Math.floor(0.012 * sr);
    for (let blockStart = tailStart; blockStart < length; blockStart += gridSamples) {
      const pulseIdx = blockStart + Math.floor(nextRand() * gridSamples);
      if (pulseIdx >= length) break;
      const progress = (pulseIdx - tailStart) / Math.max(1, length - tailStart);
      const attack = Math.min(1, (pulseIdx - tailStart) / (sr * 0.025));
      const env = Math.pow(1 - progress, decayPower) * attack;
      const sign = nextRand() < 0.5 ? 1 : -1;
      raw[pulseIdx] += sign * env * tailScale * 1.4;
    }

    // 3. 2段ローパス（高域の自然な空気吸収）＋ ハイパス（低域のこもり除去）
    const out = buffer.getChannelData(ch);
    let lp1 = 0;
    let lp2 = 0;
    let hpOut = 0;
    let hpPrevIn = 0;
    for (let i = 0; i < length; i++) {
      const x = raw[i];
      lp1 += lpAlpha * (x - lp1);
      lp2 += lpAlpha * (lp1 - lp2);
      hpOut = hpAlpha * (hpOut + lp2 - hpPrevIn);
      hpPrevIn = lp2;
      out[i] = hpOut;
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

    this.roomPresetId = 'normal';
    this.roomIntensity = 0.65; // エフェクトの強さ (0.0 〜 1.0, デフォルト65%)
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
   * 編集全体の Undo 用スナップショットを作成（AudioBuffer は参照共有で軽量）
   */
  captureSnapshot() {
    return this.tracks.map((t) => ({
      id: t.id,
      name: t.name,
      fileName: t.fileName,
      duration: t.duration,
      trimStart: t.trimStart ?? 0,
      trimEnd: t.trimEnd ?? t.duration,
      startTime: t.startTime ?? 0,
      audioBuffer: t.audioBuffer,
      volume: t.volume,
      muted: t.muted,
      loop: t.loop,
      color: t.color,
      shape: t.shape || 'circle',
      basePos: { ...t.trajectory.basePos },
      points: t.trajectory.points.map((p) => ({ ...p })),
    }));
  }

  /**
   * スナップショットから全トラック（クリップ削除・分割・トリム・位置・軌跡）を復元
   */
  restoreSnapshot(snapshotTracks) {
    if (!Array.isArray(snapshotTracks)) return false;
    const ctx = this.ensureContext();
    const wasPlaying = this.isPlaying;
    const nowTime = this.getCurrentTime();

    // 既存トラックのノードを安全に停止・切断
    for (const old of this.tracks) {
      this.stopTrackSource(old);
      try {
        old.gainNode?.disconnect();
        old.proximityFilter?.disconnect();
        old.airFilter?.disconnect();
        old.elevationFilter?.disconnect();
        old.pannerNode?.disconnect();
        old.reverbSendGain?.disconnect();
      } catch (_) {}
    }

    this.tracks = [];

    for (const item of snapshotTracks) {
      if (!item.audioBuffer) continue;

      const gainNode = ctx.createGain();
      gainNode.gain.value = item.muted ? 0 : item.volume;

      const proximityFilter = ctx.createBiquadFilter();
      proximityFilter.type = 'lowshelf';
      proximityFilter.frequency.value = 165;

      const airFilter = ctx.createBiquadFilter();
      airFilter.type = 'lowpass';
      airFilter.frequency.value = 18000;
      airFilter.Q.value = 0.5;

      const elevationFilter = ctx.createBiquadFilter();
      elevationFilter.type = 'peaking';
      elevationFilter.frequency.value = 7600;
      elevationFilter.Q.value = 1.1;

      const pannerNode = this.createHrtfPanner(ctx);
      const reverbSendGain = ctx.createGain();
      reverbSendGain.gain.value = 0.2;

      // 接続：パンニング後の立体音を空間反射へ送ることで左右の定位分離を維持
      gainNode.connect(proximityFilter);
      proximityFilter.connect(airFilter);
      airFilter.connect(elevationFilter);
      elevationFilter.connect(pannerNode);
      pannerNode.connect(this.masterGain);
      pannerNode.connect(reverbSendGain);
      reverbSendGain.connect(this.roomConvolver);

      const trajectory = new TrajectoryStore(item.basePos);
      trajectory.points = item.points.map((p) => ({ ...p }));

      const track = {
        id: item.id,
        name: item.name,
        fileName: item.fileName,
        duration: item.duration,
        trimStart: item.trimStart,
        trimEnd: item.trimEnd,
        startTime: item.startTime,
        audioBuffer: item.audioBuffer,
        volume: item.volume,
        muted: item.muted,
        loop: item.loop,
        color: item.color,
        shape: item.shape,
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

      const lt = this.getTrackTime(track, nowTime);
      track.currentPos = trajectory.getPositionAt(lt);
      this.applyTrackPosition(track, track.currentPos);
      this.tracks.push(track);
    }

    if (this.tracks.length === 0) {
      this.pause();
      this.playbackOffset = 0;
    } else if (wasPlaying) {
      const clamped = Math.min(nowTime, this.getTotalDuration());
      this.playbackOffset = clamped;
      this.playStartContextTime = ctx.currentTime;
      for (const t of this.tracks) {
        this.startTrackSource(t, clamped);
      }
    }
    return true;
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
      for (const track of this.tracks) {
        this.applyTrackPosition(track, track.currentPos);
      }
    }
  }

  /**
   * 空間エフェクトの強さを設定 (0.0 〜 1.0)
   */
  setRoomIntensity(intensity) {
    this.roomIntensity = clamp(intensity, 0, 1);
    const preset = ROOM_PRESETS[this.roomPresetId] || ROOM_PRESETS.normal;
    if (this.ctx && this.reverbReturnGain) {
      const scaledWet = preset.wetGain * (this.roomIntensity * 1.45);
      this.reverbReturnGain.gain.setTargetAtTime(scaledWet, this.ctx.currentTime, 0.03);
      for (const track of this.tracks) {
        this.applyTrackPosition(track, track.currentPos);
      }
    }
  }

  applyRoomPreset(presetId) {
    const preset = ROOM_PRESETS[presetId] || ROOM_PRESETS.normal;
    if (!this.ctx || !this.roomConvolver || !this.reverbReturnGain) return;

    this.roomConvolver.buffer = createRoomImpulseResponse(this.ctx, preset);
    const scaledWet = preset.wetGain * (this.roomIntensity * 1.45);
    this.reverbReturnGain.gain.setTargetAtTime(scaledWet, this.ctx.currentTime, 0.04);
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
  async addAudioFile(file, options = {}) {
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

    return this.addAudioArrayBuffer(rawBuffer, file.name, null, options);
  }

  /**
   * URLからサンプル音声を取得して登録する（起動時の初期サンプル用）
   */
  async addAudioFromUrl(url, displayName, fileName = 'sample.mp3', options = {}) {
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`サンプル音源の取得に失敗しました (${res.status})`);
    }
    const rawBuffer = await res.arrayBuffer();
    return this.addAudioArrayBuffer(rawBuffer, fileName, displayName, options);
  }

  /**
   * ArrayBuffer をデコードしてトラックとして登録する共通処理
   */
  async addAudioArrayBuffer(rawBuffer, fileName, customDisplayName = null, options = {}) {
    if (!rawBuffer || rawBuffer.byteLength === 0) {
      throw new Error('ファイルの内容が空でした');
    }

    const ctx = this.ensureContext();
    await this.resumeContext(400);

    let decodeCtx = ctx;
    if (ctx.state === 'suspended') {
      const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      if (OfflineCtx) {
        decodeCtx = new OfflineCtx(1, 1, ctx.sampleRate || 44100);
      }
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

    const index = trackIdCounter - 1;
    const defaultAzimuths = [0, -60, 60, -120, 120, 180];
    const initAzimuth = defaultAzimuths[index % defaultAzimuths.length];
    const color = TRACK_COLORS[index % TRACK_COLORS.length];
    const shape = TRACK_SHAPES[index % TRACK_SHAPES.length];
    const baseName = customDisplayName || fileName.replace(/\.[^/.]+$/, '') || fileName;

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

    // 接続：ドライ立体経路 ＋ パンニング後の空間反射センド（左右定位の分離を保持）
    gainNode.connect(proximityFilter);
    proximityFilter.connect(airFilter);
    airFilter.connect(elevationFilter);
    elevationFilter.connect(pannerNode);
    pannerNode.connect(this.masterGain);
    pannerNode.connect(reverbSendGain);
    reverbSendGain.connect(this.roomConvolver);

    const trajectory = new TrajectoryStore({
      azimuth: initAzimuth,
      elevation: 0,
      distance: 1.2,
    });

    const defaultLoop = options.loop !== undefined ? Boolean(options.loop) : false;

    const track = {
      id: `track-${trackIdCounter++}`,
      name: baseName,
      fileName,
      duration: audioBuffer.duration,
      trimStart: 0,
      trimEnd: audioBuffer.duration,
      startTime: 0,
      audioBuffer,
      volume: 1.0,
      muted: false,
      loop: defaultLoop,
      color,
      shape,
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

  /**
   * クリップの実効再生長（トリミング反映）
   */
  getClipDuration(track) {
    const tStart = Math.max(0, track.trimStart || 0);
    const tEnd = Math.min(track.duration, track.trimEnd ?? track.duration);
    return Math.max(0.05, tEnd - tStart);
  }

  startTrackSource(track, globalTime) {
    this.stopTrackSource(track);
    if (!this.ctx || !track.audioBuffer) return;

    const trimStart = Math.max(0, track.trimStart || 0);
    const trimEnd = Math.min(track.duration, track.trimEnd ?? track.duration);
    const clipDur = Math.max(0.05, trimEnd - trimStart);

    const startTime = Math.max(0, track.startTime || 0);
    const localTime = globalTime - startTime;

    let when = this.ctx.currentTime;
    let offsetInClip = 0;

    if (localTime < 0) {
      when = this.ctx.currentTime + (-localTime);
      offsetInClip = 0;
    } else if (track.loop) {
      offsetInClip = ((localTime % clipDur) + clipDur) % clipDur;
    } else if (localTime >= clipDur) {
      return;
    } else {
      offsetInClip = localTime;
    }

    const source = this.ctx.createBufferSource();
    source.buffer = track.audioBuffer;
    source.loop = track.loop;
    source.loopStart = trimStart;
    source.loopEnd = trimEnd;
    source.connect(track.gainNode);

    source.onended = () => {
      if (track.sourceNode === source) {
        track.sourceNode = null;
      }
    };

    try {
      const startOffset = trimStart + offsetInClip;
      if (track.loop) {
        source.start(when, startOffset);
      } else {
        const remaining = Math.max(0.001, clipDur - offsetInClip);
        source.start(when, startOffset, remaining);
      }
      track.sourceNode = source;
    } catch (_) {
      track.sourceNode = null;
    }
  }

  removeTrack(trackId) {
    const idx = this.tracks.findIndex((t) => t.id === trackId);
    if (idx === -1) return false;
    const [track] = this.tracks.splice(idx, 1);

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
      this.stopTrackSource(track);
      try {
        track.gainNode?.disconnect();
        track.proximityFilter?.disconnect();
        track.airFilter?.disconnect();
        track.elevationFilter?.disconnect();
        track.pannerNode?.disconnect();
        track.reverbSendGain?.disconnect();
      } catch (_) {}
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
    return this.tracks.reduce(
      (max, t) => Math.max(max, (t.startTime || 0) + this.getClipDuration(t)),
      0
    );
  }

  setTrackStartTime(track, startTimeSec) {
    track.startTime = Math.max(0, Math.round(startTimeSec * 100) / 100);
    if (this.isPlaying) {
      this.startTrackSource(track, this.getCurrentTime());
    }
  }

  /**
   * トラックのトリミング範囲を更新する（カット編集）
   */
  setTrackTrim(track, nextTrimStart, nextTrimEnd, nextStartTime = track.startTime) {
    const minLen = 0.1;
    const tStart = clamp(nextTrimStart, 0, Math.max(0, track.duration - minLen));
    const tEnd = clamp(nextTrimEnd, tStart + minLen, track.duration);
    track.trimStart = Math.round(tStart * 1000) / 1000;
    track.trimEnd = Math.round(tEnd * 1000) / 1000;
    track.startTime = Math.max(0, Math.round((nextStartTime || 0) * 1000) / 1000);
    if (this.isPlaying) {
      this.startTrackSource(track, this.getCurrentTime());
    }
  }

  /**
   * 指定したタイムライン時刻でトラックを前半・後半に分割する（カット編集）
   * @returns {object|null} 新しく作られた後半トラック
   */
  splitTrackAt(track, globalTimeSec) {
    if (!track || !this.ctx || !track.audioBuffer) return null;
    const startTime = track.startTime || 0;
    const clipDur = this.getClipDuration(track);
    const localSplit = globalTimeSec - startTime;

    // クリップの端すぎる位置（0.08秒未満）では分割しない
    if (localSplit <= 0.08 || localSplit >= clipDur - 0.08) {
      return null;
    }

    const oldTrimStart = track.trimStart || 0;
    const oldTrimEnd = track.trimEnd ?? track.duration;
    const splitBufferPos = oldTrimStart + localSplit;

    // 軌跡キーフレームを前半・後半に分割
    const splitPos = track.trajectory.getPositionAt(localSplit);
    const secondTrajectory = new TrajectoryStore(splitPos);
    const allPts = track.trajectory.points;
    if (allPts.length > 0) {
      const firstPts = allPts.filter((p) => p.time < localSplit).map((p) => ({ ...p }));
      firstPts.push({ time: Math.round(localSplit * 1000) / 1000, ...splitPos });

      const secondPts = [{ time: 0, ...splitPos }];
      for (const p of allPts) {
        if (p.time > localSplit) {
          secondPts.push({
            ...p,
            time: Math.round((p.time - localSplit) * 1000) / 1000,
          });
        }
      }
      track.trajectory.pushUndoSnapshot();
      track.trajectory.points = firstPts;
      secondTrajectory.points = secondPts;
    }

    // 前半トラックの末尾をカット位置に更新（分割後は非ループにして自然なカット編集に）
    track.trimEnd = Math.round(splitBufferPos * 1000) / 1000;
    track.loop = false;

    // 後半トラック用のオーディオノードを構築（同じ audioBuffer を共有）
    const ctx = this.ctx;
    const gainNode = ctx.createGain();
    gainNode.gain.value = track.muted ? 0 : track.volume;

    const proximityFilter = ctx.createBiquadFilter();
    proximityFilter.type = 'lowshelf';
    proximityFilter.frequency.value = 165;

    const airFilter = ctx.createBiquadFilter();
    airFilter.type = 'lowpass';
    airFilter.frequency.value = 18000;
    airFilter.Q.value = 0.5;

    const elevationFilter = ctx.createBiquadFilter();
    elevationFilter.type = 'peaking';
    elevationFilter.frequency.value = 7600;
    elevationFilter.Q.value = 1.1;

    const pannerNode = this.createHrtfPanner(ctx);
    const reverbSendGain = ctx.createGain();
    reverbSendGain.gain.value = 0.2;

    gainNode.connect(proximityFilter);
    proximityFilter.connect(airFilter);
    airFilter.connect(elevationFilter);
    elevationFilter.connect(pannerNode);
    pannerNode.connect(this.masterGain);
    pannerNode.connect(reverbSendGain);
    reverbSendGain.connect(this.roomConvolver);

    const nextStyleIdx = trackIdCounter - 1;
    const secondTrack = {
      id: `track-${trackIdCounter++}`,
      name: `${track.name} (2)`,
      fileName: track.fileName,
      duration: track.duration,
      trimStart: Math.round(splitBufferPos * 1000) / 1000,
      trimEnd: oldTrimEnd,
      startTime: Math.round(globalTimeSec * 1000) / 1000,
      audioBuffer: track.audioBuffer,
      volume: track.volume,
      muted: track.muted,
      loop: false,
      color: TRACK_COLORS[nextStyleIdx % TRACK_COLORS.length],
      shape: TRACK_SHAPES[nextStyleIdx % TRACK_SHAPES.length],
      trajectory: secondTrajectory,
      gainNode,
      proximityFilter,
      airFilter,
      elevationFilter,
      pannerNode,
      reverbSendGain,
      sourceNode: null,
      currentPos: { ...splitPos },
    };

    this.applyTrackPosition(secondTrack, secondTrack.currentPos);
    const idx = this.tracks.indexOf(track);
    this.tracks.splice(idx + 1, 0, secondTrack);

    if (this.isPlaying) {
      const now = this.getCurrentTime();
      this.startTrackSource(track, now);
      this.startTrackSource(secondTrack, now);
    }

    return secondTrack;
  }

  /**
   * 現在のタイムライン全体（立体音響HRTF・軌跡・空間の響き・カット編集すべて込み）を
   * OfflineAudioContext でステレオ WAV Blob として書き出す
   */
  async exportWavBlob(sampleRate = 44100) {
    const totalDuration = this.getTotalDuration();
    if (this.tracks.length === 0 || totalDuration <= 0) {
      throw new Error('書き出す音源がありません');
    }

    const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!OfflineCtx) {
      throw new Error('このブラウザはオフライン書き出し（OfflineAudioContext）に対応していません');
    }

    const preset = ROOM_PRESETS[this.roomPresetId] || ROOM_PRESETS.normal;
    // 残響の余韻分を末尾に少し足す
    const tailPad = preset.wetGain > 0 ? Math.min(1.5, preset.decaySec) : 0.05;
    const renderDuration = totalDuration + tailPad;
    const totalFrames = Math.ceil(renderDuration * sampleRate);

    const offlineCtx = new OfflineCtx(2, totalFrames, sampleRate);

    const masterGain = offlineCtx.createGain();
    masterGain.gain.value = this.masterVolume;

    const limiter = offlineCtx.createDynamicsCompressor();
    limiter.threshold.value = -3.0;
    limiter.knee.value = 12.0;
    limiter.ratio.value = 6.0;
    limiter.attack.value = 0.005;
    limiter.release.value = 0.12;
    masterGain.connect(limiter);
    limiter.connect(offlineCtx.destination);

    // 空間初期反射・残響バス
    const roomConvolver = offlineCtx.createConvolver();
    roomConvolver.normalize = false;
    roomConvolver.buffer = createRoomImpulseResponse(offlineCtx, preset);
    const reverbReturn = offlineCtx.createGain();
    reverbReturn.gain.value = preset.wetGain * (this.roomIntensity * 1.45);
    roomConvolver.connect(reverbReturn);
    reverbReturn.connect(masterGain);

    // リスナーは正面・水平基準で書き出し
    const listener = offlineCtx.listener;
    if (listener.forwardX) {
      listener.forwardX.setValueAtTime(0, 0);
      listener.forwardY.setValueAtTime(0, 0);
      listener.forwardZ.setValueAtTime(-1, 0);
      listener.upX.setValueAtTime(0, 0);
      listener.upY.setValueAtTime(1, 0);
      listener.upZ.setValueAtTime(0, 0);
    }

    const automationStep = 0.05; // 20Hz で立体軌跡を滑らかにスケジュール

    for (const track of this.tracks) {
      if (track.muted || !track.audioBuffer) continue;

      const trimStart = Math.max(0, track.trimStart || 0);
      const trimEnd = Math.min(track.duration, track.trimEnd ?? track.duration);
      const clipDur = Math.max(0.05, trimEnd - trimStart);
      const startTime = Math.max(0, track.startTime || 0);
      const endTime = track.loop ? totalDuration : Math.min(totalDuration, startTime + clipDur);
      if (endTime <= startTime) continue;

      const gainNode = offlineCtx.createGain();
      gainNode.gain.value = track.volume;

      const proximityFilter = offlineCtx.createBiquadFilter();
      proximityFilter.type = 'lowshelf';
      proximityFilter.frequency.value = 165;

      const airFilter = offlineCtx.createBiquadFilter();
      airFilter.type = 'lowpass';
      airFilter.Q.value = 0.5;

      const elevationFilter = offlineCtx.createBiquadFilter();
      elevationFilter.type = 'peaking';
      elevationFilter.frequency.value = 7600;
      elevationFilter.Q.value = 1.1;

      const pannerNode = this.createHrtfPanner(offlineCtx);
      const reverbSend = offlineCtx.createGain();

      gainNode.connect(proximityFilter);
      proximityFilter.connect(airFilter);
      airFilter.connect(elevationFilter);
      elevationFilter.connect(pannerNode);
      pannerNode.connect(masterGain);
      pannerNode.connect(reverbSend);
      reverbSend.connect(roomConvolver);

      // 軌跡・フィルタをタイムラインに沿ってオートメーション登録
      const hasTraj = track.trajectory.hasTrajectory();
      const times = [startTime];
      if (hasTraj) {
        for (let t = startTime + automationStep; t < endTime; t += automationStep) {
          times.push(t);
        }
        times.push(endTime);
      }

      for (const gt of times) {
        const lt = track.loop
          ? ((gt - startTime) % clipDur + clipDur) % clipDur
          : Math.min(gt - startTime, clipDur);
        const pos = track.trajectory.getPositionAt(lt);
        const { x, y, z } = sphericalToCartesian(pos.azimuth, pos.elevation, pos.distance);

        if (pannerNode.positionX) {
          pannerNode.positionX.setValueAtTime(x, gt);
          pannerNode.positionY.setValueAtTime(y, gt);
          pannerNode.positionZ.setValueAtTime(z, gt);
        }

        const dist = Math.max(0.2, pos.distance);
        const frontDot = clamp(-z / dist, -1, 1);
        const upDot = clamp(y / dist, -1, 1);
        const proximity = clamp((0.8 - dist) / 0.6, 0, 1);
        proximityFilter.gain.setValueAtTime(proximity * proximity * preset.proximityBoostDb, gt);

        const distNorm = clamp((dist - 0.2) / 1.8, 0, 1);
        const maxHz = preset.maxAirHz ?? 20000;
        const airCutoff = maxHz * Math.pow(0.32, distNorm);
        const backFactor = frontDot < 0 ? 1 + frontDot * 0.42 : 1;
        airFilter.frequency.setValueAtTime(clamp(airCutoff * backFactor, 1200, maxHz), gt);

        elevationFilter.gain.setValueAtTime(upDot * 2.4, gt);

        const minSend = preset.minSend ?? 0.02;
        const maxSend = preset.maxSend ?? 0.34;
        reverbSend.gain.setValueAtTime(minSend + Math.pow(distNorm, 0.9) * (maxSend - minSend), gt);
      }

      const source = offlineCtx.createBufferSource();
      source.buffer = track.audioBuffer;
      source.loop = track.loop;
      source.loopStart = trimStart;
      source.loopEnd = trimEnd;
      source.connect(gainNode);

      if (track.loop) {
        source.start(startTime, trimStart);
        source.stop(endTime);
      } else {
        source.start(startTime, trimStart, endTime - startTime);
      }
    }

    const rendered = await offlineCtx.startRendering();
    return audioBufferToWavBlob(rendered);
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
    if (rawTime >= total) {
      if (anyLoop) {
        // タイムライン末尾に達したら全トラックを 0 秒基準で再スケジュール
        const wrapped = rawTime % total;
        this.playbackOffset = wrapped;
        this.playStartContextTime = this.ctx.currentTime;
        for (const t of this.tracks) {
          this.startTrackSource(t, wrapped);
        }
        return wrapped;
      }
      this.pause();
      this.playbackOffset = total;
      return total;
    }
    return rawTime;
  }

  getTrackTime(track, globalTime = this.getCurrentTime()) {
    const clipDur = this.getClipDuration(track);
    if (clipDur <= 0) return 0;
    const localTime = globalTime - (track.startTime || 0);
    if (localTime <= 0) return 0;
    if (track.loop) {
      return ((localTime % clipDur) + clipDur) % clipDur;
    }
    return Math.min(localTime, clipDur);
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
    if (this.isPlaying) {
      // loop 切替時は再生ソースを再構築してクリップ終了後の再生/停止を確実に反映
      this.startTrackSource(track, this.getCurrentTime());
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

    const preset = ROOM_PRESETS[this.roomPresetId] || ROOM_PRESETS.normal;

    // 2. 近接効果（0.2m〜0.75m の耳元で低域を温かく持ち上げ、囁きの近さを演出）
    if (track.proximityFilter) {
      const proximity = clamp((0.8 - dist) / 0.6, 0, 1);
      const boostDb = proximity * proximity * preset.proximityBoostDb;
      track.proximityFilter.gain.setTargetAtTime(boostDb, t, 0.025);
    }

    // 3. 空気吸収（距離）＋ 背面遮蔽 ＋ 空間上限カットオフ（布団の中の籠もりも強さに連動）
    if (track.airFilter) {
      const distNorm = clamp((dist - 0.2) / 1.8, 0, 1);
      const baseMaxHz = preset.maxAirHz ?? 20000;
      const effectiveMaxHz = baseMaxHz < 20000
        ? 20000 - (20000 - baseMaxHz) * this.roomIntensity
        : 20000;
      const airCutoff = effectiveMaxHz * Math.pow(0.32, distNorm);

      const backFactor = frontDot < 0 ? 1 + frontDot * 0.42 : 1;
      const targetHz = clamp(airCutoff * backFactor, 1200, effectiveMaxHz);
      track.airFilter.frequency.setTargetAtTime(targetHz, t, 0.025);
    }

    // 4. 仰角（上下）のピンナ帯域補正
    if (track.elevationFilter) {
      const elGainDb = upDot * 2.4;
      track.elevationFilter.gain.setTargetAtTime(elGainDb, t, 0.025);
    }

    // 5. Direct-to-Reverb 比の動的制御（プリセットごとの最小〜最大センド量）
    if (track.reverbSendGain) {
      const distNorm = clamp((dist - 0.2) / 1.8, 0, 1);
      const minSend = preset.minSend ?? 0.02;
      const maxSend = preset.maxSend ?? 0.34;
      const sendLevel = minSend + Math.pow(distNorm, 0.9) * (maxSend - minSend);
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

/**
 * AudioBuffer を 16-bit PCM WAV の Blob にエンコードする
 */
function audioBufferToWavBlob(buffer) {
  const numChannels = Math.min(2, buffer.numberOfChannels);
  const sampleRate = buffer.sampleRate;
  const numFrames = buffer.length;
  const bytesPerSample = 2;
  const blockAlign = numChannels * bytesPerSample;
  const dataSize = numFrames * blockAlign;
  const arrayBuffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(arrayBuffer);

  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true); // bits per sample
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);

  const channels = [];
  for (let ch = 0; ch < numChannels; ch++) {
    channels.push(buffer.getChannelData(ch));
  }

  let offset = 44;
  for (let i = 0; i < numFrames; i++) {
    for (let ch = 0; ch < numChannels; ch++) {
      const s = Math.max(-1, Math.min(1, channels[ch][i]));
      view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      offset += 2;
    }
  }

  return new Blob([arrayBuffer], { type: 'audio/wav' });
}
