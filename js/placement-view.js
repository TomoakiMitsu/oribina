/**
 * placement-view.js
 * 音源配置モードの空間操作パッド（Canvas）
 * - 2Dモード：真上から見た円形パッド（方位角＋距離を操作）
 * - 3D天蓋モード：斜め上から見た半球ドーム（方位角＋仰角を立体的に操作、床面ドロップライン付き）
 * - 視聴モード（デフォルト）では軌跡を保護、記録モード再生中のドラッグで軌跡を自動記録
 */

import {
  DEG_TO_RAD,
  RAD_TO_DEG,
  MIN_DISTANCE,
  DEFAULT_MAX_DISTANCE,
  clamp,
  wrapAngle,
  drawTrackShape,
} from './trajectory.js?v=22';

const TILT_RAD = 34 * DEG_TO_RAD;
const SIN_TILT = Math.sin(TILT_RAD);
const COS_TILT = Math.cos(TILT_RAD);

export class PlacementPadView {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {object} callbacks
   */
  constructor(canvas, callbacks) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.callbacks = callbacks;

    this.viewMode = '2d'; // '2d' | '3d'
    this.markerStyle = 'color'; // 'color' | 'shape'
    this.maxDistance = callbacks.maxDistance ?? DEFAULT_MAX_DISTANCE;
    this.isProMode = Boolean(callbacks.isProMode);

    // 3D天蓋カメラ視点（右ドラッグで回転可能）
    this.camYaw = 0; // 度
    this.camTilt = 34; // 度 (10 〜 82)
    this.isOrbiting = false;
    this.orbitLastX = 0;
    this.orbitLastY = 0;

    this.width = 300;
    this.height = 300;
    this.cx = 150;
    this.cy = 150;
    this.radius = 110;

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

  setViewMode(mode) {
    this.viewMode = mode === '3d' ? '3d' : '2d';
  }

  setMarkerStyle(style) {
    this.markerStyle = style === 'shape' ? 'shape' : 'color';
  }

  getTrackVisualColor(track) {
    if (this.markerStyle === 'shape') {
      return this.isDark ? '#3CA69B' : '#1E8A7E';
    }
    return track.color;
  }

  setMaxDistance(distMeters) {
    this.maxDistance = clamp(distMeters, 0.5, 10.0);
  }

