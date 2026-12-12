/**
 * trajectory.js
 * 座標変換（方位角・仰角・距離 ⇔ 3D直交座標）および
 * 音源の移動軌跡（キーフレーム記録・補間・取り消し）を管理するモジュール
 */

export const DEG_TO_RAD = Math.PI / 180;
export const RAD_TO_DEG = 180 / Math.PI;

export const MIN_DISTANCE = 0.2;
export const DEFAULT_MAX_DISTANCE = 2.0;
export const MAX_DISTANCE = 10.0;
export const MIN_ELEVATION = -90;
export const MAX_ELEVATION = 90;

export const PRESET_POSITIONS = [
  { id: 'left-ear', label: '左耳元', azimuth: -90, elevation: 0, distance: 0.35 },
  { id: 'front', label: '正面', azimuth: 0, elevation: 0, distance: 1.2 },
  { id: 'right-ear', label: '右耳元', azimuth: 90, elevation: 0, distance: 0.35 },
  { id: 'overhead', label: '頭上', azimuth: 0, elevation: 75, distance: 0.8 },
  { id: 'back', label: '背面', azimuth: 180, elevation: 0, distance: 1.2 },
];

export const TRACK_COLORS = [
  '#4FB8A8', // 青磁（バーディグリ）
  '#9A86D4', // 夕紫（ダスクアイリス）
  '#66A9D6', // 浅葱
  '#D97C95', // 灰桜
  '#77BFA3', // 若竹
  '#D4A96A', // 琥珀
  '#8392D9', // 藤紫
  '#C98B8B', // 蘇芳
];

export const TRACK_SHAPES = [
  'circle',
  'triangle',
  'square',
  'cross',
  'diamond',
  'star',
];

export const SHAPE_SYMBOLS = {
  circle: '●',
  triangle: '▲',
  square: '■',
  cross: '✕',
  diamond: '◆',
  star: '★',
};

/**
 * Canvas 上に指定シェイプ（◯ △ □ ✕ ◇ ☆）を描画する共通ヘルパー
 */
