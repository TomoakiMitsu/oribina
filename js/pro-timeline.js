/**
 * pro-timeline.js
 * Premiere Pro 風マルチトラック立体音響タイムライン（PC大画面向け）
 * - ルーラー（時間目盛り）＆ 再生ヘッドのスクラブ
 * - 複数トラックのクリップ配置（波形プレビュー＋左右ドラッグで開始時刻変更）
 * - クリップ上のキーフレーム（◆）表示・選択・左右ドラッグ移動
 * - ズーム（px/秒）・グリッドスナップ・ライト/ダークテーマ自動追従
 */

import { formatTime, drawTrackShape } from './trajectory.js?v=17';

const RULER_H = 28;
const AUDIO_H = 54; // 上段：音声波形クリップ
const KEY_H = 36;   // 下段：キーフレーム専用レーン
const LANE_H = AUDIO_H + KEY_H; // 1トラック合計 90px
const HEADER_W = 168;

export class ProTimelineView {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {HTMLElement} scrollContainer
   * @param {object} callbacks
   */
  constructor(canvas, scrollContainer, callbacks) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.scrollContainer = scrollContainer;
    this.callbacks = callbacks;

    this.pxPerSec = 70; // ズーム倍率（20 〜 240 px/s）
    this.snapEnabled = true;
    this.markerStyle = 'color'; // 'color' | 'shape'

    this.width = 800;
    this.height = 240;

    // 選択中キーフレーム { trackId, index }
    this.selectedKeyframe = null;

    // ドラッグ操作状態
    this.drag = null; // { type: 'scrub'|'clip'|'keyframe', ... }
    this.activePointerId = null;

    // 波形ピークキャッシュ（WeakMap<AudioBuffer, Float32Array>）
    this.waveformCache = new WeakMap();

    this.colorSchemeQuery = window.matchMedia('(prefers-color-scheme: dark)');
    this.isDark = this.colorSchemeQuery.matches;
    this.colorSchemeQuery.addEventListener('change', (e) => {
      this.isDark = e.matches;
    });