  reset3DCamera() {
    this.camYaw = 0;
    this.camTilt = 34;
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

  // ==================== 2D 座標変換 ====================
  polarToCanvas(azimuthDeg, distance) {
    const span = Math.max(0.1, this.maxDistance - MIN_DISTANCE);
    const normR = clamp((distance - MIN_DISTANCE) / span, 0, 1);
    const r = (0.08 + normR * 0.92) * this.radius;
    const rad = azimuthDeg * DEG_TO_RAD;
    return {
      x: this.cx + Math.sin(rad) * r,
      y: this.cy - Math.cos(rad) * r,
    };
  }

  canvasToPolar(x, y) {
    const dx = x - this.cx;
    const dy = y - this.cy;
    const distPx = Math.hypot(dx, dy);
    const azimuth = wrapAngle(Math.atan2(dx, -dy) * RAD_TO_DEG);
    const rawRatio = clamp(distPx / this.radius, 0.08, 1);
    const normR = clamp((rawRatio - 0.08) / 0.92, 0, 1);
    const distance = MIN_DISTANCE + normR * (this.maxDistance - MIN_DISTANCE);
    return {
      azimuth: Math.round(azimuth * 10) / 10,
      distance: Math.round(distance * 100) / 100,
    };
  }

  // ==================== 3D 天蓋 座標変換 ====================
  get3DGeometry() {
    const scale = this.radius * 1.1;
    const baseCy = this.cy + this.radius * 0.32;
    return { cx: this.cx, baseCy, scale };
  }

  /**
   * 球面座標 (azimuth, elevation, distance) → 3D天蓋上の2Dスクリーン座標
   * 右ドラッグで変更した camYaw / camTilt を反映する
   */
  project3D(azimuthDeg, elevationDeg, distance) {
    const { cx, baseCy, scale } = this.get3DGeometry();
    const span = Math.max(0.1, this.maxDistance - MIN_DISTANCE);
    const normR = 0.14 + clamp((distance - MIN_DISTANCE) / span, 0, 1) * 0.86;
    const az = azimuthDeg * DEG_TO_RAD;
    const el = elevationDeg * DEG_TO_RAD;

    const cosEl = Math.cos(el);
    const x0 = normR * cosEl * Math.sin(az);
    const y0 = normR * Math.sin(el);
    const z0 = -normR * cosEl * Math.cos(az); // 正面(-Z), 背面(+Z)

    // カメラ水平回転 (-camYaw)
    const yawRad = this.camYaw * DEG_TO_RAD;
    const cosY = Math.cos(yawRad);
    const sinY = Math.sin(yawRad);
    const x = x0 * cosY + z0 * sinY;
    const z = -x0 * sinY + z0 * cosY;

    const tiltRad = this.camTilt * DEG_TO_RAD;
    const sinT = Math.sin(tiltRad);
    const cosT = Math.cos(tiltRad);

    const sx = cx + x * scale;
    const sy = baseCy + z * sinT * scale - y0 * cosT * scale;
    const depth = z * cosT + y0 * sinT;
    return { x: sx, y: sy, depth };
  }

  /**
   * 3D天蓋上のポインタ位置 (px, py) に最も近い (azimuth, elevation) を現在距離の球面上で探索
   * 前回の位置との連続性を考慮して、正面側と背面側の不要なジャンプを抑える
   */
  canvasToCanopy(px, py, currentPos) {
    const dist = currentPos.distance;
    const prevAz = currentPos.azimuth;
    const prevEl = currentPos.elevation;

    let bestAz = prevAz;
    let bestEl = prevEl;
    let bestScore = Infinity;

    // 1. 粗探索（方位24分割 × 仰角-15°〜+90°）
    for (let az = -180; az < 180; az += 15) {
      for (let el = -15; el <= 90; el += 15) {
        const p = this.project3D(az, el, dist);
        const d2 = (p.x - px) ** 2 + (p.y - py) ** 2;
        // 連続性ペナルティ（同じ画面位置に重なる奥/手前のうち近い方を自然に選ぶ）
        const dAz = Math.abs(wrapAngle(az - prevAz));
        const dEl = Math.abs(el - prevEl);
        const contPenalty = (dAz * 0.12 + dEl * 0.12) ** 2;
        const score = d2 + contPenalty;
        if (score < bestScore) {
          bestScore = score;
          bestAz = az;
          bestEl = el;
        }
      }
    }

    // 2. 局所精細探索（2段階リファインで滑らかに吸い付かせる）
    let step = 5;
    for (let pass = 0; pass < 2; pass++) {
      const centerAz = bestAz;
      const centerEl = bestEl;
      for (let da = -step * 3; da <= step * 3; da += step) {
        for (let de = -step * 3; de <= step * 3; de += step) {
          const az = wrapAngle(centerAz + da);
          const el = clamp(centerEl + de, -30, 90);
          const p = this.project3D(az, el, dist);
          const d2 = (p.x - px) ** 2 + (p.y - py) ** 2;
          const dAz = Math.abs(wrapAngle(az - prevAz));
          const dEl = Math.abs(el - prevEl);
          const score = d2 + (dAz * 0.08 + dEl * 0.08) ** 2;
          if (score < bestScore) {
            bestScore = score;
            bestAz = az;
            bestEl = el;
          }
        }
      }
      step = 1;
    }

    return {
      azimuth: Math.round(wrapAngle(bestAz) * 10) / 10,
      elevation: Math.round(clamp(bestEl, -30, 90) * 10) / 10,
    };
  }

  getTrackScreenPoint(track) {
    const pos = track.currentPos;
    if (this.viewMode === '3d') {
      return this.project3D(pos.azimuth, pos.elevation, pos.distance);
    }
    return this.polarToCanvas(pos.azimuth, pos.distance);
  }

  getPointerCoords(e) {
    const rect = this.canvas.getBoundingClientRect();
    return {
      x: e.clientX - rect.left,
      y: e.clientY - rect.top,
    };
  }

  bindEvents() {
    // 3D天蓋で右クリックドラッグを使えるようコンテキストメニューを抑止
    this.canvas.addEventListener('contextmenu', (e) => {
      if (this.viewMode === '3d') {
        e.preventDefault();
      }
    });

    this.canvas.addEventListener('pointerdown', (e) => {
      // 3D天蓋モードでの右クリックドラッグ → 視点（カメラ）回転
      if (this.viewMode === '3d' && e.button === 2) {
        e.preventDefault();
        this.canvas.setPointerCapture(e.pointerId);
        this.activePointerId = e.pointerId;
        this.isOrbiting = true;
        this.orbitLastX = e.clientX;
        this.orbitLastY = e.clientY;
        return;
      }

      if (e.button !== 0 && e.pointerType === 'mouse') return;

      let targetTrack = this.callbacks.getSelectedTrack();
      const tracks = this.callbacks.getTracks();
      if (tracks.length === 0) return;

      const { x, y } = this.getPointerCoords(e);

      // いずれかの発音体アイコンを直接掴んだ場合は、その発音体を選択して即座にドラッグ開始
      let hitTrack = null;
      let hitDist = 24;
      for (const t of tracks) {
        const pt = this.getTrackScreenPoint(t);
        const d = Math.hypot(x - pt.x, y - pt.y);
        if (d <= hitDist) {
          hitDist = d;
          hitTrack = t;
        }
      }
      if (hitTrack) {
        targetTrack = hitTrack;
        if (!this.callbacks.getSelectedTrack() || this.callbacks.getSelectedTrack().id !== hitTrack.id) {
          this.callbacks.onSelectTrack(hitTrack.id);
        }
      }

      if (!targetTrack) return;

      e.preventDefault();
      this.canvas.setPointerCapture(e.pointerId);
      this.activePointerId = e.pointerId;
      this.isDragging = true;
      this.canvas.style.cursor = 'grabbing';

      const isPlaying = this.callbacks.isPlaying();
      const padMode = this.callbacks.getPadMode ? this.callbacks.getPadMode() : 'listen';
      this.isRecording = !this.isProMode && padMode === 'record' && isPlaying;
      this.lastRecordTime = null;

      if (this.isProMode || padMode === 'record' || !targetTrack.trajectory.hasTrajectory()) {
        targetTrack.trajectory.pushUndoSnapshot();
      }

      this.applyDragFromCanvas(targetTrack, x, y);
      this.callbacks.onDragStateChange(true, this.isRecording);
    });

    this.canvas.addEventListener('pointermove', (e) => {
      // 非ドラッグ時：発音体アイコンにホバーすると grab カーソルを表示
      if (!this.isDragging && !this.isOrbiting) {
        const { x, y } = this.getPointerCoords(e);
        const tracks = this.callbacks.getTracks();
        let hoveringNode = false;
        for (const t of tracks) {
          const pt = this.getTrackScreenPoint(t);
          if (Math.hypot(x - pt.x, y - pt.y) <= 22) {
            hoveringNode = true;
            break;
          }
        }
        this.canvas.style.cursor = hoveringNode ? 'grab' : 'crosshair';
        return;
      }

      if (e.pointerId !== this.activePointerId) return;

      if (this.isOrbiting) {
        e.preventDefault();
        const dx = e.clientX - this.orbitLastX;
        const dy = e.clientY - this.orbitLastY;
        this.orbitLastX = e.clientX;
        this.orbitLastY = e.clientY;
        this.camYaw = wrapAngle(this.camYaw - dx * 0.45);
        this.camTilt = clamp(this.camTilt + dy * 0.35, 10, 82);
        return;
      }

      if (!this.isDragging) return;
      const selectedTrack = this.callbacks.getSelectedTrack();
      if (!selectedTrack) return;

      e.preventDefault();
      const { x, y } = this.getPointerCoords(e);
      this.applyDragFromCanvas(selectedTrack, x, y);
    });

    const endDrag = (e) => {
      if (e && e.pointerId !== this.activePointerId) return;
      this.canvas.style.cursor = 'crosshair';
      if (this.isOrbiting) {
        this.isOrbiting = false;
        this.activePointerId = null;
        return;
      }
      if (!this.isDragging) return;
      this.isDragging = false;
      this.isRecording = false;
      this.activePointerId = null;
      this.lastRecordTime = null;
      this.callbacks.onDragStateChange(false, false);
    };

    this.canvas.addEventListener('pointerup', endDrag);
    this.canvas.addEventListener('pointercancel', endDrag);
  }

  applyDragFromCanvas(track, x, y) {
    let newPos;
    if (this.viewMode === '3d') {
      const canopy = this.canvasToCanopy(x, y, track.currentPos);
      newPos = {
        azimuth: canopy.azimuth,
        elevation: canopy.elevation,
        distance: track.currentPos.distance,
      };
    } else {
      const polar = this.canvasToPolar(x, y);
      newPos = {
        azimuth: polar.azimuth,
        elevation: track.currentPos.elevation,
        distance: polar.distance,
      };
    }

    const isPlaying = this.callbacks.isPlaying();
    const padMode = this.callbacks.getPadMode ? this.callbacks.getPadMode() : 'listen';
    const trackTime = this.callbacks.getTrackTime(track);

    if (this.isProMode) {
      // Pro編集モード：視聴・記録の区別なく、軌跡がある場合は現在時刻を更新、なければ固定位置を更新
      this.isRecording = false;
      if (track.trajectory.hasTrajectory()) {
        track.trajectory.upsertPoint(trackTime, newPos, 0.12);
      } else {
        track.trajectory.setBasePosition(newPos);
      }
    } else if (padMode === 'record') {
      if (isPlaying) {
        this.isRecording = true;
        if (this.lastRecordTime !== null && trackTime < this.lastRecordTime - 0.5) {
          this.lastRecordTime = null;
        }
        track.trajectory.recordRangePoint(this.lastRecordTime, trackTime, newPos);
        this.lastRecordTime = trackTime;
      } else {
        track.trajectory.upsertPoint(trackTime, newPos, 0.12);
      }
    } else {
      this.isRecording = false;
      if (!track.trajectory.hasTrajectory()) {
        track.trajectory.setBasePosition(newPos);
      }
    }

    this.callbacks.onPositionEdited(track, newPos);
  }

  /**
   * 毎フレーム描画
   */
  render(tracks, selectedTrackId, isPlaying, dt = 0.016) {
    this.pulsePhase = (this.pulsePhase + dt * 2.2) % (Math.PI * 2);
    this.ctx.clearRect(0, 0, this.width, this.height);

    if (this.viewMode === '3d') {
      this.render3DCanopy(tracks, selectedTrackId, isPlaying);
    } else {
      this.render2DPad(tracks, selectedTrackId, isPlaying);
    }
  }

  // ==================== 2D 円形パッド描画 ====================
  render2DPad(tracks, selectedTrackId, isPlaying) {
    const ctx = this.ctx;
    const w = this.width;
    const h = this.height;
    const cx = this.cx;
    const cy = this.cy;
    const R = this.radius;

    const dark = this.isDark;
    const ink = dark ? '255, 255, 255' : '20, 21, 24';
    const teal = dark ? '#3CA69B' : '#1E8A7E';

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

    // 外周コンパス目盛り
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

    // 距離リング（maxDistance に応じて4分割）
    const maxD = this.maxDistance;
    const distanceRings = [maxD * 0.25, maxD * 0.5, maxD * 0.75, maxD];
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.font = '10px -apple-system, BlinkMacSystemFont, "Hiragino Sans", sans-serif';

    for (let idx = 0; idx < distanceRings.length; idx++) {
      const d = distanceRings[idx];
      if (d < MIN_DISTANCE) continue;
      const pt = this.polarToCanvas(0, d);
      const r = cy - pt.y;
      const isOuter = idx === distanceRings.length - 1;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.strokeStyle = isOuter ? `rgba(${ink}, 0.2)` : `rgba(${ink}, 0.08)`;
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.fillStyle = `rgba(${ink}, 0.38)`;
      const label = d >= 1 ? `${Number(d.toFixed(1))}m` : `${Math.round(d * 100)}cm`;
      ctx.fillText(label, cx + 4, cy - r + 10);
    }

    // 方位ガイド線
    for (let deg = 0; deg < 360; deg += 45) {
      const rad = deg * DEG_TO_RAD;
      const isCardinal = deg % 90 === 0;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + Math.sin(rad) * R, cy - Math.cos(rad) * R);
      ctx.strokeStyle = isCardinal ? `rgba(${ink}, 0.12)` : `rgba(${ink}, 0.05)`;
      ctx.lineWidth = 1;
      ctx.stroke();
    }

    // 方位ラベル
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

    // 記録リング（Pro編集モードでは非表示）
    const padMode = this.callbacks.getPadMode ? this.callbacks.getPadMode() : 'listen';
    if (!this.isProMode && this.isRecording) {
      ctx.beginPath();
      ctx.arc(cx, cy, R + 3, 0, Math.PI * 2);
      ctx.strokeStyle = dark ? 'rgba(217, 91, 102, 0.85)' : 'rgba(201, 65, 77, 0.85)';
      ctx.lineWidth = 2;
      ctx.setLineDash([5, 4]);
      ctx.stroke();
      ctx.setLineDash([]);
    } else if (!this.isProMode && padMode === 'record') {
      ctx.beginPath();
      ctx.arc(cx, cy, R + 2, 0, Math.PI * 2);
      ctx.strokeStyle = dark ? 'rgba(217, 91, 102, 0.34)' : 'rgba(201, 65, 77, 0.38)';
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }

    this.drawListenerIcon(ctx, cx, cy);

    for (const track of tracks) {
      this.drawTrajectoryPath2D(ctx, track, track.id === selectedTrackId);
    }

    const ordered = [...tracks].sort((a, b) =>
      a.id === selectedTrackId ? 1 : b.id === selectedTrackId ? -1 : 0
    );

    for (const track of ordered) {
      const pt = this.polarToCanvas(track.currentPos.azimuth, track.currentPos.distance);
      this.drawTrackNode(ctx, track, pt, track.id === selectedTrackId, isPlaying);
    }

    if (tracks.length === 0) {
      ctx.fillStyle = `rgba(${ink}, 0.48)`;
      ctx.font = '13px -apple-system, BlinkMacSystemFont, "Hiragino Sans", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('音声ファイルを追加すると', cx, cy + 44);
      ctx.fillText('ここに音源が表示されます', cx, cy + 62);
    }
  }