export function drawTrackShape(ctx, shape, x, y, r, fillColor, strokeColor, lineWidth = 1.6) {
  ctx.save();
  ctx.beginPath();
  if (shape === 'triangle') {
    const h = r * 1.15;
    ctx.moveTo(x, y - h);
    ctx.lineTo(x + r * 1.05, y + h * 0.72);
    ctx.lineTo(x - r * 1.05, y + h * 0.72);
    ctx.closePath();
    ctx.fillStyle = fillColor;
    ctx.fill();
    if (strokeColor) {
      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = lineWidth;
      ctx.stroke();
    }
  } else if (shape === 'square') {
    const s = r * 0.9;
    ctx.rect(x - s, y - s, s * 2, s * 2);
    ctx.fillStyle = fillColor;
    ctx.fill();
    if (strokeColor) {
      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = lineWidth;
      ctx.stroke();
    }
  } else if (shape === 'diamond') {
    const d = r * 1.15;
    ctx.moveTo(x, y - d);
    ctx.lineTo(x + d, y);
    ctx.lineTo(x, y + d);
    ctx.lineTo(x - d, y);
    ctx.closePath();
    ctx.fillStyle = fillColor;
    ctx.fill();
    if (strokeColor) {
      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = lineWidth;
      ctx.stroke();
    }
  } else if (shape === 'cross') {
    const c = r * 0.85;
    ctx.lineCap = 'round';
    ctx.moveTo(x - c, y - c);
    ctx.lineTo(x + c, y + c);
    ctx.moveTo(x + c, y - c);
    ctx.lineTo(x - c, y + c);
    if (strokeColor) {
      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = Math.max(3.6, r * 0.56);
      ctx.stroke();
    }
    ctx.strokeStyle = fillColor;
    ctx.lineWidth = Math.max(2.2, r * 0.34);
    ctx.stroke();
  } else if (shape === 'star') {
    const outer = r * 1.2;
    const inner = r * 0.52;
    for (let i = 0; i < 10; i++) {
      const ang = -Math.PI / 2 + (i * Math.PI) / 5;
      const rad = i % 2 === 0 ? outer : inner;
      const px = x + Math.cos(ang) * rad;
      const py = y + Math.sin(ang) * rad;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
    ctx.fillStyle = fillColor;
    ctx.fill();
    if (strokeColor) {
      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = lineWidth;
      ctx.stroke();
    }
  } else {
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = fillColor;
    ctx.fill();
    if (strokeColor) {
      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = lineWidth;
      ctx.stroke();
    }
  }
  ctx.restore();
}

/**
 * 角度を -180 〜 +180 の範囲に正規化する
 */
export function wrapAngle(deg) {
  let a = ((deg + 180) % 360 + 360) % 360 - 180;
  if (a === -180) a = 180;
  return a;
}

export function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

/**
 * 2つの角度間を最短経路で線形補間する
 */
export function lerpAngle(a, b, t) {
  const diff = wrapAngle(b - a);
  return wrapAngle(a + diff * t);
}

/**
 * 球面座標 (azimuth, elevation, distance) を Web Audio API の 3D直交座標 (x, y, z) に変換
 * - azimuth: 0°=正面(-Z), +90°=右(+X), -90°=左(-X), ±180°=背面(+Z)
 * - elevation: 0°=水平, +90°=真上(+Y), -90°=真下(-Y)
 * - distance: リスナーからの距離(m)
 */
export function sphericalToCartesian(azimuthDeg, elevationDeg, distance) {
  const az = azimuthDeg * DEG_TO_RAD;
  const el = elevationDeg * DEG_TO_RAD;
  const cosEl = Math.cos(el);
  return {
    x: distance * cosEl * Math.sin(az),
    y: distance * Math.sin(el),
    z: -distance * cosEl * Math.cos(az),
  };
}

/**
 * 視線方向 (yawDeg, pitchDeg) から Web Audio Listener の forward と up ベクトルを計算
 */
export function viewAnglesToOrientation(yawDeg, pitchDeg) {
  const yaw = yawDeg * DEG_TO_RAD;
  const pitch = pitchDeg * DEG_TO_RAD;
  const cosP = Math.cos(pitch);
  const sinP = Math.sin(pitch);
  const sinY = Math.sin(yaw);
  const cosY = Math.cos(yaw);

  return {
    forwardX: cosP * sinY,
    forwardY: sinP,
    forwardZ: -cosP * cosY,
    upX: -sinP * sinY,
    upY: cosP,
    upZ: sinP * cosY,
  };
}

/**
 * 位置オブジェクトの正規化
 */
export function normalizePosition(pos) {
  return {
    azimuth: Math.round(wrapAngle(pos.azimuth ?? 0) * 10) / 10,
    elevation: Math.round(clamp(pos.elevation ?? 0, MIN_ELEVATION, MAX_ELEVATION) * 10) / 10,
    distance: Math.round(clamp(pos.distance ?? 1.2, MIN_DISTANCE, MAX_DISTANCE) * 100) / 100,
  };
}

/**
 * 軌跡管理クラス（各音源ごとに1インスタンス持つ）
 */
export class TrajectoryStore {
  constructor(initialPos = { azimuth: 0, elevation: 0, distance: 1.2 }) {
    this.basePos = normalizePosition(initialPos);
    /** @type {Array<{time: number, azimuth: number, elevation: number, distance: number}>} */
    this.points = [];
    /** @type {Array<{basePos: object, points: Array}>} */
    this.undoStack = [];
    this.maxUndo = 30;
  }

  hasTrajectory() {
    return this.points.length > 0;
  }

  canUndo() {
    return this.undoStack.length > 0;
  }

  pushUndoSnapshot() {
    this.undoStack.push({
      basePos: { ...this.basePos },
      points: this.points.map((p) => ({ ...p })),
    });
    if (this.undoStack.length > this.maxUndo) {
      this.undoStack.shift();
    }
  }

  undo() {
    if (this.undoStack.length === 0) return false;
    const prev = this.undoStack.pop();
    this.basePos = prev.basePos;
    this.points = prev.points;
    return true;
  }

  clear(recordUndo = true) {
    if (this.points.length === 0) return false;
    if (recordUndo) {
      this.pushUndoSnapshot();
    }
    this.points = [];
    return true;
  }

  /**
   * 基準位置を更新する（軌跡がない時の位置）
   */
  setBasePosition(partialPos) {
    this.basePos = normalizePosition({ ...this.basePos, ...partialPos });
  }

  /**
   * 指定時刻の座標を取得（線形補間・方位角は最短経路）
   */
  getPositionAt(time) {
    const pts = this.points;
    if (pts.length === 0) {
      return { ...this.basePos };
    }
    if (pts.length === 1 || time <= pts[0].time) {
      return {
        azimuth: pts[0].azimuth,
        elevation: pts[0].elevation,
        distance: pts[0].distance,
      };
    }
    const last = pts[pts.length - 1];
    if (time >= last.time) {
      return {
        azimuth: last.azimuth,
        elevation: last.elevation,
        distance: last.distance,
      };
    }

    // 二分探索で pts[lo].time <= time < pts[hi].time を見つける
    let lo = 0;
    let hi = pts.length - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (pts[mid].time <= time) {
        lo = mid;
      } else {
        hi = mid;
      }
    }

    const p0 = pts[lo];
    const p1 = pts[hi];
    const span = p1.time - p0.time;
    const t = span > 1e-6 ? (time - p0.time) / span : 0;

    return {
      azimuth: lerpAngle(p0.azimuth, p1.azimuth, t),
      elevation: p0.elevation + (p1.elevation - p0.elevation) * t,
      distance: p0.distance + (p1.distance - p0.distance) * t,
    };
  }

  /**
   * 指定時刻にキーフレームを追加・更新する
   * @param {number} time 時刻(秒)
   * @param {object} pos {azimuth, elevation, distance}
   * @param {number} mergeWindowSec 近接キーフレームを統合する閾値(秒)
   */
  upsertPoint(time, pos, mergeWindowSec = 0.08) {
    const t = Math.max(0, Math.round(time * 1000) / 1000);
    const norm = normalizePosition(pos);
    const point = { time: t, ...norm };

    // 同じ時刻付近の既存ポイントがあれば置き換える
    let replaced = false;
    for (let i = 0; i < this.points.length; i++) {
      if (Math.abs(this.points[i].time - t) <= mergeWindowSec) {
        this.points[i] = point;
        replaced = true;
        break;
      }
    }
    if (!replaced) {
      this.points.push(point);
    }
    this.points.sort((a, b) => a.time - b.time);
    this.basePos = { ...norm };
    return point;
  }

  /**
   * 指定インデックスのキーフレームを削除する
   */
  removePointAt(index, recordUndo = true) {
    if (index < 0 || index >= this.points.length) return false;
    if (recordUndo) this.pushUndoSnapshot();
    this.points.splice(index, 1);
    return true;
  }

  /**
   * 指定インデックスのキーフレーム時刻を移動し、ソート後の新しいインデックスを返す
   */
  movePointTime(index, newTimeSec) {
    if (index < 0 || index >= this.points.length) return -1;
    const pt = this.points[index];
    pt.time = Math.max(0, Math.round(newTimeSec * 1000) / 1000);
    this.points.sort((a, b) => a.time - b.time);
    return this.points.indexOf(pt);
  }

  /**
   * 連続記録中の上書き用：区間 (fromTime, toTime] にある古いポイントを消してから追加する
   */
  recordRangePoint(prevTime, currTime, pos) {
    const norm = normalizePosition(pos);
    const t = Math.max(0, Math.round(currTime * 1000) / 1000);

    if (prevTime !== null && currTime > prevTime) {
      this.points = this.points.filter((p) => !(p.time > prevTime && p.time <= t));
    }
    this.upsertPoint(t, norm, 0.04);
  }
}

/**
 * 秒数を mm:ss.d 形式にフォーマット
 */
export function formatTime(seconds, showTenths = false) {
  if (!Number.isFinite(seconds) || seconds < 0) return showTenths ? '0:00.0' : '0:00';
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  const base = `${mins}:${secs.toString().padStart(2, '0')}`;
  if (showTenths) {
    const tenths = Math.floor((seconds % 1) * 10);
    return `${base}.${tenths}`;
  }
  return base;
}
