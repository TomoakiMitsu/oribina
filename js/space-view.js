/**
 * space-view.js
 * 再生空間モードの3D半球座標グリッド＋右下鳥瞰図＋センサー/スワイプ視点制御
 * - プラネタリウム風の装飾は使わず、方位角・仰角が明瞭な部屋/天蓋の座標空間として表現
 * - 右下に上＝正面固定の鳥瞰図（自分の位置、視野範囲、各音源）を描画
 * - DeviceOrientationEvent（iOS許可要求含む）＋視点リセット＋スワイプフォールバック
 */

import {
  DEG_TO_RAD,
  RAD_TO_DEG,
  MAX_DISTANCE,
  MIN_DISTANCE,
  clamp,
  wrapAngle,
  sphericalToCartesian,
  drawTrackShape,
} from './trajectory.js?v=15';

const FOV_DEG = 78;

/**
 * DeviceOrientation (alpha, beta, gamma) + screen orientation から
 * 世界空間における端末の「視線ベクトル」を回転行列で算出し、rawYaw / rawPitch を返す
 */
function computeOrientationYawPitch(alphaDeg, betaDeg, gammaDeg) {
  const alpha = (alphaDeg || 0) * DEG_TO_RAD;
  const beta = (betaDeg || 0) * DEG_TO_RAD;
  const gamma = (gammaDeg || 0) * DEG_TO_RAD;

  // Z-X'-Y'' intrinsic rotation matrix (device -> world)
  const cZ = Math.cos(alpha);
  const sZ = Math.sin(alpha);
  const cX = Math.cos(beta);
  const sX = Math.sin(beta);
  const cY = Math.cos(gamma);
  const sY = Math.sin(gamma);

  // 端末の背面カメラ方向 (0, 0, -1) を世界座標へ変換
  // R = Rz(alpha) * Rx(beta) * Ry(gamma)
  // 第3列 (0,0,1) の符号反転 = (-r02, -r12, -r22)
  const vx = -(cZ * sY + sZ * sX * cY);
  const vy = -(sZ * sY - cZ * sX * cY);
  const vz = -(cX * cY);

  // 世界座標系: X=東, Y=北, Z=上
  // 水平方位角（時計回り正）と仰角を算出
  const rawYaw = Math.atan2(vx, vy) * RAD_TO_DEG;
  const horiz = Math.hypot(vx, vy);
  const rawPitch = Math.atan2(vz, horiz) * RAD_TO_DEG;

  return { rawYaw: wrapAngle(rawYaw), rawPitch: clamp(rawPitch, -89, 89) };
}

export class SpaceView {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {object} callbacks
   */
  constructor(canvas, callbacks) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.callbacks = callbacks;

    this.width = 360;
    this.height = 500;

    // 現在の視点（度）
    this.viewYaw = 0;
    this.viewPitch = 0;

    // センサー関連
    this.sensorSupported = typeof window !== 'undefined' && 'DeviceOrientationEvent' in window;
    this.sensorActive = false;
    this.sensorHasData = false;
    this.sensorPermissionState = 'idle'; // 'idle' | 'granted' | 'denied' | 'unavailable'
    this.lastRawYaw = 0;
    this.lastRawPitch = 0;
    this.zeroYaw = 0;
    this.zeroPitch = 0;
    this.sensorTimeoutId = null;

    // スワイプ＆発音体ドラッグ操作関連
    this.isSwiping = false;
    this.draggingTrack = null;
    this.swipePointerId = null;
    this.lastPointerX = 0;
    this.lastPointerY = 0;

    this.pulsePhase = 0;
    this.markerStyle = 'color'; // 'color' | 'shape'

    this.colorSchemeQuery = window.matchMedia('(prefers-color-scheme: dark)');
    this.isDark = this.colorSchemeQuery.matches;
    this.colorSchemeQuery.addEventListener('change', (e) => {
      this.isDark = e.matches;
    });

