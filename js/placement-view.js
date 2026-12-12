/**
 * placement-view.js
 * 音源配置モードの円形操作パッド（Canvas）
 * - 上＝正面(0°)、右＝+90°、左＝-90°、下＝背面(180°)、半径＝距離
 * - ドラッグで方位角・距離を操作、再生中は軌跡を時間対応で自動記録
 */

import {
  DEG_TO_RAD,
  RAD_TO_DEG,
  MIN_DISTANCE,
  MAX_DISTANCE,
  clamp,
  wrapAngle,
} from './trajectory.js';

export class PlacementPadView {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {object} callbacks
   */
  constructor(canvas, callbacks) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.callbacks = callbacks;

    this.width = 300;
    this.height = 300;
    this.cx = 150;
    this.cy = 150;
    this.radius = 120;

    this.isDragging = false;
    this.isRecording = false;
    this.activePointerId = null;
    this.lastRecordTime = null;
    this.pulsePhase = 0;

    this.colorSchemeQuery = window.matchMedia('(prefers-color-scheme: dark)');
    this.isDark = this.colorSchemeQuery.matches;
    this.colorSchemeQuery.addEventListener('change', (e) => {
      this.isDark = e.matches;
    });

    this.bindEvents();
    this.resize();
  }

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.width = rect.width;
    this.height = rect.height;
    this.canvas.width = Math.round(rect.width * dpr);
    this.canvas.height = Math.round(rect.height * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    this.cx = this.width / 2;
    this.cy = this.height / 2;
    this.radius = Math.min(this.width, this.height) * 0.36;
  }

  /**
   * 方位角・距離 → パッド上の (x, y)
   */
  polarToCanvas(azimuthDeg, distance) {
    const normR = clamp((distance - MIN_DISTANCE) / (MAX_DISTANCE - MIN_DISTANCE), 0, 1);
    // 中心付近がリスナーアイコンと重なりすぎないよう最小半径を少し確保
    const r = (0.08 + normR * 0.92) * this.radius;
    const rad = azimuthDeg * DEG_TO_RAD;
    return {
      x: this.cx + Math.sin(rad) * r,
      y: this.cy - Math.cos(rad) * r,
    };
  }

  /**
   * パッド上の (x, y) → { azimuth, distance }
   */
  canvasToPolar(x, y) {
    const dx = x - this.cx;
    const dy = y - this.cy;
    const distPx = Math.hypot(dx, dy);
    const azimuth = wrapAngle(Math.atan2(dx, -dy) * RAD_TO_DEG);
    const rawRatio = clamp(distPx / this.radius, 0.08, 1);
    const normR = clamp((rawRatio - 0.08) / 0.92, 0, 1);
    const distance = MIN_DISTANCE + normR * (MAX_DISTANCE - MIN_DISTANCE);
    return {
      azimuth: Math.round(azimuth * 10) / 10,
      distance: Math.round(distance * 100) / 100,
    };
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
      const selectedTrack = this.callbacks.getSelectedTrack();
      const tracks = this.callbacks.getTracks();
      if (tracks.length === 0) return;

      const { x, y } = this.getPointerCoords(e);

      // 非選択トラックのアイコンを直接タップした場合はそのトラックを選択
      if (tracks.length > 1) {
        for (const t of tracks) {
          if (selectedTrack && t.id === selectedTrack.id) continue;
          const pt = this.polarToCanvas(t.currentPos.azimuth, t.currentPos.distance);
          if (Math.hypot(x - pt.x, y - pt.y) <= 22) {
            this.callbacks.onSelectTrack(t.id);
            return;
          }
        }
      }

      if (!selectedTrack) return;

      e.preventDefault();
      this.canvas.setPointerCapture(e.pointerId);
      this.activePointerId = e.pointerId;
      this.isDragging = true;

      const isPlaying = this.callbacks.isPlaying();
      const padMode = this.callbacks.getPadMode ? this.callbacks.getPadMode() : 'listen';
      this.isRecording = padMode === 'record' && isPlaying;
      this.lastRecordTime = null;

      // 記録モード時、または軌跡なしの基準位置変更時のみ Undo スナップショットを保存
      if (padMode === 'record' || !selectedTrack.trajectory.hasTrajectory()) {
        selectedTrack.trajectory.pushUndoSnapshot();
      }

      const polar = this.canvasToPolar(x, y);
      this.applyDragPosition(selectedTrack, polar);
      this.callbacks.onDragStateChange(true, this.isRecording);
    });

    this.canvas.addEventListener('pointermove', (e) => {
      if (!this.isDragging || e.pointerId !== this.activePointerId) return;
      const selectedTrack = this.callbacks.getSelectedTrack();
      if (!selectedTrack) return;

      e.preventDefault();
      const { x, y } = this.getPointerCoords(e);
      const polar = this.canvasToPolar(x, y);
      this.applyDragPosition(selectedTrack, polar);
    });

    const endDrag = (e) => {
      if (!this.isDragging || (e && e.pointerId !== this.activePointerId)) return;
      this.isDragging = false;
      this.isRecording = false;
      this.activePointerId = null;
      this.lastRecordTime = null;
      this.callbacks.onDragStateChange(false, false);
    };

    this.canvas.addEventListener('pointerup', endDrag);
    this.canvas.addEventListener('pointercancel', endDrag);
  }

  applyDragPosition(track, polar) {
    const newPos = {
      azimuth: polar.azimuth,
      elevation: track.currentPos.elevation,
      distance: polar.distance,
    };

    const isPlaying = this.callbacks.isPlaying();
    const padMode = this.callbacks.getPadMode ? this.callbacks.getPadMode() : 'listen';
    const trackTime = this.callbacks.getTrackTime(track);

    if (padMode === 'record') {
      if (isPlaying) {
        this.isRecording = true;
        // ループで時刻が戻った場合は区間リセット
        if (this.lastRecordTime !== null && trackTime < this.lastRecordTime - 0.5) {
          this.lastRecordTime = null;
        }
        track.trajectory.recordRangePoint(this.lastRecordTime, trackTime, newPos);
        this.lastRecordTime = trackTime;
      } else {
        // 記録モード停止中は現在シーク時刻のキーフレームを手動記録
        track.trajectory.upsertPoint(trackTime, newPos, 0.12);
      }
    } else {
      // 視聴モード（デフォルト）：軌跡は上書きせず保護。軌跡がない場合のみ固定位置を動かす
      this.isRecording = false;
      if (!track.trajectory.hasTrajectory()) {
        track.trajectory.setBasePosition(newPos);
      }
    }

    this.callbacks.onPositionEdited(track, newPos);
  }

  /**
   * 描画（毎フレーム）
   */
  render(tracks, selectedTrackId, isPlaying, dt = 0.016) {
    const ctx = this.ctx;
    const w = this.width;
    const h = this.height;
    const cx = this.cx;
    const cy = this.cy;
    const R = this.radius;

    this.pulsePhase = (this.pulsePhase + dt * 2.2) % (Math.PI * 2);

    ctx.clearRect(0, 0, w, h);

    const dark = this.isDark;
    const ink = dark ? '255, 255, 255' : '20, 21, 24';
    const teal = dark ? '#3CA69B' : '#1E8A7E';

    // 背景（ライト: 清潔な白盤面 / ダーク: ニュートラル暗黒盤面）
    const bgGrad = ctx.createRadialGradient(cx, cy, R * 0.04, cx, cy, R * 1.06);
    if (dark) {
      bgGrad.addColorStop(0, '#181A1E');
      bgGrad.addColorStop(0.8, '#111316');
      bgGrad.addColorStop(1, 'rgba(13, 14, 16, 0.0)');
    } else {
      bgGrad.addColorStop(0, '#FFFFFF');
      bgGrad.addColorStop(0.82, '#F1F2F5');
      bgGrad.addColorStop(1, 'rgba(247, 247, 248, 0.0)');
    }
    ctx.fillStyle = bgGrad;
    ctx.beginPath();
    ctx.arc(cx, cy, R * 1.04, 0, Math.PI * 2);
    ctx.fill();

    // 外周のコンパス目盛り（15°ごと）
    for (let deg = 0; deg < 360; deg += 15) {
      const rad = deg * DEG_TO_RAD;
      const isMajor = deg % 45 === 0;
      const innerR = R - (isMajor ? 6 : 3);
      ctx.beginPath();
      ctx.moveTo(cx + Math.sin(rad) * innerR, cy - Math.cos(rad) * innerR);
      ctx.lineTo(cx + Math.sin(rad) * R, cy - Math.cos(rad) * R);
      ctx.strokeStyle = isMajor ? `rgba(${ink}, 0.24)` : `rgba(${ink}, 0.1)`;
      ctx.lineWidth = isMajor ? 1.1 : 0.8;
      ctx.stroke();
    }

    // 距離リング（0.5m, 1.0m, 1.5m, 2.0m＝最大円）
    const distanceRings = [0.5, 1.0, 1.5, 2.0];
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.font = '10px -apple-system, BlinkMacSystemFont, "Hiragino Sans", sans-serif';

    for (const d of distanceRings) {
      const pt = this.polarToCanvas(0, d);
      const r = cy - pt.y;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.strokeStyle = d === 2.0
        ? `rgba(${ink}, 0.2)`
        : `rgba(${ink}, 0.08)`;
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.fillStyle = `rgba(${ink}, 0.38)`;
      ctx.fillText(`${d}m`, cx + 4, cy - r + 10);
    }

    // 方位ガイド線（45°刻み）
    for (let deg = 0; deg < 360; deg += 45) {
      const rad = deg * DEG_TO_RAD;
      const isCardinal = deg % 90 === 0;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + Math.sin(rad) * R, cy - Math.cos(rad) * R);
      ctx.strokeStyle = isCardinal
        ? `rgba(${ink}, 0.12)`
        : `rgba(${ink}, 0.05)`;
      ctx.lineWidth = 1;
      ctx.stroke();
    }

    // 方位ラベル（左右がキャンバス端で見切れないよう安全マージン内に配置）
    const labelOffset = R + 14;
    ctx.font = '500 11px -apple-system, BlinkMacSystemFont, "Hiragino Sans", sans-serif';
    ctx.textBaseline = 'middle';

    ctx.textAlign = 'center';
    ctx.fillStyle = teal;
    ctx.fillText('正面 0°', cx, Math.max(12, cy - labelOffset));

    ctx.fillStyle = `rgba(${ink}, 0.56)`;
    ctx.fillText('背面 180°', cx, Math.min(h - 12, cy + labelOffset));

    ctx.textAlign = 'left';
    ctx.fillText('右 +90°', Math.min(w - 46, cx + R + 8), cy);

    ctx.textAlign = 'right';
    ctx.fillText('左 -90°', Math.max(46, cx - R - 8), cy);

    // 記録モード時の待機/記録リング
    const padMode = this.callbacks.getPadMode ? this.callbacks.getPadMode() : 'listen';
    if (this.isRecording) {
      ctx.beginPath();
      ctx.arc(cx, cy, R + 3, 0, Math.PI * 2);
      ctx.strokeStyle = dark ? 'rgba(217, 91, 102, 0.85)' : 'rgba(201, 65, 77, 0.85)';
      ctx.lineWidth = 2;
      ctx.setLineDash([5, 4]);
      ctx.stroke();
      ctx.setLineDash([]);
    } else if (padMode === 'record') {
      ctx.beginPath();
      ctx.arc(cx, cy, R + 2, 0, Math.PI * 2);
      ctx.strokeStyle = dark ? 'rgba(217, 91, 102, 0.34)' : 'rgba(201, 65, 77, 0.38)';
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }

    // 中心リスナーアイコン（頭＋耳＋正面矢印）
    this.drawListenerIcon(ctx, cx, cy);

    // 各トラックの軌跡を描画（非選択を薄く、選択中を濃く）
    for (const track of tracks) {
      const isSelected = track.id === selectedTrackId;
      this.drawTrajectoryPath(ctx, track, isSelected);
    }

    // 各トラックの現在位置アイコンを描画（選択中を最前面に）
    const ordered = [...tracks].sort((a, b) =>
      a.id === selectedTrackId ? 1 : b.id === selectedTrackId ? -1 : 0
    );

    for (const track of ordered) {
      const isSelected = track.id === selectedTrackId;
      this.drawTrackNode(ctx, track, isSelected, isPlaying);
    }

    // 音源が空のときのガイドテキスト
    if (tracks.length === 0) {
      ctx.fillStyle = `rgba(${ink}, 0.48)`;
      ctx.font = '13px -apple-system, BlinkMacSystemFont, "Hiragino Sans", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('音声ファイルを追加すると', cx, cy + 44);
      ctx.fillText('ここに音源が表示されます', cx, cy + 62);
    }
  }

  drawListenerIcon(ctx, cx, cy) {
    const dark = this.isDark;
    // 正面方向の小三角
    ctx.fillStyle = dark ? '#3CA69B' : '#1E8A7E';
    ctx.beginPath();
    ctx.moveTo(cx, cy - 17);
    ctx.lineTo(cx - 4.5, cy - 10);
    ctx.lineTo(cx + 4.5, cy - 10);
    ctx.closePath();
    ctx.fill();

    // 左右の耳
    ctx.fillStyle = dark ? 'rgba(255, 255, 255, 0.35)' : 'rgba(20, 21, 24, 0.32)';
    ctx.beginPath();
    ctx.ellipse(cx - 10, cy, 2.2, 4.8, 0, 0, Math.PI * 2);
    ctx.ellipse(cx + 10, cy, 2.2, 4.8, 0, 0, Math.PI * 2);
    ctx.fill();

    // 頭部円
    ctx.fillStyle = dark ? '#141619' : '#FFFFFF';
    ctx.strokeStyle = dark ? 'rgba(255, 255, 255, 0.55)' : 'rgba(20, 21, 24, 0.55)';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.arc(cx, cy, 8.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }

  drawTrajectoryPath(ctx, track, isSelected) {
    const pts = track.trajectory.points;
    if (pts.length < 2) return;

    ctx.save();
    ctx.beginPath();
    const first = this.polarToCanvas(pts[0].azimuth, pts[0].distance);
    ctx.moveTo(first.x, first.y);

    // 補間点も細かくサンプリングして滑らかな曲線（特に背面またぎ）を描く
    const duration = pts[pts.length - 1].time - pts[0].time;
    const samples = Math.min(180, Math.max(pts.length * 2, 48));
    if (duration > 0) {
      for (let i = 1; i <= samples; i++) {
        const t = pts[0].time + (duration * i) / samples;
        const pos = track.trajectory.getPositionAt(t);
        const p = this.polarToCanvas(pos.azimuth, pos.distance);
        ctx.lineTo(p.x, p.y);
      }
    } else {
      for (let i = 1; i < pts.length; i++) {
        const p = this.polarToCanvas(pts[i].azimuth, pts[i].distance);
        ctx.lineTo(p.x, p.y);
      }
    }

    ctx.strokeStyle = track.color;
    ctx.globalAlpha = isSelected ? 0.65 : 0.22;
    ctx.lineWidth = isSelected ? 2.5 : 1.5;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.stroke();

    // 選択中はキーフレームの節を小さな点で表示
    if (isSelected && pts.length <= 60) {
      ctx.fillStyle = track.color;
      ctx.globalAlpha = 0.7;
      for (const p of pts) {
        const pt = this.polarToCanvas(p.azimuth, p.distance);
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, 2.2, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.restore();
  }

  drawTrackNode(ctx, track, isSelected, isPlaying) {
    const pos = track.currentPos;
    const pt = this.polarToCanvas(pos.azimuth, pos.distance);

    ctx.save();

    // 再生中の波紋アニメーション
    if (isPlaying && !track.muted) {
      const wave = (Math.sin(this.pulsePhase) + 1) * 0.5;
      const pulseR = (isSelected ? 16 : 12) + wave * 12;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, pulseR, 0, Math.PI * 2);
      ctx.strokeStyle = track.color;
      ctx.globalAlpha = (1 - wave) * (isSelected ? 0.55 : 0.25);
      ctx.lineWidth = 2;
      ctx.stroke();
    }

    // 選択中ハロー
    if (isSelected) {
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 17, 0, Math.PI * 2);
      ctx.fillStyle = track.color;
      ctx.globalAlpha = 0.22;
      ctx.fill();
    }

    // 本体ドット
    const dark = this.isDark;
    ctx.globalAlpha = track.muted ? 0.4 : 1.0;
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, isSelected ? 11 : 8, 0, Math.PI * 2);
    ctx.fillStyle = track.color;
    ctx.fill();
    ctx.strokeStyle = isSelected
      ? (dark ? '#ffffff' : '#141518')
      : (dark ? 'rgba(15, 23, 42, 0.8)' : 'rgba(255, 255, 255, 0.9)');
    ctx.lineWidth = isSelected ? 2.4 : 1.5;
    ctx.stroke();

    // 仰角インジケーター（上/下の小さな三角）
    if (Math.abs(pos.elevation) >= 10) {
      const up = pos.elevation > 0;
      const offsetY = up ? -16 : 16;
      ctx.fillStyle = dark ? '#EDEDEF' : '#141518';
      ctx.beginPath();
      if (up) {
        ctx.moveTo(pt.x, pt.y + offsetY - 4);
        ctx.lineTo(pt.x - 4, pt.y + offsetY + 2);
        ctx.lineTo(pt.x + 4, pt.y + offsetY + 2);
      } else {
        ctx.moveTo(pt.x, pt.y + offsetY + 4);
        ctx.lineTo(pt.x - 4, pt.y + offsetY - 2);
        ctx.lineTo(pt.x + 4, pt.y + offsetY - 2);
      }
      ctx.closePath();
      ctx.fill();
    }

    // 音源名ラベル
    const shortName = track.name.length > 10 ? `${track.name.slice(0, 9)}…` : track.name;
    ctx.font = isSelected
      ? '600 11px -apple-system, BlinkMacSystemFont, "Hiragino Sans", sans-serif'
      : '10px -apple-system, BlinkMacSystemFont, "Hiragino Sans", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillStyle = isSelected
      ? (dark ? '#EDEDEF' : '#141518')
      : (dark ? 'rgba(237, 237, 239, 0.72)' : 'rgba(20, 21, 24, 0.68)');
    ctx.fillText(shortName, pt.x, pt.y + (isSelected ? 15 : 11));

    ctx.restore();
  }
}