  // ==================== 3D 天蓋（ドーム）描画 ====================
  render3DCanopy(tracks, selectedTrackId, isPlaying) {
    const ctx = this.ctx;
    const dark = this.isDark;
    const ink = dark ? '255, 255, 255' : '20, 21, 24';
    const teal = dark ? '#3CA69B' : '#1E8A7E';
    const { cx, baseCy, scale } = this.get3DGeometry();
    const maxD = this.maxDistance;
    const sinT = Math.sin(this.camTilt * DEG_TO_RAD);

    // 1. 底面（水平面 0°）の淡い塗り
    ctx.save();
    ctx.beginPath();
    ctx.ellipse(cx, baseCy, scale, scale * sinT, 0, 0, Math.PI * 2);
    ctx.fillStyle = dark ? 'rgba(255, 255, 255, 0.025)' : 'rgba(20, 21, 24, 0.03)';
    ctx.fill();
    ctx.restore();

    // 2. 底面の距離リング（50%, 100%）
    for (const d of [maxD * 0.5, maxD]) {
      ctx.beginPath();
      for (let az = -180; az <= 180; az += 5) {
        const p = this.project3D(az, 0, d);
        if (az === -180) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      }
      ctx.strokeStyle = d === maxD ? `rgba(${ink}, 0.24)` : `rgba(${ink}, 0.1)`;
      ctx.lineWidth = d === maxD ? 1.2 : 0.9;
      ctx.stroke();
    }

    // 3. 底面の方位十字線（正面-背面、左-右）
    for (const [a1, a2] of [[0, 180], [-90, 90]]) {
      const p1 = this.project3D(a1, 0, maxD);
      const p2 = this.project3D(a2, 0, maxD);
      ctx.beginPath();
      ctx.moveTo(p1.x, p1.y);
      ctx.lineTo(p2.x, p2.y);
      ctx.strokeStyle = a1 === 0
        ? (dark ? 'rgba(60, 166, 155, 0.28)' : 'rgba(30, 138, 126, 0.28)')
        : `rgba(${ink}, 0.12)`;
      ctx.lineWidth = 1;
      ctx.stroke();
    }

    // 4. 天蓋ドームの緯線リング（仰角 +30°, +60°）
    for (const el of [30, 60]) {
      ctx.beginPath();
      for (let az = -180; az <= 180; az += 6) {
        const p = this.project3D(az, el, maxD);
        if (az === -180) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      }
      ctx.strokeStyle = `rgba(${ink}, ${el === 30 ? 0.14 : 0.1})`;
      ctx.lineWidth = 0.9;
      ctx.stroke();
    }

    // 5. 天蓋ドームの経線アーチ
    for (let az = -180; az < 180; az += 45) {
      const isFront = az === 0;
      const isCardinal = az % 90 === 0;
      ctx.beginPath();
      for (let el = 0; el <= 90; el += 5) {
        const p = this.project3D(az, el, maxD);
        if (el === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      }
      if (isFront) {
        ctx.strokeStyle = dark ? 'rgba(60, 166, 155, 0.4)' : 'rgba(30, 138, 126, 0.42)';
        ctx.lineWidth = 1.2;
      } else if (isCardinal) {
        ctx.strokeStyle = `rgba(${ink}, 0.16)`;
        ctx.lineWidth = 1;
      } else {
        ctx.strokeStyle = `rgba(${ink}, 0.08)`;
        ctx.lineWidth = 0.8;
      }
      ctx.stroke();
    }

    // 6. 記録モード時の赤枠（Pro編集モードでは非表示）
    const padMode = this.callbacks.getPadMode ? this.callbacks.getPadMode() : 'listen';
    if (!this.isProMode && (padMode === 'record' || this.isRecording)) {
      ctx.save();
      ctx.beginPath();
      for (let az = -180; az <= 180; az += 6) {
        const p = this.project3D(az, 0, maxD);
        if (az === -180) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      }
      ctx.strokeStyle = this.isRecording
        ? (dark ? 'rgba(217, 91, 102, 0.85)' : 'rgba(201, 65, 77, 0.85)')
        : (dark ? 'rgba(217, 91, 102, 0.38)' : 'rgba(201, 65, 77, 0.42)');
      ctx.lineWidth = this.isRecording ? 2 : 1.3;
      if (this.isRecording) ctx.setLineDash([5, 4]);
      ctx.stroke();
      ctx.restore();
    }

    // 7. 方位・天頂ラベル
    ctx.font = '500 11px -apple-system, BlinkMacSystemFont, "Hiragino Sans", sans-serif';
    ctx.textBaseline = 'middle';

    const pTop = this.project3D(0, 90, maxD);
    ctx.textAlign = 'center';
    ctx.fillStyle = `rgba(${ink}, 0.52)`;
    ctx.fillText('天頂 +90°', pTop.x, Math.max(12, pTop.y - 12));

    const pFront = this.project3D(0, 0, maxD);
    ctx.fillStyle = teal;
    ctx.fillText('正面 0°', pFront.x, pFront.y - 10);

    const pBack = this.project3D(180, 0, maxD);
    ctx.fillStyle = `rgba(${ink}, 0.56)`;
    ctx.fillText('背面 180°', pBack.x, Math.min(this.height - 10, pBack.y + 14));

    const pRight = this.project3D(90, 0, maxD);
    ctx.textAlign = 'center';
    ctx.fillText('右', clamp(pRight.x, 16, this.width - 16), pRight.y);

    const pLeft = this.project3D(-90, 0, maxD);
    ctx.fillText('左', clamp(pLeft.x, 16, this.width - 16), pLeft.y);

    // 8. 中心リスナーアイコン（底面中心）
    this.drawListenerIcon(ctx, cx, baseCy);

    // 9. 3D軌跡を描画
    for (const track of tracks) {
      this.drawTrajectoryPath3D(ctx, track, track.id === selectedTrackId);
    }

    // 10. 各音源を奥から手前へソートして描画（床面ドロップライン付き）
    const items = tracks.map((track) => {
      const pos = track.currentPos;
      const pt = this.project3D(pos.azimuth, pos.elevation, pos.distance);
      const floorPt = this.project3D(pos.azimuth, 0, pos.distance);
      return { track, pt, floorPt };
    });
    items.sort((a, b) => {
      if (a.track.id === selectedTrackId) return 1;
      if (b.track.id === selectedTrackId) return -1;
      return a.pt.depth - b.pt.depth;
    });

    for (const { track, pt, floorPt } of items) {
      const isSelected = track.id === selectedTrackId;

      // 床面への垂直ドロップライン＆影ドット（高さが直感的に分かる）
      const visColor = this.getTrackVisualColor(track);
      if (Math.abs(track.currentPos.elevation) >= 2) {
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(floorPt.x, floorPt.y);
        ctx.lineTo(pt.x, pt.y);
        ctx.strokeStyle = visColor;
        ctx.globalAlpha = isSelected ? 0.55 : 0.28;
        ctx.lineWidth = 1.2;
        ctx.setLineDash([3, 3]);
        ctx.stroke();
        ctx.setLineDash([]);

        ctx.beginPath();
        ctx.arc(floorPt.x, floorPt.y, 3, 0, Math.PI * 2);
        ctx.fillStyle = visColor;
        ctx.globalAlpha = isSelected ? 0.45 : 0.22;
        ctx.fill();
        ctx.restore();
      }

      this.drawTrackNode(ctx, track, pt, isSelected, isPlaying);
    }

    if (tracks.length === 0) {
      ctx.fillStyle = `rgba(${ink}, 0.48)`;
      ctx.font = '13px -apple-system, BlinkMacSystemFont, "Hiragino Sans", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('音声ファイルを追加すると', cx, baseCy - 18);
      ctx.fillText('天蓋上に音源が表示されます', cx, baseCy + 2);
    }
  }

  drawListenerIcon(ctx, cx, cy) {
    const dark = this.isDark;
    ctx.fillStyle = dark ? '#3CA69B' : '#1E8A7E';
    ctx.beginPath();
    ctx.moveTo(cx, cy - 15);
    ctx.lineTo(cx - 4, cy - 9);
    ctx.lineTo(cx + 4, cy - 9);
    ctx.closePath();
    ctx.fill();

    ctx.fillStyle = dark ? 'rgba(255, 255, 255, 0.35)' : 'rgba(20, 21, 24, 0.32)';
    ctx.beginPath();
    ctx.ellipse(cx - 9, cy, 2, 4.2, 0, 0, Math.PI * 2);
    ctx.ellipse(cx + 9, cy, 2, 4.2, 0, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = dark ? '#141619' : '#FFFFFF';
    ctx.strokeStyle = dark ? 'rgba(255, 255, 255, 0.55)' : 'rgba(20, 21, 24, 0.55)';
    ctx.lineWidth = 1.3;
    ctx.beginPath();
    ctx.arc(cx, cy, 7.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }

  drawTrajectoryPath2D(ctx, track, isSelected) {
    const pts = track.trajectory.points;
    if (pts.length < 2) return;

    ctx.save();
    ctx.beginPath();
    const first = this.polarToCanvas(pts[0].azimuth, pts[0].distance);
    ctx.moveTo(first.x, first.y);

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

    ctx.strokeStyle = this.getTrackVisualColor(track);
    ctx.globalAlpha = isSelected ? 0.65 : 0.22;
    ctx.lineWidth = isSelected ? 2.4 : 1.4;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.stroke();
    ctx.restore();
  }

  drawTrajectoryPath3D(ctx, track, isSelected) {
    const pts = track.trajectory.points;
    if (pts.length < 2) return;

    ctx.save();
    ctx.beginPath();
    const first = this.project3D(pts[0].azimuth, pts[0].elevation, pts[0].distance);
    ctx.moveTo(first.x, first.y);

    const duration = pts[pts.length - 1].time - pts[0].time;
    const samples = Math.min(160, Math.max(pts.length * 2, 48));
    if (duration > 0) {
      for (let i = 1; i <= samples; i++) {
        const t = pts[0].time + (duration * i) / samples;
        const pos = track.trajectory.getPositionAt(t);
        const p = this.project3D(pos.azimuth, pos.elevation, pos.distance);
        ctx.lineTo(p.x, p.y);
      }
    } else {
      for (let i = 1; i < pts.length; i++) {
        const p = this.project3D(pts[i].azimuth, pts[i].elevation, pts[i].distance);
        ctx.lineTo(p.x, p.y);
      }
    }

    ctx.strokeStyle = this.getTrackVisualColor(track);
    ctx.globalAlpha = isSelected ? 0.7 : 0.25;
    ctx.lineWidth = isSelected ? 2.4 : 1.4;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.stroke();
    ctx.restore();
  }

  drawTrackNode(ctx, track, pt, isSelected, isPlaying) {
    const pos = track.currentPos;
    const dark = this.isDark;
    const visColor = this.getTrackVisualColor(track);
    const shape = this.markerStyle === 'shape' ? (track.shape || 'circle') : 'circle';

    ctx.save();

    if (isPlaying && !track.muted) {
      const wave = (Math.sin(this.pulsePhase) + 1) * 0.5;
      const pulseR = (isSelected ? 16 : 12) + wave * 12;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, pulseR, 0, Math.PI * 2);
      ctx.strokeStyle = visColor;
      ctx.globalAlpha = (1 - wave) * (isSelected ? 0.55 : 0.25);
      ctx.lineWidth = 2;
      ctx.stroke();
    }

    if (isSelected) {
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 17, 0, Math.PI * 2);
      ctx.fillStyle = visColor;
      ctx.globalAlpha = 0.22;
      ctx.fill();
    }

    ctx.globalAlpha = track.muted ? 0.4 : 1.0;
    const strokeColor = isSelected
      ? (dark ? '#ffffff' : '#141518')
      : (dark ? 'rgba(15, 23, 42, 0.8)' : 'rgba(255, 255, 255, 0.9)');
    drawTrackShape(ctx, shape, pt.x, pt.y, isSelected ? 11 : 8, visColor, strokeColor, isSelected ? 2.4 : 1.5);

    // 2Dモードのみ上下仰角インジケーター表示（3Dでは高さ自体で表現）
    if (this.viewMode === '2d' && Math.abs(pos.elevation) >= 10) {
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