    this.handleDeviceOrientation = this.handleDeviceOrientation.bind(this);
    this.bindSwipeEvents();
    this.resize();
  }

  setMarkerStyle(style) {
    this.markerStyle = style === 'shape' ? 'shape' : 'color';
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
  }

  /**
   * センサー利用許可を要求して開始する（ユーザー操作から呼ぶ）
   */
  async enableSensor() {
    if (!this.sensorSupported) {
      this.sensorPermissionState = 'unavailable';
      this.sensorActive = false;
      this.callbacks.onSensorStatusChange('unavailable', 'この端末は向きセンサー非対応のため、スワイプで見回せます');
      return false;
    }

    try {
      if (typeof DeviceOrientationEvent.requestPermission === 'function') {
        const result = await DeviceOrientationEvent.requestPermission();
        if (result !== 'granted') {
          this.sensorPermissionState = 'denied';
          this.sensorActive = false;
          this.callbacks.onSensorStatusChange('denied', 'センサーが許可されませんでした。画面をスワイプして見回せます');
          return false;
        }
      }
    } catch (_) {
      this.sensorPermissionState = 'denied';
      this.sensorActive = false;
      this.callbacks.onSensorStatusChange('denied', 'センサー許可を取得できませんでした。画面をスワイプして見回せます');
      return false;
    }

    this.sensorPermissionState = 'granted';
    this.sensorHasData = false;
    this.sensorActive = true;
    window.addEventListener('deviceorientation', this.handleDeviceOrientation, true);

    this.callbacks.onSensorStatusChange('waiting', 'センサーを待機中…（反応しない場合はスワイプで見回せます）');

    // PCブラウザ等でイベントが来ない場合は自動的にスワイプ案内へ切り替え
    clearTimeout(this.sensorTimeoutId);
    this.sensorTimeoutId = setTimeout(() => {
      if (this.sensorActive && !this.sensorHasData) {
        this.disableSensor();
        this.sensorPermissionState = 'unavailable';
        this.callbacks.onSensorStatusChange(
          'unavailable',
          '向きセンサーの値を取得できませんでした。画面をスワイプして見回せます'
        );
      }
    }, 1800);

    return true;
  }

  disableSensor() {
    clearTimeout(this.sensorTimeoutId);
    window.removeEventListener('deviceorientation', this.handleDeviceOrientation, true);
    this.sensorActive = false;
  }

  handleDeviceOrientation(e) {
    if (e.alpha === null && e.beta === null && e.gamma === null) {
      return;
    }
    const { rawYaw, rawPitch } = computeOrientationYawPitch(e.alpha, e.beta, e.gamma);
    this.lastRawYaw = rawYaw;
    this.lastRawPitch = rawPitch;

    if (!this.sensorHasData) {
      // 初回受信時に現在向いている方向を正面・水平として基準設定
      this.sensorHasData = true;
      clearTimeout(this.sensorTimeoutId);
      this.zeroYaw = rawYaw;
      this.zeroPitch = rawPitch;
      this.callbacks.onSensorStatusChange('active', '端末の向きに連動中（スワイプ微調整も可）');
    }

    this.viewYaw = wrapAngle(rawYaw - this.zeroYaw);
    this.viewPitch = clamp(rawPitch - this.zeroPitch, -85, 85);
    this.callbacks.onViewChange(this.viewYaw, this.viewPitch);
  }

  /**
   * 視点リセット：現在向いている方向を正面(0°)・水平(0°)として再設定
   */
  resetView() {
    if (this.sensorActive && this.sensorHasData) {
      this.zeroYaw = this.lastRawYaw;
      this.zeroPitch = this.lastRawPitch;
    }
    this.viewYaw = 0;
    this.viewPitch = 0;
    this.callbacks.onViewChange(this.viewYaw, this.viewPitch);
  }

  /**
   * 画面座標 (sx, sy) の逆投影で世界空間の (azimuth, elevation) を算出
   */
  screenToSpherical(sx, sy) {
    const focal = (Math.min(this.width, this.height) * 0.5) / Math.tan((FOV_DEG * 0.5) * DEG_TO_RAD);
    // カメラ空間の視線ベクトル (cx, cy, -1)
    let cx = (sx - this.width * 0.5) / focal;
    let cy = (this.height * 0.5 - sy) / focal;
    let cz = -1;
    const len = Math.hypot(cx, cy, cz);
    cx /= len;
    cy /= len;
    cz /= len;

    // 1. X軸回りに +pitch 回転
    const pitch = this.viewPitch * DEG_TO_RAD;
    const cosP = Math.cos(pitch);
    const sinP = Math.sin(pitch);
    const x1 = cx;
    const y1 = cy * cosP - cz * sinP;
    const z1 = cy * sinP + cz * cosP;

    // 2. Y軸回りに +yaw 回転
    const yaw = this.viewYaw * DEG_TO_RAD;
    const cosY = Math.cos(yaw);
    const sinY = Math.sin(yaw);
    const wx = x1 * cosY - z1 * sinY;
    const wy = y1;
    const wz = x1 * sinY + z1 * cosY;

    const azimuth = wrapAngle(Math.atan2(wx, -wz) * RAD_TO_DEG);
    const elevation = clamp(Math.asin(clamp(wy, -1, 1)) * RAD_TO_DEG, -89, 89);
    return {
      azimuth: Math.round(azimuth * 10) / 10,
      elevation: Math.round(elevation * 10) / 10,
    };
  }

  hitTestTrack(sx, sy) {
    if (!this.callbacks.getTracks) return null;
    const tracks = this.callbacks.getTracks();
    let best = null;
    let bestDist = 28;
    for (const track of tracks) {
      const pos = track.currentPos;
      const unit = sphericalToCartesian(pos.azimuth, pos.elevation, 5.5);
      const proj = this.projectPoint(unit.x, unit.y, unit.z);
      if (!proj.visible) continue;
      const d = Math.hypot(sx - proj.sx, sy - proj.sy);
      if (d <= bestDist) {
        bestDist = d;
        best = track;
      }
    }
    return best;
  }

  bindSwipeEvents() {
    this.canvas.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      this.canvas.setPointerCapture(e.pointerId);
      this.swipePointerId = e.pointerId;
      this.lastPointerX = e.clientX;
      this.lastPointerY = e.clientY;

      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;

      // 発音体（音源アイコン）を直接掴んだ場合は、その発音体の位置をドラッグ＆ドロップで移動
      const hit = this.hitTestTrack(sx, sy);
      if (hit && this.callbacks.onTrackDragMove) {
        this.draggingTrack = hit;
        this.isSwiping = false;
        this.canvas.style.cursor = 'grabbing';
        if (this.callbacks.onTrackDragStart) {
          this.callbacks.onTrackDragStart(hit);
        }
        const sph = this.screenToSpherical(sx, sy);
        this.callbacks.onTrackDragMove(hit, {
          azimuth: sph.azimuth,
          elevation: sph.elevation,
          distance: hit.currentPos.distance,
        });
        return;
      }

      this.draggingTrack = null;
      this.isSwiping = true;
    });

    this.canvas.addEventListener('pointermove', (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;

      if (!this.isSwiping && !this.draggingTrack) {
        this.canvas.style.cursor = this.hitTestTrack(sx, sy) ? 'grab' : 'default';
        return;
      }

      if (e.pointerId !== this.swipePointerId) return;
      e.preventDefault();

      if (this.draggingTrack && this.callbacks.onTrackDragMove) {
        const sph = this.screenToSpherical(sx, sy);
        this.callbacks.onTrackDragMove(this.draggingTrack, {
          azimuth: sph.azimuth,
          elevation: sph.elevation,
          distance: this.draggingTrack.currentPos.distance,
        });
        return;
      }

      const dx = e.clientX - this.lastPointerX;
      const dy = e.clientY - this.lastPointerY;
      this.lastPointerX = e.clientX;
      this.lastPointerY = e.clientY;

      const sensitivity = 0.28;
      if (this.sensorActive && this.sensorHasData) {
        this.zeroYaw = wrapAngle(this.zeroYaw + dx * sensitivity);
        this.zeroPitch = clamp(this.zeroPitch - dy * sensitivity, -85, 85);
        this.viewYaw = wrapAngle(this.lastRawYaw - this.zeroYaw);
        this.viewPitch = clamp(this.lastRawPitch - this.zeroPitch, -85, 85);
      } else {
        this.viewYaw = wrapAngle(this.viewYaw - dx * sensitivity);
        this.viewPitch = clamp(this.viewPitch + dy * sensitivity, -85, 85);
      }
      this.callbacks.onViewChange(this.viewYaw, this.viewPitch);
    });

    const endSwipe = (e) => {
      if (e && e.pointerId !== this.swipePointerId) return;
      if (this.draggingTrack) {
        this.draggingTrack = null;
        this.swipePointerId = null;
        this.canvas.style.cursor = 'default';
        if (this.callbacks.onTrackDragEnd) {
          this.callbacks.onTrackDragEnd();
        }
        return;
      }
      if (!this.isSwiping) return;
      this.isSwiping = false;
      this.swipePointerId = null;
    };

    this.canvas.addEventListener('pointerup', endSwipe);
    this.canvas.addEventListener('pointercancel', endSwipe);
  }

  /**
   * 3D世界座標 (x, y, z) をカメラ空間に変換し、スクリーン座標 (sx, sy) へ透視投影
   */
  projectPoint(x, y, z) {
    const yaw = this.viewYaw * DEG_TO_RAD;
    const pitch = this.viewPitch * DEG_TO_RAD;

    // 1. Y軸回りに -yaw 回転
    const cosY = Math.cos(yaw);
    const sinY = Math.sin(yaw);
    const x1 = x * cosY + z * sinY;
    const y1 = y;
    const z1 = -x * sinY + z * cosY;

    // 2. X軸回りに -pitch 回転
    const cosP = Math.cos(pitch);
    const sinP = Math.sin(pitch);
    const cx = x1;
    const cy = y1 * cosP + z1 * sinP;
    const cz = -y1 * sinP + z1 * cosP;

    // カメラ前方は -Z（depth > 0 が前方）
    const depth = -cz;
    if (depth <= 0.05) {
      return { visible: false, sx: 0, sy: 0, depth, cx, cy };
    }

    const focal = (Math.min(this.width, this.height) * 0.5) / Math.tan((FOV_DEG * 0.5) * DEG_TO_RAD);
    const sx = this.width * 0.5 + (cx / depth) * focal;
    const sy = this.height * 0.5 - (cy / depth) * focal;

    const inBounds = sx >= -40 && sx <= this.width + 40 && sy >= -40 && sy <= this.height + 40;
    return { visible: inBounds, sx, sy, depth, cx, cy };
  }

  /**
   * 毎フレーム描画
   */
  render(tracks, selectedTrackId, isPlaying, dt = 0.016) {
    const ctx = this.ctx;
    const w = this.width;
    const h = this.height;
    this.pulsePhase = (this.pulsePhase + dt * 2.2) % (Math.PI * 2);

    ctx.clearRect(0, 0, w, h);

    // 背景（ライト: 清潔な白系空間 / ダーク: ニュートラル暗室）
    const bg = ctx.createLinearGradient(0, 0, 0, h);
    if (this.isDark) {
      bg.addColorStop(0, '#0A0B0D');
      bg.addColorStop(0.55, '#0E1013');
      bg.addColorStop(1, '#121418');
    } else {
      bg.addColorStop(0, '#F3F4F6');
      bg.addColorStop(0.55, '#F8F9FA');
      bg.addColorStop(1, '#FFFFFF');
    }
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    // 1. 半球状の座標グリッド
    this.drawHemisphereGrid(ctx);

    // 2. 画面中央の控えめな照準（現在の視線中心）
    this.drawCenterReticle(ctx);

    // 3. 各音源の3D軌跡と位置
    for (const track of tracks) {
      this.draw3DTrajectory(ctx, track, track.id === selectedTrackId);
    }

    // 奥から手前へソートして描画
    const projectedTracks = tracks.map((track) => {
      const pos = track.currentPos;
      // グリッド球面(半径5.5)上に方向をマッピングしつつ距離でサイズ変化させる
      const unit = sphericalToCartesian(pos.azimuth, pos.elevation, 5.5);
      const proj = this.projectPoint(unit.x, unit.y, unit.z);
      return { track, proj };
    });

    projectedTracks.sort((a, b) => b.proj.depth - a.proj.depth);

    for (const { track, proj } of projectedTracks) {
      this.draw3DTrackNode(ctx, track, proj, track.id === selectedTrackId, isPlaying);
    }

    // 4. 右下に鳥瞰図（ミニマップ）
    this.drawBirdseyeMap(ctx, tracks, selectedTrackId, isPlaying);
  }

  drawHemisphereGrid(ctx) {
    const R = 6.0;

    // 緯線（仰角リング: -30°〜+75°）
    const elevations = [-30, -15, 0, 15, 30, 45, 60, 75];
    for (const el of elevations) {
      const isHorizon = el === 0;
      const isMajor = el % 30 === 0;
      ctx.beginPath();
      let started = false;

      for (let az = -180; az <= 180; az += 5) {
        const p = sphericalToCartesian(az, el, R);
        const proj = this.projectPoint(p.x, p.y, p.z);
        if (proj.depth > 0.15) {
          if (!started) {
            ctx.moveTo(proj.sx, proj.sy);
            started = true;
          } else {
            ctx.lineTo(proj.sx, proj.sy);
          }
        } else {
          started = false;
        }
      }

      const dark = this.isDark;
      const ink = dark ? '255, 255, 255' : '20, 21, 24';
      if (isHorizon) {
        ctx.strokeStyle = dark ? 'rgba(60, 166, 155, 0.45)' : 'rgba(30, 138, 126, 0.58)';
        ctx.lineWidth = 1.5;
      } else if (isMajor) {
        ctx.strokeStyle = `rgba(${ink}, ${dark ? 0.16 : 0.2})`;
        ctx.lineWidth = 1.0;
      } else {
        ctx.strokeStyle = `rgba(${ink}, ${dark ? 0.07 : 0.1})`;
        ctx.lineWidth = 0.75;
      }
      ctx.stroke();
    }

    // 経線（方位線: 30°ごと、仰角 -30°〜+90°）
    for (let az = -180; az < 180; az += 30) {
      const isFront = az === 0;
      const isCardinal = az % 90 === 0;
      ctx.beginPath();
      let started = false;

      for (let el = -30; el <= 90; el += 5) {
        const p = sphericalToCartesian(az, el, R);
        const proj = this.projectPoint(p.x, p.y, p.z);
        if (proj.depth > 0.15) {
          if (!started) {
            ctx.moveTo(proj.sx, proj.sy);
            started = true;
          } else {
            ctx.lineTo(proj.sx, proj.sy);
          }
        } else {
          started = false;
        }
      }

      const dark = this.isDark;
      const ink = dark ? '255, 255, 255' : '20, 21, 24';
      if (isFront) {
        ctx.strokeStyle = dark ? 'rgba(60, 166, 155, 0.36)' : 'rgba(30, 138, 126, 0.48)';
        ctx.lineWidth = 1.3;
      } else if (isCardinal) {
        ctx.strokeStyle = dark ? 'rgba(138, 123, 194, 0.3)' : 'rgba(109, 92, 174, 0.36)';
        ctx.lineWidth = 1.0;
      } else {
        ctx.strokeStyle = `rgba(${ink}, ${dark ? 0.08 : 0.11})`;
        ctx.lineWidth = 0.8;
      }
      ctx.stroke();
    }

    // 方位ラベル（水平面上）
    const dark = this.isDark;
    const teal = dark ? '#3CA69B' : '#1E8A7E';
    const violet = dark ? '#9A86D4' : '#6D5CAE';
    const muted = dark ? 'rgba(255, 255, 255, 0.42)' : 'rgba(20, 21, 24, 0.42)';
    const azLabels = [
      { az: 0, text: '正面 0°', color: teal },
      { az: 45, text: '+45°', color: muted },
      { az: 90, text: '右 +90°', color: violet },
      { az: 135, text: '+135°', color: muted },
      { az: 180, text: '背面 180°', color: violet },
      { az: -135, text: '-135°', color: muted },
      { az: -90, text: '左 -90°', color: violet },
      { az: -45, text: '-45°', color: muted },
    ];

    ctx.font = '600 14px -apple-system, BlinkMacSystemFont, "Hiragino Sans", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    for (const item of azLabels) {
      const p = sphericalToCartesian(item.az, 0, R);
      const proj = this.projectPoint(p.x, p.y, p.z);
      if (proj.visible) {
        ctx.fillStyle = item.color;
        ctx.fillText(item.text, proj.sx, proj.sy - 28);
      }
    }

    // 仰角ラベル（正面ライン上＋天頂）
    const elLabels = [30, 60, 90];
    ctx.font = '500 13px -apple-system, BlinkMacSystemFont, "Hiragino Sans", sans-serif';
    for (const el of elLabels) {
      const p = sphericalToCartesian(0, el, R);
      const proj = this.projectPoint(p.x, p.y, p.z);
      if (proj.visible) {
        ctx.fillStyle = this.isDark ? 'rgba(255, 255, 255, 0.56)' : 'rgba(20, 21, 24, 0.56)';
        ctx.fillText(el === 90 ? '天頂 +90°' : `+${el}°`, proj.sx, proj.sy - 12);
      }
    }
  }

  drawCenterReticle(ctx) {
    const cx = this.width * 0.5;
    const cy = this.height * 0.5;
    ctx.save();
    ctx.strokeStyle = this.isDark ? 'rgba(255, 255, 255, 0.24)' : 'rgba(20, 21, 24, 0.24)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cx - 8, cy);
    ctx.lineTo(cx - 3, cy);
    ctx.moveTo(cx + 3, cy);
    ctx.lineTo(cx + 8, cy);
    ctx.moveTo(cx, cy - 8);
    ctx.lineTo(cx, cy - 3);
    ctx.moveTo(cx, cy + 3);
    ctx.lineTo(cx, cy + 8);
    ctx.stroke();
    ctx.restore();
  }

  draw3DTrajectory(ctx, track, isSelected) {
    const pts = track.trajectory.points;
    if (pts.length < 2) return;

    const R = 5.5;
    const duration = pts[pts.length - 1].time - pts[0].time;
    const samples = Math.min(120, Math.max(pts.length * 2, 36));

    ctx.save();
    ctx.beginPath();
    let started = false;
    for (let i = 0; i <= samples; i++) {
      const t = duration > 0
        ? pts[0].time + (duration * i) / samples
        : pts[Math.min(i, pts.length - 1)].time;
      const pos = track.trajectory.getPositionAt(t);
      const c = sphericalToCartesian(pos.azimuth, pos.elevation, R);
      const proj = this.projectPoint(c.x, c.y, c.z);
      if (proj.depth > 0.2) {
        if (!started) {
          ctx.moveTo(proj.sx, proj.sy);
          started = true;
        } else {
          ctx.lineTo(proj.sx, proj.sy);
        }
      } else {
        started = false;
      }
    }

    ctx.strokeStyle = this.markerStyle === 'shape' ? (this.isDark ? '#3CA69B' : '#1E8A7E') : track.color;
    ctx.globalAlpha = isSelected ? 0.55 : 0.25;
    ctx.lineWidth = isSelected ? 2 : 1.3;
    ctx.setLineDash([4, 4]);
    ctx.stroke();
    ctx.restore();
  }

  draw3DTrackNode(ctx, track, proj, isSelected, isPlaying) {
    const pos = track.currentPos;
    // 距離が近いほど大きく、遠いほど小さく表示
    const distNorm = clamp((pos.distance - MIN_DISTANCE) / (MAX_DISTANCE - MIN_DISTANCE), 0, 1);
    const baseRadius = 17 - distNorm * 9;

    if (!proj.visible) {
      // 視野外の音源は画面端に方向インジケーターを表示
      this.drawOffscreenIndicator(ctx, track, proj);
      return;
    }

    ctx.save();
    const dark = this.isDark;
    const visColor = this.markerStyle === 'shape' ? (dark ? '#3CA69B' : '#1E8A7E') : track.color;
    const shape = this.markerStyle === 'shape' ? (track.shape || 'circle') : 'circle';

    // 再生中の波紋
    if (isPlaying && !track.muted) {
      const wave = (Math.sin(this.pulsePhase) + 1) * 0.5;
      ctx.beginPath();
      ctx.arc(proj.sx, proj.sy, baseRadius + 4 + wave * 16, 0, Math.PI * 2);
      ctx.strokeStyle = visColor;
      ctx.globalAlpha = (1 - wave) * 0.5;
      ctx.lineWidth = 2;
      ctx.stroke();
    }

    // グロー
    ctx.beginPath();
    ctx.arc(proj.sx, proj.sy, baseRadius + 6, 0, Math.PI * 2);
    ctx.fillStyle = visColor;
    ctx.globalAlpha = isSelected ? 0.24 : 0.14;
    ctx.fill();

    // 本体
    ctx.globalAlpha = track.muted ? 0.38 : 0.95;
    drawTrackShape(ctx, shape, proj.sx, proj.sy, baseRadius, visColor, dark ? '#ffffff' : '#141518', isSelected ? 2.2 : 1.2);

    // ラベルと座標情報（スマホで読みやすいサイズ）
    ctx.globalAlpha = 1;
    const shortName = track.name.length > 12 ? `${track.name.slice(0, 11)}…` : track.name;
    ctx.font = '600 15px -apple-system, BlinkMacSystemFont, "Hiragino Sans", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillStyle = dark ? '#EDEDEF' : '#141518';
    ctx.fillText(shortName, proj.sx, proj.sy + baseRadius + 8);

    ctx.font = '500 13px -apple-system, BlinkMacSystemFont, "Hiragino Sans", sans-serif';
    ctx.fillStyle = dark ? 'rgba(237, 237, 239, 0.72)' : 'rgba(20, 21, 24, 0.68)';
    ctx.fillText(`${pos.distance.toFixed(2)}m`, proj.sx, proj.sy + baseRadius + 28);

    ctx.restore();
  }

  drawOffscreenIndicator(ctx, track, proj) {
    // カメラ空間の (cx, cy) 方向へ画面端マーカーを配置
    let dx = proj.cx;
    let dy = -proj.cy;
    if (proj.depth <= 0.05) {
      // 背後にある場合は左右端へ寄せる
      if (Math.abs(dx) < 0.01 && Math.abs(dy) < 0.01) dx = 1;
    }
    const angle = Math.atan2(dy, dx);
    const pad = 22;
    const halfW = this.width * 0.5 - pad;
    const halfH = this.height * 0.5 - pad;
    const cosA = Math.cos(angle);
    const sinA = Math.sin(angle);
    const scale = Math.min(
      Math.abs(cosA) > 1e-4 ? halfW / Math.abs(cosA) : 1e6,
      Math.abs(sinA) > 1e-4 ? halfH / Math.abs(sinA) : 1e6
    );
    const ex = this.width * 0.5 + cosA * scale;
    const ey = this.height * 0.5 + sinA * scale;

    // 右下の鳥瞰図エリアに重なる場合は描画を控える
    if (ex > this.width - 150 && ey > this.height - 150) return;

    ctx.save();
    ctx.translate(ex, ey);
    ctx.rotate(angle);
    ctx.fillStyle = track.color;
    ctx.globalAlpha = 0.75;
    ctx.beginPath();
    ctx.moveTo(6, 0);
    ctx.lineTo(-5, -4);
    ctx.lineTo(-5, 4);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  /**
   * 右下の鳥瞰図（上＝正面固定、自分の位置、視野範囲、各音源）
   */
  drawBirdseyeMap(ctx, tracks, selectedTrackId, isPlaying) {
    const size = Math.min(144, Math.max(118, this.width * 0.33));
    const margin = 12;
    const x0 = this.width - size - margin;
    const y0 = this.height - size - margin;
    const cx = x0 + size * 0.5;
    const cy = y0 + size * 0.5;
    const R = size * 0.39;

    ctx.save();

    // パネル背景（ライト/ダーク自動切替）
    const dark = this.isDark;
    const ink = dark ? '255, 255, 255' : '20, 21, 24';
    ctx.fillStyle = dark ? 'rgba(13, 14, 16, 0.88)' : 'rgba(255, 255, 255, 0.9)';
    ctx.strokeStyle = `rgba(${ink}, 0.14)`;
    ctx.lineWidth = 1;
    this.roundRect(ctx, x0, y0, size, size, 8);
    ctx.fill();
    ctx.stroke();

    // 同心円ガイド
    ctx.strokeStyle = `rgba(${ink}, 0.12)`;
    ctx.lineWidth = 1;
    for (const frac of [0.5, 1.0]) {
      ctx.beginPath();
      ctx.arc(cx, cy, R * frac, 0, Math.PI * 2);
      ctx.stroke();
    }

    // 十字線
    ctx.beginPath();
    ctx.moveTo(cx, cy - R);
    ctx.lineTo(cx, cy + R);
    ctx.moveTo(cx - R, cy);
    ctx.lineTo(cx + R, cy);
    ctx.strokeStyle = `rgba(${ink}, 0.08)`;
    ctx.stroke();

    // 「正面」ラベル（上固定）
    ctx.font = '600 11px -apple-system, BlinkMacSystemFont, "Hiragino Sans", sans-serif';
    ctx.fillStyle = dark ? '#3CA69B' : '#1E8A7E';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText('正面', cx, y0 + 5);

    // 現在の視野範囲（扇形コーン）
    const yawRad = this.viewYaw * DEG_TO_RAD;
    const halfFov = (FOV_DEG * 0.5) * DEG_TO_RAD;
    const centerAngle = -Math.PI / 2 + yawRad;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.arc(cx, cy, R * 0.96, centerAngle - halfFov, centerAngle + halfFov);
    ctx.closePath();
    const coneGrad = ctx.createRadialGradient(cx, cy, 2, cx, cy, R);
    const tealRgb = dark ? '60, 166, 155' : '30, 138, 126';
    coneGrad.addColorStop(0, `rgba(${tealRgb}, 0.3)`);
    coneGrad.addColorStop(1, `rgba(${tealRgb}, 0.04)`);
    ctx.fillStyle = coneGrad;
    ctx.fill();

    // 視野中心線
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + Math.cos(centerAngle) * R * 0.96, cy + Math.sin(centerAngle) * R * 0.96);
    ctx.strokeStyle = `rgba(${tealRgb}, 0.55)`;
    ctx.lineWidth = 1;
    ctx.stroke();

    // 各音源の軌跡と現在位置（通常2.0m基準、遠くに配置された音源があれば自動スケール）
    const mapMaxDist = tracks.reduce(
      (m, tr) => Math.max(m, tr.currentPos.distance),
      2.0
    );
    const mapSpan = Math.max(0.1, mapMaxDist - MIN_DISTANCE);

    for (const track of tracks) {
      const pts = track.trajectory.points;
      if (pts.length >= 2) {
        ctx.beginPath();
        pts.forEach((p, idx) => {
          const r = (0.1 + clamp((p.distance - MIN_DISTANCE) / mapSpan, 0, 1) * 0.9) * R;
          const rad = p.azimuth * DEG_TO_RAD;
          const px = cx + Math.sin(rad) * r;
          const py = cy - Math.cos(rad) * r;
          if (idx === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        });
        ctx.strokeStyle = track.color;
        ctx.globalAlpha = 0.38;
        ctx.lineWidth = 1;
        ctx.stroke();
      }

      const pos = track.currentPos;
      const r = (0.1 + clamp((pos.distance - MIN_DISTANCE) / mapSpan, 0, 1) * 0.9) * R;
      const rad = pos.azimuth * DEG_TO_RAD;
      const px = cx + Math.sin(rad) * r;
      const py = cy - Math.cos(rad) * r;

      const visColor = this.markerStyle === 'shape' ? (dark ? '#3CA69B' : '#1E8A7E') : track.color;
      const shape = this.markerStyle === 'shape' ? (track.shape || 'circle') : 'circle';
      ctx.globalAlpha = track.muted ? 0.35 : 1;
      drawTrackShape(
        ctx,
        shape,
        px,
        py,
        track.id === selectedTrackId ? 4.8 : 3.8,
        visColor,
        track.id === selectedTrackId ? (dark ? '#ffffff' : '#141518') : null,
        1.2
      );
    }

    // 自分の位置（中心点）
    ctx.globalAlpha = 1;
    ctx.beginPath();
    ctx.arc(cx, cy, 3.5, 0, Math.PI * 2);
    ctx.fillStyle = dark ? '#EDEDEF' : '#141518';
    ctx.fill();

    // 鳥瞰図ラベル
    ctx.font = '500 11px -apple-system, BlinkMacSystemFont, "Hiragino Sans", sans-serif';
    ctx.fillStyle = `rgba(${ink}, 0.62)`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    ctx.fillText('鳥瞰図', x0 + 7, y0 + size - 5);

    ctx.restore();
  }

  roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }
}