    this.bindEvents();
    this.resize();
  }

  setZoom(pxPerSec) {
    this.pxPerSec = Math.max(20, Math.min(240, Math.round(pxPerSec)));
    this.resize();
  }

  setSnap(enabled) {
    this.snapEnabled = Boolean(enabled);
  }

  setMarkerStyle(style) {
    this.markerStyle = style === 'shape' ? 'shape' : 'color';
  }

  clearSelectedKeyframe() {
    this.selectedKeyframe = null;
    this.callbacks.onKeyframeSelectionChange(null);
  }

  getClipDuration(track) {
    const tStart = Math.max(0, track.trimStart || 0);
    const tEnd = Math.min(track.duration, track.trimEnd ?? track.duration);
    return Math.max(0.05, tEnd - tStart);
  }

  /**
   * タイムラインの総表示長（秒）
   */
  getTimelineDuration() {
    const tracks = this.callbacks.getTracks();
    const contentEnd = tracks.reduce(
      (max, t) => Math.max(max, (t.startTime || 0) + this.getClipDuration(t)),
      0
    );
    return Math.max(20, Math.ceil(contentEnd + 8));
  }

  resize() {
    const tracks = this.callbacks.getTracks();
    const rect = this.scrollContainer.getBoundingClientRect();
    const minW = Math.max(600, rect.width || 800);
    const neededW = Math.ceil(HEADER_W + this.getTimelineDuration() * this.pxPerSec + 60);
    const w = Math.max(minW, neededW);

    const minH = Math.max(180, (rect.height || 220) - 2);
    const neededH = RULER_H + Math.max(2, tracks.length) * LANE_H + 16;
    const h = Math.max(minH, neededH);

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (this.width !== w || this.height !== h || this.canvas.width !== Math.round(w * dpr)) {
      this.width = w;
      this.height = h;
      this.canvas.style.width = `${w}px`;
      this.canvas.style.height = `${h}px`;
      this.canvas.width = Math.round(w * dpr);
      this.canvas.height = Math.round(h * dpr);
    }
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  timeToX(timeSec) {
    return HEADER_W + timeSec * this.pxPerSec;
  }

  xToTime(x) {
    return Math.max(0, (x - HEADER_W) / this.pxPerSec);
  }

  snapTime(t) {
    if (!this.snapEnabled) return Math.max(0, Math.round(t * 100) / 100);
    const step = this.pxPerSec >= 100 ? 0.25 : this.pxPerSec >= 50 ? 0.5 : 1.0;
    return Math.max(0, Math.round(t / step) * step);
  }

  /**
   * AudioBuffer から簡易波形ピーク配列（240本）を生成してキャッシュ
   */
  getWaveformPeaks(audioBuffer) {
    if (!audioBuffer) return null;
    const cached = this.waveformCache.get(audioBuffer);
    if (cached) return cached;

    const bins = 240;
    const peaks = new Float32Array(bins);
    const data = audioBuffer.getChannelData(0);
    const step = Math.max(1, Math.floor(data.length / bins));

    for (let i = 0; i < bins; i++) {
      let maxVal = 0;
      const start = i * step;
      const end = Math.min(data.length, start + step);
      const stride = Math.max(1, Math.floor((end - start) / 40));
      for (let j = start; j < end; j += stride) {
        const a = Math.abs(data[j]);
        if (a > maxVal) maxVal = a;
      }
      peaks[i] = maxVal;
    }
    this.waveformCache.set(audioBuffer, peaks);
    return peaks;
  }

  getPointerCoords(e) {
    const rect = this.canvas.getBoundingClientRect();
    return {
      x: e.clientX - rect.left,
      y: e.clientY - rect.top,
    };
  }

  bindEvents() {
    this.canvas.addEventListener('pointerdown', (e) => {
      const { x, y } = this.getPointerCoords(e);
      const tracks = this.callbacks.getTracks();

      // 1. ルーラー領域 → 再生ヘッドスクラブ
      if (y <= RULER_H && x >= HEADER_W) {
        e.preventDefault();
        this.canvas.setPointerCapture(e.pointerId);
        this.activePointerId = e.pointerId;
        this.drag = { type: 'scrub' };
        this.callbacks.onSeek(this.xToTime(x));
        return;
      }

      const laneIdx = Math.floor((y - RULER_H) / LANE_H);
      if (laneIdx < 0 || laneIdx >= tracks.length) {
        if (x >= HEADER_W) {
          this.callbacks.onSeek(this.xToTime(x));
        }
        return;
      }

      const track = tracks[laneIdx];
      const laneTop = RULER_H + laneIdx * LANE_H;

      // 2. 左トラックヘッダー内のクリック（選択・M・L）
      if (x < HEADER_W) {
        this.callbacks.onSelectTrack(track.id);
        // Mボタン領域 (x: 11..35, y: laneTop+28..47)
        if (x >= 10 && x <= 36 && y >= laneTop + 26 && y <= laneTop + 50) {
          this.callbacks.onToggleMute(track.id);
        } else if (x >= 40 && x <= 66 && y >= laneTop + 26 && y <= laneTop + 50) {
          this.callbacks.onToggleLoop(track.id);
        }
        return;
      }

      // トラック選択
      this.callbacks.onSelectTrack(track.id);

      // 3. 下段：キーフレーム専用レーン内の操作
      const keyLaneTop = laneTop + AUDIO_H;
      const keyY = keyLaneTop + KEY_H * 0.5;
      const pts = track.trajectory.points;
      const startTime = track.startTime || 0;

      if (y >= keyLaneTop) {
        // キーフレーム（◆）のヒットテスト
        for (let i = 0; i < pts.length; i++) {
          const kx = this.timeToX(startTime + pts[i].time);
          if (Math.hypot(x - kx, y - keyY) <= 11) {
            e.preventDefault();
            this.canvas.setPointerCapture(e.pointerId);
            this.activePointerId = e.pointerId;
            if (this.callbacks.onBeforeEdit) this.callbacks.onBeforeEdit();
            track.trajectory.pushUndoSnapshot();

            this.selectedKeyframe = { trackId: track.id, index: i };
            this.callbacks.onKeyframeSelectionChange(this.selectedKeyframe);
            this.callbacks.onSeek(startTime + pts[i].time);

            this.drag = {
              type: 'keyframe',
              track,
              index: i,
            };
            return;
          }
        }

        // キーフレームレーンの空白クリック → その時刻へシーク
        this.selectedKeyframe = null;
        this.callbacks.onKeyframeSelectionChange(null);
        this.callbacks.onSeek(this.xToTime(x));
        return;
      }

      // 4. 上段：波形クリップの両端トリムまたは本体移動
      const clipDur = this.getClipDuration(track);
      const clipX = this.timeToX(startTime);
      const clipW = Math.max(14, clipDur * this.pxPerSec);
      if (x >= clipX - 4 && x <= clipX + clipW + 4 && y >= laneTop + 5 && y <= keyLaneTop - 4) {
        e.preventDefault();
        this.canvas.setPointerCapture(e.pointerId);
        this.activePointerId = e.pointerId;
        this.selectedKeyframe = null;
        this.callbacks.onKeyframeSelectionChange(null);

        const edgeZone = Math.min(9, clipW * 0.25);
        if (x <= clipX + edgeZone) {
          if (this.callbacks.onBeforeEdit) this.callbacks.onBeforeEdit();
          this.drag = {
            type: 'trim-left',
            track,
            origStartTime: startTime,
            origTrimStart: track.trimStart || 0,
            origTrimEnd: track.trimEnd ?? track.duration,
            startPointerX: x,
          };
        } else if (x >= clipX + clipW - edgeZone) {
          if (this.callbacks.onBeforeEdit) this.callbacks.onBeforeEdit();
          this.drag = {
            type: 'trim-right',
            track,
            origStartTime: startTime,
            origTrimStart: track.trimStart || 0,
            origTrimEnd: track.trimEnd ?? track.duration,
            startPointerX: x,
          };
        } else {
          this.drag = {
            type: 'clip',
            track,
            grabOffsetSec: this.xToTime(x) - startTime,
            moved: false,
            clickTime: this.xToTime(x),
          };
        }
        return;
      }

      // 5. 空白エリアクリック → 再生ヘッド移動
      this.selectedKeyframe = null;
      this.callbacks.onKeyframeSelectionChange(null);
      this.callbacks.onSeek(this.xToTime(x));
    });

    // キーフレームレーンをダブルクリックするとその時刻にキーフレームを追加
    this.canvas.addEventListener('dblclick', (e) => {
      const { x, y } = this.getPointerCoords(e);
      if (x < HEADER_W || y <= RULER_H) return;
      const tracks = this.callbacks.getTracks();
      const laneIdx = Math.floor((y - RULER_H) / LANE_H);
      if (laneIdx < 0 || laneIdx >= tracks.length) return;

      const laneTop = RULER_H + laneIdx * LANE_H;
      if (y < laneTop + AUDIO_H) return; // 下段キーフレームレーンのみ

      const track = tracks[laneIdx];
      const startTime = track.startTime || 0;
      const localTime = Math.max(0, Math.min(track.duration, this.snapTime(this.xToTime(x) - startTime)));
      if (this.callbacks.onBeforeEdit) this.callbacks.onBeforeEdit();
      track.trajectory.pushUndoSnapshot();
      const pos = track.trajectory.getPositionAt(localTime);
      track.trajectory.upsertPoint(localTime, pos, 0.06);
      this.callbacks.onSelectTrack(track.id);
      this.callbacks.onSeek(startTime + localTime);
      this.callbacks.onTrajectoryChanged();
    });

    this.canvas.addEventListener('pointermove', (e) => {
      const { x, y } = this.getPointerCoords(e);

      // 非ドラッグ時はクリップ端ホバーでリサイズカーソル表示
      if (!this.drag) {
        this.updateHoverCursor(x, y);
        return;
      }
      if (e.pointerId !== this.activePointerId) return;
      e.preventDefault();

      if (this.drag.type === 'scrub') {
        this.callbacks.onSeek(this.xToTime(x));
      } else if (this.drag.type === 'clip') {
        const rawStart = Math.max(0, this.xToTime(x) - this.drag.grabOffsetSec);
        const snapped = this.snapTime(rawStart);
        if (Math.abs(snapped - (this.drag.track.startTime || 0)) > 0.005) {
          if (!this.drag.moved && this.callbacks.onBeforeEdit) {
            this.callbacks.onBeforeEdit();
          }
          this.drag.moved = true;
          this.callbacks.onMoveClipStart(this.drag.track, snapped);
          this.resize();
        }
      } else if (this.drag.type === 'trim-left') {
        const { track, origStartTime, origTrimStart, origTrimEnd, startPointerX } = this.drag;
        const deltaSec = (x - startPointerX) / this.pxPerSec;
        // 元の音声の 0 秒より前には伸ばせず、origTrimEnd - 0.1 より右にも詰めない
        const minDelta = Math.max(-origTrimStart, -origStartTime);
        const maxDelta = (origTrimEnd - origTrimStart) - 0.15;
        const clampedDelta = Math.max(minDelta, Math.min(maxDelta, deltaSec));
        const nextStart = this.snapTime(origStartTime + clampedDelta);
        const actualDelta = nextStart - origStartTime;
        const nextTrimStart = Math.max(0, Math.min(origTrimEnd - 0.15, origTrimStart + actualDelta));
        this.callbacks.onTrimClip(track, nextTrimStart, origTrimEnd, origStartTime + (nextTrimStart - origTrimStart));
        this.resize();
      } else if (this.drag.type === 'trim-right') {
        const { track, origStartTime, origTrimStart, origTrimEnd, startPointerX } = this.drag;
        const deltaSec = (x - startPointerX) / this.pxPerSec;
        const rawEnd = origTrimEnd + deltaSec;
        const snappedLen = Math.max(0.15, this.snapTime(rawEnd - origTrimStart));
        const nextTrimEnd = Math.min(track.duration, origTrimStart + snappedLen);
        this.callbacks.onTrimClip(track, origTrimStart, nextTrimEnd, origStartTime);
        this.resize();
      } else if (this.drag.type === 'keyframe') {
        const { track } = this.drag;
        const startTime = track.startTime || 0;
        const clipDur = this.getClipDuration(track);
        const rawLocal = this.xToTime(x) - startTime;
        const clamped = Math.max(0, Math.min(clipDur, this.snapTime(rawLocal)));
        const newIdx = track.trajectory.movePointTime(this.drag.index, clamped);
        if (newIdx !== -1) {
          this.drag.index = newIdx;
          this.selectedKeyframe = { trackId: track.id, index: newIdx };
          this.callbacks.onKeyframeSelectionChange(this.selectedKeyframe);
          this.callbacks.onSeek(startTime + clamped);
          this.callbacks.onTrajectoryChanged();
        }
      }
    });

    const endDrag = (e) => {
      if (!this.drag || (e && e.pointerId !== this.activePointerId)) return;
      // クリップをドラッグせずクリックしただけの場合はその時刻へシーク
      if (this.drag.type === 'clip' && !this.drag.moved) {
        this.callbacks.onSeek(this.drag.clickTime);
      }
      this.drag = null;
      this.activePointerId = null;
    };

    this.canvas.addEventListener('pointerup', endDrag);
    this.canvas.addEventListener('pointercancel', endDrag);
  }

  updateHoverCursor(x, y) {
    if (y <= RULER_H && x >= HEADER_W) {
      this.canvas.style.cursor = 'ew-resize';
      return;
    }
    const tracks = this.callbacks.getTracks();
    const laneIdx = Math.floor((y - RULER_H) / LANE_H);
    if (laneIdx >= 0 && laneIdx < tracks.length && x >= HEADER_W) {
      const track = tracks[laneIdx];
      const laneTop = RULER_H + laneIdx * LANE_H;
      const keyLaneTop = laneTop + AUDIO_H;
      if (y >= laneTop + 5 && y <= keyLaneTop - 4) {
        const startTime = track.startTime || 0;
        const clipX = this.timeToX(startTime);
        const clipW = Math.max(14, this.getClipDuration(track) * this.pxPerSec);
        const edgeZone = Math.min(9, clipW * 0.25);
        if (Math.abs(x - clipX) <= edgeZone || Math.abs(x - (clipX + clipW)) <= edgeZone) {
          this.canvas.style.cursor = 'col-resize';
          return;
        }
        if (x > clipX && x < clipX + clipW) {
          this.canvas.style.cursor = 'grab';
          return;
        }
      }
    }
    this.canvas.style.cursor = 'default';
  }

  /**
   * 毎フレーム描画
   */
  render(tracks, selectedTrackId, currentTime) {
    this.resize();
    const ctx = this.ctx;
    const w = this.width;
    const h = this.height;
    const dark = this.isDark;

    const bgTrack = dark ? '#101215' : '#F4F5F7';
    const bgTrackAlt = dark ? '#13161A' : '#ECEEF2';
    const bgHeader = dark ? '#16191E' : '#FFFFFF';
    const bgHeaderSel = dark ? '#1F242C' : '#EBF2F1';
    const bgRuler = dark ? '#14171B' : '#FFFFFF';
    const line = dark ? 'rgba(255,255,255,0.08)' : 'rgba(17,19,24,0.09)';
    const lineStrong = dark ? 'rgba(255,255,255,0.16)' : 'rgba(17,19,24,0.18)';
    const text1 = dark ? '#EDEDEF' : '#141518';
    const text2 = dark ? '#9A9EA6' : '#5A5E69';
    const violet = dark ? '#8A7BC2' : '#6D5CAE';
    const teal = dark ? '#3CA69B' : '#1E8A7E';

    ctx.clearRect(0, 0, w, h);

    // 1. 背景
    ctx.fillStyle = bgTrack;
    ctx.fillRect(0, 0, w, h);

    // 2. タイムグリッド線（背景）
    const totalSec = this.getTimelineDuration();
    const majorStep = this.pxPerSec >= 90 ? 1 : this.pxPerSec >= 40 ? 2 : 5;
    const minorStep = majorStep / 2;

    for (let s = 0; s <= totalSec; s += minorStep) {
      const gx = this.timeToX(s);
      const isMajor = Math.abs(s % majorStep) < 1e-4;
      ctx.beginPath();
      ctx.moveTo(gx, RULER_H);
      ctx.lineTo(gx, h);
      ctx.strokeStyle = isMajor ? line : (dark ? 'rgba(255,255,255,0.035)' : 'rgba(17,19,24,0.04)');
      ctx.lineWidth = 1;
      ctx.stroke();
    }

    // 3. トラックレーン描画（上段：波形クリップ ＋ 下段：キーフレーム専用レーン）
    const laneCount = Math.max(2, tracks.length);
    for (let i = 0; i < laneCount; i++) {
      const top = RULER_H + i * LANE_H;
      const keyLaneTop = top + AUDIO_H;
      const track = tracks[i] || null;
      const isSelected = track && track.id === selectedTrackId;

      // 上段（波形）背景
      if (i % 2 === 1) {
        ctx.fillStyle = bgTrackAlt;
        ctx.fillRect(HEADER_W, top, w - HEADER_W, AUDIO_H);
      }
      if (isSelected) {
        ctx.fillStyle = dark ? 'rgba(60, 166, 155, 0.06)' : 'rgba(30, 138, 126, 0.05)';
        ctx.fillRect(HEADER_W, top, w - HEADER_W, AUDIO_H);
      }

      // 下段（キーフレーム）背景（上段と視覚的に分離）
      ctx.fillStyle = dark ? 'rgba(0, 0, 0, 0.22)' : 'rgba(17, 19, 24, 0.025)';
      ctx.fillRect(HEADER_W, keyLaneTop, w - HEADER_W, KEY_H);

      // 上段・下段の内部区切り線（細線）
      ctx.beginPath();
      ctx.moveTo(0, keyLaneTop);
      ctx.lineTo(w, keyLaneTop);
      ctx.strokeStyle = dark ? 'rgba(255,255,255,0.05)' : 'rgba(17,19,24,0.06)';
      ctx.lineWidth = 1;
      ctx.stroke();

      // トラック間の区切り線
      ctx.beginPath();
      ctx.moveTo(0, top + LANE_H);
      ctx.lineTo(w, top + LANE_H);
      ctx.strokeStyle = lineStrong;
      ctx.lineWidth = 1;
      ctx.stroke();

      // 左ヘッダー領域（上段＋下段）
      ctx.fillStyle = isSelected ? bgHeaderSel : bgHeader;
      ctx.fillRect(0, top, HEADER_W, AUDIO_H - 1);
      ctx.fillStyle = dark ? '#121519' : '#F8F9FB';
      ctx.fillRect(0, keyLaneTop, HEADER_W, KEY_H - 1);

      if (!track) continue;

      const visColor = this.markerStyle === 'shape' ? teal : track.color;
      const shape = this.markerStyle === 'shape' ? (track.shape || 'circle') : 'circle';

      // 左端にトラックカラー帯（2段通し）
      ctx.fillStyle = visColor;
      ctx.fillRect(0, top, 3, LANE_H - 1);

      // 形分けモード時はトラック名の左にシェイプアイコンを表示
      let nameX = 11;
      if (this.markerStyle === 'shape') {
        drawTrackShape(ctx, shape, 16, top + 14, 5, visColor, null, 1);
        nameX = 26;
      }

      // 上段ヘッダー：トラック名・M・L・開始時刻
      ctx.font = '600 12px -apple-system, BlinkMacSystemFont, "Hiragino Sans", sans-serif';
      ctx.fillStyle = text1;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      const maxChars = this.markerStyle === 'shape' ? 11 : 13;
      const shortName = track.name.length > maxChars ? `${track.name.slice(0, maxChars - 1)}…` : track.name;
      ctx.fillText(shortName, nameX, top + 8);

      ctx.font = '10.5px -apple-system, BlinkMacSystemFont, "Hiragino Sans", sans-serif';
      ctx.fillStyle = text2;
      ctx.fillText(`開始 ${formatTime(track.startTime || 0, true)}`, 76, top + 33);

      this.drawMiniButton(ctx, 11, top + 28, 24, 19, 'M', track.muted, '#D95B66', dark);
      this.drawMiniButton(ctx, 41, top + 28, 24, 19, 'L', track.loop, violet, dark);

      // 下段ヘッダー：キーフレームレーン見出し
      const pts = track.trajectory.points;
      ctx.font = '500 10.5px -apple-system, BlinkMacSystemFont, "Hiragino Sans", sans-serif';
      ctx.fillStyle = text2;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText('◆ 位置キー', 14, keyLaneTop + KEY_H * 0.5);

      ctx.textAlign = 'right';
      ctx.fillStyle = pts.length > 0 ? violet : text2;
      ctx.fillText(pts.length > 0 ? `${pts.length}点` : '固定', HEADER_W - 10, keyLaneTop + KEY_H * 0.5);

      // ========== 上段：音声波形クリップ本体（トリミング範囲のみ描画） ==========
      const startTime = track.startTime || 0;
      const trimStart = Math.max(0, track.trimStart || 0);
      const trimEnd = Math.min(track.duration, track.trimEnd ?? track.duration);
      const clipDur = Math.max(0.05, trimEnd - trimStart);
      const clipX = this.timeToX(startTime);
      const clipW = Math.max(14, clipDur * this.pxPerSec);
      const clipY = top + 5;
      const clipH = AUDIO_H - 10;

      ctx.save();
      this.roundRect(ctx, clipX, clipY, clipW, clipH, 5);
      ctx.fillStyle = dark ? 'rgba(28, 31, 36, 0.94)' : 'rgba(255, 255, 255, 0.96)';
      ctx.fill();

      // 上部カラーバー
      ctx.fillStyle = visColor;
      ctx.globalAlpha = track.muted ? 0.25 : 0.85;
      ctx.fillRect(clipX + 1, clipY + 1, clipW - 2, 3.5);
      ctx.globalAlpha = 1;

      // トリミング区間に合わせた波形プレビュー
      const peaks = this.getWaveformPeaks(track.audioBuffer);
      if (peaks && track.duration > 0) {
        const startBin = Math.floor((trimStart / track.duration) * peaks.length);
        const endBin = Math.max(startBin + 1, Math.ceil((trimEnd / track.duration) * peaks.length));
        const visibleBins = endBin - startBin;
        const waveMidY = clipY + clipH * 0.56;
        const maxAmp = clipH * 0.36;
        const barStep = clipW / visibleBins;
        ctx.fillStyle = visColor;
        ctx.globalAlpha = track.muted ? 0.14 : (dark ? 0.38 : 0.32);
        for (let b = 0; b < visibleBins; b++) {
          const pk = peaks[Math.min(peaks.length - 1, startBin + b)];
          const bh = Math.max(1.5, pk * maxAmp * 2);
          ctx.fillRect(clipX + b * barStep, waveMidY - bh * 0.5, Math.max(1, barStep - 0.5), bh);
        }
        ctx.globalAlpha = 1;
      }

      // 両端トリムハンドルの控えめな目印
      ctx.fillStyle = isSelected ? visColor : lineStrong;
      ctx.globalAlpha = 0.55;
      ctx.fillRect(clipX + 2, clipY + 14, 2, clipH - 22);
      ctx.fillRect(clipX + clipW - 4, clipY + 14, 2, clipH - 22);
      ctx.globalAlpha = 1;

      // クリップ枠線
      this.roundRect(ctx, clipX, clipY, clipW, clipH, 5);
      ctx.strokeStyle = isSelected ? visColor : lineStrong;
      ctx.lineWidth = isSelected ? 1.5 : 1;
      ctx.stroke();

      // クリップ内タイトル
      if (clipW > 46) {
        ctx.font = '500 10.5px -apple-system, BlinkMacSystemFont, "Hiragino Sans", sans-serif';
        ctx.fillStyle = text1;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        ctx.fillText(shortName, clipX + 6, clipY + 7);
      }

      // ループON時はクリップ右端以降も鳴り続けることが一目で分かるよう点線バーを表示
      if (track.loop && clipX + clipW < w - 8) {
        const loopX = clipX + clipW + 2;
        const loopW = Math.max(0, w - loopX - 6);
        if (loopW > 12) {
          ctx.save();
          ctx.setLineDash([4, 4]);
          this.roundRect(ctx, loopX, clipY + 2, loopW, clipH - 4, 4);
          ctx.fillStyle = visColor;
          ctx.globalAlpha = dark ? 0.07 : 0.06;
          ctx.fill();
          ctx.strokeStyle = visColor;
          ctx.globalAlpha = 0.35;
          ctx.lineWidth = 1;
          ctx.stroke();
          ctx.setLineDash([]);
          if (loopW > 64) {
            ctx.font = '500 10px -apple-system, BlinkMacSystemFont, "Hiragino Sans", sans-serif';
            ctx.fillStyle = text2;
            ctx.globalAlpha = 0.85;
            ctx.textAlign = 'left';
            ctx.textBaseline = 'middle';
            ctx.fillText('↻ ループ継続（Lで解除）', loopX + 8, clipY + clipH * 0.5);
          }
          ctx.restore();
        }
      }

      // ========== 下段：キーフレーム専用レーン ==========
      const keyY = keyLaneTop + KEY_H * 0.5;
      // クリップ時間範囲の薄いガイド帯
      this.roundRect(ctx, clipX, keyLaneTop + 5, clipW, KEY_H - 10, 4);
      ctx.fillStyle = dark ? 'rgba(255, 255, 255, 0.03)' : 'rgba(17, 19, 24, 0.03)';
      ctx.fill();
      ctx.strokeStyle = dark ? 'rgba(255, 255, 255, 0.06)' : 'rgba(17, 19, 24, 0.07)';
      ctx.lineWidth = 1;
      ctx.stroke();

      // 中央基準線
      ctx.beginPath();
      ctx.moveTo(clipX + 4, keyY);
      ctx.lineTo(clipX + clipW - 4, keyY);
      ctx.strokeStyle = dark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(17, 19, 24, 0.08)';
      ctx.lineWidth = 1;
      ctx.stroke();

      if (pts.length > 0) {
        // キーフレーム間を繋ぐ軌跡アクティブバー
        if (pts.length >= 2) {
          ctx.beginPath();
          ctx.moveTo(this.timeToX(startTime + pts[0].time), keyY);
          ctx.lineTo(this.timeToX(startTime + pts[pts.length - 1].time), keyY);
          ctx.strokeStyle = visColor;
          ctx.globalAlpha = 0.7;
          ctx.lineWidth = 2;
          ctx.stroke();
          ctx.globalAlpha = 1;
        }

        for (let k = 0; k < pts.length; k++) {
          const kx = this.timeToX(startTime + pts[k].time);
          const isKeySel =
            this.selectedKeyframe &&
            this.selectedKeyframe.trackId === track.id &&
            this.selectedKeyframe.index === k;
          this.drawDiamond(ctx, kx, keyY, isKeySel ? 6.5 : 5.2, isKeySel ? violet : visColor, isKeySel, dark);
        }
      }
      ctx.restore();
    }

    // 空ガイド
    if (tracks.length === 0) {
      ctx.font = '13px -apple-system, BlinkMacSystemFont, "Hiragino Sans", sans-serif';
      ctx.fillStyle = text2;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('「＋ 音声を追加」から音源を読み込むと、タイムラインにトラックが並びます', HEADER_W + (w - HEADER_W) * 0.4, RULER_H + LANE_H);
    }

    // 4. ルーラー描画（最前面）
    ctx.fillStyle = bgRuler;
    ctx.fillRect(0, 0, w, RULER_H);
    ctx.beginPath();
    ctx.moveTo(0, RULER_H);
    ctx.lineTo(w, RULER_H);
    ctx.strokeStyle = lineStrong;
    ctx.lineWidth = 1;
    ctx.stroke();

    // 左上コーナーラベル
    ctx.font = '600 11px -apple-system, BlinkMacSystemFont, "Hiragino Sans", sans-serif';
    ctx.fillStyle = text2;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText('トラック', 12, RULER_H * 0.5);

    // ルーラー目盛り
    ctx.font = '10.5px -apple-system, BlinkMacSystemFont, "Hiragino Sans", sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    for (let s = 0; s <= totalSec; s += minorStep) {
      const gx = this.timeToX(s);
      const isMajor = Math.abs(s % majorStep) < 1e-4;
      ctx.beginPath();
      ctx.moveTo(gx, isMajor ? 14 : 20);
      ctx.lineTo(gx, RULER_H);
      ctx.strokeStyle = isMajor ? lineStrong : line;
      ctx.lineWidth = 1;
      ctx.stroke();

      if (isMajor) {
        ctx.fillStyle = text2;
        ctx.fillText(formatTime(s), gx + 3, 4);
      }
    }

    // ヘッダー境界縦線
    ctx.beginPath();
    ctx.moveTo(HEADER_W, 0);
    ctx.lineTo(HEADER_W, h);
    ctx.strokeStyle = lineStrong;
    ctx.lineWidth = 1;
    ctx.stroke();

    // 5. 再生ヘッド（Playhead）
    const playX = this.timeToX(currentTime);
    if (playX >= HEADER_W) {
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(playX, 0);
      ctx.lineTo(playX, h);
      ctx.strokeStyle = violet;
      ctx.lineWidth = 1.6;
      ctx.stroke();

      // ルーラー上部のヘッドハンドル
      ctx.fillStyle = violet;
      ctx.beginPath();
      ctx.moveTo(playX - 6, 0);
      ctx.lineTo(playX + 6, 0);
      ctx.lineTo(playX + 6, 9);
      ctx.lineTo(playX, 15);
      ctx.lineTo(playX - 6, 9);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    }
  }

  drawMiniButton(ctx, x, y, w, h, label, active, activeColor, dark) {
    ctx.save();
    this.roundRect(ctx, x, y, w, h, 4);
    ctx.fillStyle = active ? activeColor : (dark ? '#252930' : '#E3E4E9');
    ctx.fill();
    ctx.font = '600 10px -apple-system, BlinkMacSystemFont, "Hiragino Sans", sans-serif';
    ctx.fillStyle = active ? '#FFFFFF' : (dark ? '#9A9EA6' : '#5A5E69');
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, x + w * 0.5, y + h * 0.5 + 0.5);
    ctx.restore();
  }

  drawDiamond(ctx, x, y, r, color, selected, dark) {
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(x, y - r);
    ctx.lineTo(x + r, y);
    ctx.lineTo(x, y + r);
    ctx.lineTo(x - r, y);
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
    ctx.strokeStyle = selected ? (dark ? '#FFFFFF' : '#141518') : (dark ? '#0D0E10' : '#FFFFFF');
    ctx.lineWidth = selected ? 1.8 : 1.2;
    ctx.stroke();
    ctx.restore();
  }

  roundRect(ctx, x, y, w, h, r) {
    const rr = Math.min(r, w * 0.5, h * 0.5);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.lineTo(x + w - rr, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
    ctx.lineTo(x + w, y + h - rr);
    ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
    ctx.lineTo(x + rr, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
    ctx.lineTo(x, y + rr);
    ctx.quadraticCurveTo(x, y, x + rr, y);
    ctx.closePath();
  }
}
