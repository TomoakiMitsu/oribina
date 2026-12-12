/**
 * app.js
 * Oribina のメインコントローラー
 * - 音源配置モード / 再生空間モード切替（データ保持）
 * - 確実なファイル選択・複数ファイル順次デコード・進捗＆エラー表示・再試行復帰
 * - 再生・一時停止・シーク・先頭から再生・全体音量
 * - 毎フレームの立体音響位置更新＆Canvas描画ループ
 */

import { SpatialAudioEngine } from './audio-engine.js?v=23';
import { PlacementPadView } from './placement-view.js?v=23';
import { SpaceView } from './space-view.js?v=23';
import { ProTimelineView } from './pro-timeline.js?v=23';
import { PRESET_POSITIONS, SHAPE_SYMBOLS, formatTime } from './trajectory.js?v=23';

const engine = new SpatialAudioEngine();

const state = {
  mode: 'placement', // 'placement' | 'space' | 'pro'
  padMode: 'listen', // 'listen' (デフォルト: 視聴) | 'record' (記録)
  padView: '2d', // '2d' (2D円) | '3d' (3D天蓋)
  markerStyle: 'color', // 'color' (色分け) | 'shape' (形分け)
  selectedTrackId: null,
  isSeeking: false,
  isLoadingFiles: false,
  isPadDragging: false,
  editHistory: [], // 編集全体のスナップショット履歴（最大40件）
};

function pushEditHistory() {
  state.editHistory.push({
    selectedTrackId: state.selectedTrackId,
    tracks: engine.captureSnapshot(),
  });
  if (state.editHistory.length > 40) {
    state.editHistory.shift();
  }
}

function undoLastEdit() {
  if (state.editHistory.length === 0) return false;
  const prev = state.editHistory.pop();
  proTimeline.clearSelectedKeyframe();
  engine.restoreSnapshot(prev.tracks);
  const stillExists = engine.tracks.some((t) => t.id === prev.selectedTrackId);
  state.selectedTrackId = stillExists
    ? prev.selectedTrackId
    : (engine.tracks[0]?.id || null);
  refreshAllUI();
  return true;
}

// DOM 要素参照
const dom = {
  tabPlacement: document.getElementById('tab-placement'),
  tabSpace: document.getElementById('tab-space'),
  tabPro: document.getElementById('tab-pro'),
  viewPlacement: document.getElementById('view-placement'),
  viewSpace: document.getElementById('view-space'),
  viewPro: document.getElementById('view-pro'),

  fileInput: document.getElementById('audio-file-input'),
  btnAddAudio: document.getElementById('btn-add-audio'),
  btnRetryFile: document.getElementById('btn-retry-file'),

  loadProgress: document.getElementById('load-progress'),
  loadProgressText: document.getElementById('load-progress-text'),
  loadProgressBar: document.getElementById('load-progress-bar'),
  loadError: document.getElementById('load-error'),
  loadErrorList: document.getElementById('load-error-list'),
  btnCloseError: document.getElementById('btn-close-error'),

  trackCount: document.getElementById('track-count'),
  trackList: document.getElementById('track-list'),

  placementCanvas: document.getElementById('placement-canvas'),
  btnPadListen: document.getElementById('btn-pad-listen'),
  btnPadRecord: document.getElementById('btn-pad-record'),
  btnPad2d: document.getElementById('btn-pad-2d'),
  btnPad3d: document.getElementById('btn-pad-3d'),
  padHint: document.getElementById('pad-hint'),
  recBadge: document.getElementById('rec-badge'),
  readoutAzimuth: document.getElementById('readout-azimuth'),
  readoutElevation: document.getElementById('readout-elevation'),
  readoutDistance: document.getElementById('readout-distance'),
  trajectoryStatus: document.getElementById('trajectory-status'),
  btnUndoTraj: document.getElementById('btn-undo-traj'),
  btnClearTraj: document.getElementById('btn-clear-traj'),

  editorPanel: document.getElementById('track-editor-panel'),
  btnTrackLoop: document.getElementById('btn-track-loop'),
  btnTrackMute: document.getElementById('btn-track-mute'),
  iconTrackVol: document.getElementById('icon-track-vol'),
  iconTrackMuted: document.getElementById('icon-track-muted'),
  btnTrackDelete: document.getElementById('btn-track-delete'),
  inputTrackName: document.getElementById('input-track-name'),
  sliderTrackVolume: document.getElementById('slider-track-volume'),
  valTrackVolume: document.getElementById('val-track-volume'),
  sliderAzimuth: document.getElementById('slider-azimuth'),
  valAzimuth: document.getElementById('val-azimuth'),
  sliderElevation: document.getElementById('slider-elevation'),
  valElevation: document.getElementById('val-elevation'),
  sliderDistance: document.getElementById('slider-distance'),
  valDistance: document.getElementById('val-distance'),

  spaceCanvas: document.getElementById('space-canvas'),
  spaceYaw: document.getElementById('space-yaw'),
  spacePitch: document.getElementById('space-pitch'),
  btnEnableSensor: document.getElementById('btn-enable-sensor'),
  btnResetView: document.getElementById('btn-reset-view'),
  sensorNotice: document.getElementById('sensor-notice'),
  spaceEmptyOverlay: document.getElementById('space-empty-overlay'),

  seekSlider: document.getElementById('seek-slider'),
  timeCurrent: document.getElementById('time-current'),
  timeTotal: document.getElementById('time-total'),
  btnRestart: document.getElementById('btn-restart'),
  btnPlayPause: document.getElementById('btn-play-pause'),
  iconPlay: document.getElementById('icon-play'),
  iconPause: document.getElementById('icon-pause'),
  sliderMasterVolume: document.getElementById('slider-master-volume'),
  valMasterVolume: document.getElementById('val-master-volume'),

  helpModal: document.getElementById('help-modal'),
  helpTitle: document.getElementById('help-title'),
  helpLead: document.getElementById('help-lead'),
  helpSteps: document.getElementById('help-steps'),
  helpNote: document.getElementById('help-note'),
  btnCloseHelp: document.getElementById('btn-close-help'),
  btnOkHelp: document.getElementById('btn-ok-help'),

  // Pro編集モード DOM
  proPadCanvas: document.getElementById('pro-pad-canvas'),
  btnPro2d: document.getElementById('btn-pro-2d'),
  btnPro3d: document.getElementById('btn-pro-3d'),
  proScaleSlider: document.getElementById('pro-scale-slider'),
  proScaleVal: document.getElementById('pro-scale-val'),
  proReadoutAz: document.getElementById('pro-readout-az'),
  proReadoutEl: document.getElementById('pro-readout-el'),
  proReadoutDist: document.getElementById('pro-readout-dist'),

  proInspector: document.getElementById('pro-inspector'),
  btnProDeleteTrack: document.getElementById('btn-pro-delete-track'),
  proInputName: document.getElementById('pro-input-name'),
  proInputStart: document.getElementById('pro-input-start'),
  proSliderVol: document.getElementById('pro-slider-vol'),
  proValVol: document.getElementById('pro-val-vol'),
  proSliderAz: document.getElementById('pro-slider-az'),
  proValAz: document.getElementById('pro-val-az'),
  proSliderEl: document.getElementById('pro-slider-el'),
  proValEl: document.getElementById('pro-val-el'),
  proSliderDist: document.getElementById('pro-slider-dist'),
  proValDist: document.getElementById('pro-val-dist'),

  btnProSplit: document.getElementById('btn-pro-split'),
  btnProDeleteClip: document.getElementById('btn-pro-delete-clip'),
  btnProExport: document.getElementById('btn-pro-export'),
  btnProAddKey: document.getElementById('btn-pro-add-key'),
  btnProDelKey: document.getElementById('btn-pro-del-key'),
  btnProUndo: document.getElementById('btn-pro-undo'),
  btnProClearKeys: document.getElementById('btn-pro-clear-keys'),
  proTimecode: document.getElementById('pro-timecode'),
  btnProSnap: document.getElementById('btn-pro-snap'),
  btnProZoomOut: document.getElementById('btn-pro-zoom-out'),
  btnProZoomIn: document.getElementById('btn-pro-zoom-in'),
  proZoomSlider: document.getElementById('pro-zoom-slider'),
  proTimelineScroll: document.getElementById('pro-timeline-scroll'),
  proTimelineCanvas: document.getElementById('pro-timeline-canvas'),
};

function getSelectedTrack() {
  return engine.tracks.find((t) => t.id === state.selectedTrackId) || null;
}

// ==================== Canvas ビュー初期化 ====================
const placementView = new PlacementPadView(dom.placementCanvas, {
  getTracks: () => engine.tracks,
  getSelectedTrack: () => getSelectedTrack(),
  isPlaying: () => engine.isPlaying,
  getPadMode: () => state.padMode,
  getTrackTime: (track) => engine.getTrackTime(track),
  onSelectTrack: (trackId) => selectTrack(trackId),
  onDragStateChange: (dragging, recording) => {
    state.isPadDragging = dragging;
    dom.recBadge.classList.toggle('hidden', !recording);
    dom.padHint.classList.toggle('hidden', recording);
    if (!dragging) {
      updateTrajectoryControls();
      renderTrackList();
    }
  },
  onPositionEdited: (track, pos) => {
    engine.applyTrackPosition(track, pos);
    syncPositionInputs(pos);
    updateTrajectoryControls();
  },
});

const spaceView = new SpaceView(dom.spaceCanvas, {
  getTracks: () => engine.tracks,
  onTrackDragStart: (track) => {
    pushEditHistory();
    state.isPadDragging = true;
    selectTrack(track.id);
  },
  onTrackDragMove: (track, pos) => {
    if (track.trajectory.hasTrajectory()) {
      track.trajectory.upsertPoint(engine.getTrackTime(track), pos, 0.12);
    } else {
      track.trajectory.setBasePosition(pos);
    }
    engine.applyTrackPosition(track, pos);
    syncPositionInputs(pos);
  },
  onTrackDragEnd: () => {
    state.isPadDragging = false;
    updateTrajectoryControls();
    renderTrackList();
  },
  onViewChange: (yaw, pitch) => {
    engine.setListenerOrientation(yaw, pitch);
    dom.spaceYaw.textContent = `${Math.round(yaw)}°`;
    dom.spacePitch.textContent = `${Math.round(pitch)}°`;
  },
  onSensorStatusChange: (status, message) => {
    dom.sensorNotice.textContent = message;
    if (status === 'active') {
      dom.btnEnableSensor.textContent = 'センサー連動中';
      dom.btnEnableSensor.classList.add('btn-toggle', 'active');
    } else if (status === 'waiting') {
      dom.btnEnableSensor.textContent = '接続中…';
    } else {
      dom.btnEnableSensor.textContent = 'センサー連動';
      dom.btnEnableSensor.classList.remove('btn-toggle', 'active');
    }
  },
});

const proPadView = new PlacementPadView(dom.proPadCanvas, {
  isProMode: true,
  maxDistance: 2.0,
  getTracks: () => engine.tracks,
  getSelectedTrack: () => getSelectedTrack(),
  isPlaying: () => engine.isPlaying,
  getTrackTime: (track) => engine.getTrackTime(track),
  onSelectTrack: (trackId) => selectTrack(trackId),
  onDragStateChange: (dragging) => {
    if (dragging) {
      pushEditHistory();
    }
    state.isPadDragging = dragging;
    if (!dragging) {
      updateTrajectoryControls();
      renderTrackList();
    }
  },
  onPositionEdited: (track, pos) => {
    engine.applyTrackPosition(track, pos);
    syncPositionInputs(pos);
    updateTrajectoryControls();
  },
});

const proTimeline = new ProTimelineView(dom.proTimelineCanvas, dom.proTimelineScroll, {
  getTracks: () => engine.tracks,
  onSelectTrack: (trackId) => selectTrack(trackId),
  onBeforeEdit: () => pushEditHistory(),
  onSeek: (timeSec) => {
    engine.seek(timeSec);
    refreshTransportUI();
    const track = getSelectedTrack();
    if (track) syncPositionInputs(track.currentPos);
  },
  onMoveClipStart: (track, newStart) => {
    engine.setTrackStartTime(track, newStart);
    refreshProInspector();
    refreshTransportUI();
  },
  onTrimClip: (track, nextTrimStart, nextTrimEnd, nextStartTime) => {
    engine.setTrackTrim(track, nextTrimStart, nextTrimEnd, nextStartTime);
    refreshProInspector();
    refreshTransportUI();
  },
  onToggleMute: (trackId) => {
    const t = engine.tracks.find((tr) => tr.id === trackId);
    if (t) {
      engine.setTrackMuted(t, !t.muted);
      refreshAllUI();
    }
  },
  onToggleLoop: (trackId) => {
    const t = engine.tracks.find((tr) => tr.id === trackId);
    if (t) {
      engine.setTrackLoop(t, !t.loop);
      refreshAllUI();
    }
  },
  onKeyframeSelectionChange: (sel) => {
    dom.btnProDelKey.disabled = !sel;
  },
  onTrajectoryChanged: () => {
    updateTrajectoryControls();
    renderTrackList();
  },
});

// ==================== モード切替 ====================
function setMode(nextMode) {
  state.mode = nextMode;
  const isPlacement = nextMode === 'placement';
  const isSpace = nextMode === 'space';
  const isPro = nextMode === 'pro';

  dom.tabPlacement.classList.toggle('active', isPlacement);
  dom.tabPlacement.setAttribute('aria-selected', String(isPlacement));
  dom.tabSpace.classList.toggle('active', isSpace);
  dom.tabSpace.setAttribute('aria-selected', String(isSpace));
  dom.tabPro.classList.toggle('active', isPro);
  dom.tabPro.setAttribute('aria-selected', String(isPro));

  dom.viewPlacement.classList.toggle('active', isPlacement);
  dom.viewSpace.classList.toggle('active', isSpace);
  dom.viewPro.classList.toggle('active', isPro);

  requestAnimationFrame(() => {
    placementView.resize();
    spaceView.resize();
    proPadView.resize();
    proTimeline.resize();
  });
}

dom.tabPlacement.addEventListener('click', () => setMode('placement'));
dom.tabSpace.addEventListener('click', () => setMode('space'));
dom.tabPro.addEventListener('click', () => setMode('pro'));

// ==================== 視聴 / 記録 ＆ 2D / 3D天蓋 切替 ====================
function updatePadHint() {
  const isRecord = state.padMode === 'record';
  const is3D = state.padView === '3d';
  if (isRecord) {
    dom.padHint.textContent = is3D
      ? '記録（3D天蓋）：再生中のスワイプで方位・仰角を記録'
      : '記録（2D）：再生中のスワイプで方位・距離を記録';
  } else {
    dom.padHint.textContent = is3D
      ? '視聴（3D天蓋）：方位・仰角を試聴（軌跡は記録しません）'
      : '視聴（2D）：方位・距離を試聴（軌跡は記録しません）';
  }
}

function setPadMode(nextPadMode) {
  state.padMode = nextPadMode === 'record' ? 'record' : 'listen';
  const isRecord = state.padMode === 'record';

  dom.btnPadListen.classList.toggle('active', !isRecord);
  dom.btnPadListen.setAttribute('aria-pressed', String(!isRecord));
  dom.btnPadRecord.classList.toggle('active', isRecord);
  dom.btnPadRecord.setAttribute('aria-pressed', String(isRecord));
  updatePadHint();
}

function setPadView(nextPadView) {
  state.padView = nextPadView === '3d' ? '3d' : '2d';
  const is3D = state.padView === '3d';

  dom.btnPad2d.classList.toggle('active', !is3D);
  dom.btnPad2d.setAttribute('aria-pressed', String(!is3D));
  dom.btnPad3d.classList.toggle('active', is3D);
  dom.btnPad3d.setAttribute('aria-pressed', String(is3D));

  dom.btnPro2d.classList.toggle('active', !is3D);
  dom.btnPro2d.setAttribute('aria-pressed', String(!is3D));
  dom.btnPro3d.classList.toggle('active', is3D);
  dom.btnPro3d.setAttribute('aria-pressed', String(is3D));

  placementView.setViewMode(state.padView);
  proPadView.setViewMode(state.padView);
  updatePadHint();
}

dom.btnPadListen.addEventListener('click', () => setPadMode('listen'));
dom.btnPadRecord.addEventListener('click', () => setPadMode('record'));
dom.btnPad2d.addEventListener('click', () => setPadView('2d'));
dom.btnPad3d.addEventListener('click', () => setPadView('3d'));
dom.btnPro2d.addEventListener('click', () => setPadView('2d'));
dom.btnPro3d.addEventListener('click', () => setPadView('3d'));

// 色分け / 形分け（◯△□✕◇☆）の表示切替（全ビュー同期）
const markerStyleButtons = document.querySelectorAll('.marker-style-btn');
function setMarkerStyle(nextStyle) {
  state.markerStyle = nextStyle === 'shape' ? 'shape' : 'color';
  markerStyleButtons.forEach((btn) => {
    const active = btn.dataset.markerStyle === state.markerStyle;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
  placementView.setMarkerStyle(state.markerStyle);
  proPadView.setMarkerStyle(state.markerStyle);
  spaceView.setMarkerStyle(state.markerStyle);
  proTimeline.setMarkerStyle(state.markerStyle);
  renderTrackList();
}

markerStyleButtons.forEach((btn) => {
  btn.addEventListener('click', () => setMarkerStyle(btn.dataset.markerStyle));
});

// Pro編集の空間モニター最大半径（50cm 〜 10m）拡大縮小バー
dom.proScaleSlider.addEventListener('input', () => {
  const val = parseFloat(dom.proScaleSlider.value);
  if (!Number.isFinite(val)) return;
  proPadView.setMaxDistance(val);
  dom.proScaleVal.textContent = val < 1 ? `${Math.round(val * 100)}cm` : `${val.toFixed(1)}m`;
  dom.proSliderDist.max = String(val);
  const track = getSelectedTrack();
  if (track) {
    dom.proSliderDist.value = String(Math.min(val, Number(track.currentPos.distance.toFixed(2))));
  }
});

// ==================== 音声ファイル選択・読み込み ====================
// ユーザータップ時点で AudioContext を生成・resume しておき、デコード時の suspend 状態を回避する
function warmUpAudioContext() {
  try {
    engine.ensureContext();
    engine.resumeContext(300);
  } catch (_) {}
}

dom.btnAddAudio.addEventListener('pointerdown', warmUpAudioContext);
dom.btnRetryFile.addEventListener('pointerdown', warmUpAudioContext);
dom.fileInput.addEventListener('click', warmUpAudioContext);

dom.fileInput.addEventListener('change', async (e) => {
  const input = e.target;
  const files = input.files ? Array.from(input.files) : [];
  // 同じファイルでも再選択できるよう即座に value をクリア
  input.value = '';

  if (files.length === 0) return;
  if (state.isLoadingFiles) return;

  state.isLoadingFiles = true;
  dom.loadError.classList.add('hidden');
  dom.loadErrorList.innerHTML = '';
  dom.loadProgress.classList.remove('hidden');

  const failures = [];
  let lastAddedTrack = null;

  try {
    await engine.resumeContext(500);

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const pct = Math.round(((i + 0.25) / files.length) * 100);
      dom.loadProgressText.textContent = `${i + 1} / ${files.length} 読み込み中: ${file.name}`;
      dom.loadProgressBar.style.width = `${pct}%`;

      try {
        const isPro = state.mode === 'pro';
        // Pro編集で同名トラックを追加する場合、先行トラックが意図せずループ重複しないよう自動解除
        if (isPro) {
          for (const existing of engine.tracks) {
            if (existing.fileName === file.name && existing.loop) {
              engine.setTrackLoop(existing, false);
            }
          }
        }
        const track = await engine.addAudioFile(file, { loop: false });
        lastAddedTrack = track;
        // 1件成功するごとに一覧・空間図へ即時反映
        if (!state.selectedTrackId) {
          state.selectedTrackId = track.id;
        }
        refreshAllUI();
      } catch (err) {
        failures.push({
          name: file.name || '名称不明のファイル',
          reason: err && err.message ? err.message : 'デコードに失敗しました',
        });
      }

      dom.loadProgressBar.style.width = `${Math.round(((i + 1) / files.length) * 100)}%`;
    }

    if (lastAddedTrack) {
      selectTrack(lastAddedTrack.id);
    }
  } finally {
    // 読み込み失敗後もファイル入力が disabled のまま残らないよう確実に復帰
    input.disabled = false;
    state.isLoadingFiles = false;
    dom.loadProgress.classList.add('hidden');
    dom.loadProgressBar.style.width = '0%';
    refreshAllUI();
  }

  if (failures.length > 0) {
    for (const f of failures) {
      const li = document.createElement('li');
      li.textContent = `${f.name}：${f.reason}`;
      dom.loadErrorList.appendChild(li);
    }
    dom.loadError.classList.remove('hidden');
  }
});

dom.btnCloseError.addEventListener('click', () => {
  dom.loadError.classList.add('hidden');
});

// ==================== 音源選択・一覧描画 ====================
function selectTrack(trackId) {
  state.selectedTrackId = trackId;
  refreshAllUI();
}

function renderTrackList() {
  const tracks = engine.tracks;
  dom.trackCount.textContent = String(tracks.length);
  dom.spaceEmptyOverlay.classList.toggle('hidden', tracks.length > 0);

  if (tracks.length === 0) {
    dom.trackList.innerHTML =
      '<div class="empty-tracks">端末から音声ファイル（MP3 / WAV / M4A など）を追加してください。</div>';
    return;
  }

  dom.trackList.innerHTML = '';
  for (const track of tracks) {
    const item = document.createElement('div');
    item.className = `track-item${track.id === state.selectedTrackId ? ' selected' : ''}`;
    item.setAttribute('role', 'option');
    item.setAttribute('aria-selected', String(track.id === state.selectedTrackId));

    const left = document.createElement('div');
    left.className = 'track-item-left';

    let markEl;
    if (state.markerStyle === 'shape') {
      markEl = document.createElement('span');
      markEl.className = 'track-shape-mark';
      markEl.textContent = SHAPE_SYMBOLS[track.shape] || '●';
    } else {
      markEl = document.createElement('span');
      markEl.className = 'track-dot';
      markEl.style.backgroundColor = track.color;
    }

    const meta = document.createElement('div');
    meta.className = 'track-meta';

    const nameEl = document.createElement('div');
    nameEl.className = 'track-name-text';
    nameEl.textContent = track.name;

    const subEl = document.createElement('div');
    subEl.className = 'track-sub-text';
    const durSpan = document.createElement('span');
    durSpan.textContent = formatTime(engine.getClipDuration(track));
    const volSpan = document.createElement('span');
    volSpan.textContent = `音量 ${Math.round(track.volume * 100)}%`;
    subEl.append(durSpan, volSpan);

    meta.append(nameEl, subEl);
    left.append(markEl, meta);

    const badges = document.createElement('div');
    badges.className = 'track-badges';
    if (track.trajectory.hasTrajectory()) {
      const p = document.createElement('span');
      p.className = 'status-icon traj';
      p.title = '軌跡あり';
      p.setAttribute('aria-label', '軌跡あり');
      p.innerHTML =
        '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 18c4-10 12 4 16-12"/><circle cx="4" cy="18" r="2" fill="currentColor"/><circle cx="20" cy="6" r="2" fill="currentColor"/></svg>';
      badges.appendChild(p);
    }
    if (track.loop) {
      const p = document.createElement('span');
      p.className = 'status-icon';
      p.title = 'ループ ON';
      p.setAttribute('aria-label', 'ループ ON');
      p.innerHTML =
        '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg>';
      badges.appendChild(p);
    }
    if (track.muted) {
      const p = document.createElement('span');
      p.className = 'status-icon muted';
      p.title = '消音中';
      p.setAttribute('aria-label', '消音中');
      p.innerHTML =
        '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="22" y1="9" x2="16" y2="15"/><line x1="16" y1="9" x2="22" y2="15"/></svg>';
      badges.appendChild(p);
    }

    item.append(left, badges);
    item.addEventListener('click', () => selectTrack(track.id));
    dom.trackList.appendChild(item);
  }
}

function syncPositionInputs(pos) {
  const az = Math.round(pos.azimuth);
  const el = Math.round(pos.elevation);
  const dist = Number(pos.distance.toFixed(2));
  const azText = `${az > 0 ? '+' : ''}${az}°`;
  const elText = `${el > 0 ? '+' : ''}${el}°`;
  const distText = `${dist.toFixed(2)}m`;

  dom.readoutAzimuth.textContent = azText;
  dom.readoutElevation.textContent = elText;
  dom.readoutDistance.textContent = distText;

  dom.sliderAzimuth.value = String(az);
  dom.valAzimuth.textContent = azText;

  dom.sliderElevation.value = String(el);
  dom.valElevation.textContent = elText;

  dom.sliderDistance.value = String(dist);
  dom.valDistance.textContent = distText;

  // Pro編集インスペクター＆モニター同期
  dom.proReadoutAz.textContent = azText;
  dom.proReadoutEl.textContent = elText;
  dom.proReadoutDist.textContent = distText;
  dom.proSliderAz.value = String(az);
  dom.proValAz.textContent = azText;
  dom.proSliderEl.value = String(el);
  dom.proValEl.textContent = elText;
  dom.proSliderDist.value = String(dist);
  dom.proValDist.textContent = distText;
}

function updateTrajectoryControls() {
  const track = getSelectedTrack();
  const canGlobalUndo = state.editHistory.length > 0;
  if (!track) {
    dom.trajectoryStatus.textContent = '軌跡: 未選択';
    dom.btnUndoTraj.disabled = true;
    dom.btnClearTraj.disabled = true;
    dom.btnProSplit.disabled = true;
    dom.btnProDeleteClip.disabled = true;
    dom.btnProExport.disabled = engine.tracks.length === 0;
    dom.btnProAddKey.disabled = true;
    dom.btnProDelKey.disabled = true;
    dom.btnProUndo.disabled = !canGlobalUndo;
    dom.btnProClearKeys.disabled = true;
    return;
  }

  const pts = track.trajectory.points;
  if (pts.length > 0) {
    dom.trajectoryStatus.textContent = `軌跡 ${pts.length}点を記録済み`;
  } else {
    dom.trajectoryStatus.textContent = '軌跡 未記録';
  }
  const canUndo = track.trajectory.canUndo();
  const hasTraj = track.trajectory.hasTrajectory();
  dom.btnUndoTraj.disabled = !canUndo;
  dom.btnClearTraj.disabled = !hasTraj;
  dom.btnProSplit.disabled = false;
  dom.btnProDeleteClip.disabled = false;
  dom.btnProExport.disabled = engine.tracks.length === 0;
  dom.btnProAddKey.disabled = false;
  dom.btnProUndo.disabled = !(canGlobalUndo || canUndo);
  dom.btnProClearKeys.disabled = !hasTraj;
}

function refreshProInspector() {
  const track = getSelectedTrack();
  dom.proInspector.classList.toggle('disabled-panel', !track);
  if (!track) {
    dom.proInputName.value = '';
    dom.proInputStart.value = '0';
    return;
  }
  if (document.activeElement !== dom.proInputName) {
    dom.proInputName.value = track.name;
  }
  if (document.activeElement !== dom.proInputStart) {
    dom.proInputStart.value = String((track.startTime || 0).toFixed(1));
  }
  const volPct = Math.round(track.volume * 100);
  dom.proSliderVol.value = String(volPct);
  dom.proValVol.textContent = `${volPct}%`;
}

function refreshEditorPanel() {
  const track = getSelectedTrack();
  const hasTrack = Boolean(track);
  dom.editorPanel.classList.toggle('disabled-panel', !hasTrack);

  if (!track) {
    dom.inputTrackName.value = '';
    syncPositionInputs({ azimuth: 0, elevation: 0, distance: 1.2 });
    updateTrajectoryControls();
    return;
  }

  dom.inputTrackName.value = track.name;
  const volPct = Math.round(track.volume * 100);
  dom.sliderTrackVolume.value = String(volPct);
  dom.valTrackVolume.textContent = `${volPct}%`;

  dom.btnTrackLoop.classList.toggle('active', track.loop);
  dom.btnTrackLoop.setAttribute('aria-pressed', String(track.loop));
  dom.btnTrackLoop.setAttribute('aria-label', track.loop ? 'ループ ON' : 'ループ OFF');
  dom.btnTrackLoop.setAttribute('title', track.loop ? 'ループ ON' : 'ループ OFF');

  dom.btnTrackMute.classList.toggle('btn-mute-active', track.muted);
  dom.btnTrackMute.setAttribute('aria-pressed', String(track.muted));
  dom.btnTrackMute.setAttribute('aria-label', track.muted ? '消音中（クリックで解除）' : '消音');
  dom.btnTrackMute.setAttribute('title', track.muted ? '消音中（クリックで解除）' : '消音');
  dom.iconTrackVol.classList.toggle('hidden', track.muted);
  dom.iconTrackMuted.classList.toggle('hidden', !track.muted);

  syncPositionInputs(track.currentPos);
  updateTrajectoryControls();
}

function refreshTransportUI() {
  const hasTracks = engine.tracks.length > 0;
  const total = engine.getTotalDuration();
  const current = engine.getCurrentTime();

  dom.btnPlayPause.disabled = !hasTracks;
  dom.btnRestart.disabled = !hasTracks;
  dom.seekSlider.disabled = !hasTracks || total <= 0;

  dom.iconPlay.classList.toggle('hidden', engine.isPlaying);
  dom.iconPause.classList.toggle('hidden', !engine.isPlaying);
  dom.btnPlayPause.setAttribute('aria-label', engine.isPlaying ? '一時停止' : '再生');
  dom.btnPlayPause.setAttribute('title', engine.isPlaying ? '一時停止' : '再生');
  dom.timeTotal.textContent = formatTime(total);

  if (!state.isSeeking) {
    dom.seekSlider.max = String(Math.max(total, 0.1));
    dom.seekSlider.value = String(Math.min(current, total));
    dom.timeCurrent.textContent = formatTime(current);
  }
  dom.proTimecode.textContent = formatTime(current, true);
}

function refreshAllUI() {
  renderTrackList();
  refreshEditorPanel();
  refreshProInspector();
  refreshTransportUI();
  proTimeline.resize();
}

// ==================== 選択中音源の手動編集 ====================
function applyManualPositionChange(partial, recordUndo = false) {
  const track = getSelectedTrack();
  if (!track) return;

  const isPro = state.mode === 'pro';
  const isRecordMode = state.padMode === 'record';
  const shouldWriteKeyframe = isPro ? track.trajectory.hasTrajectory() : isRecordMode;

  if (recordUndo && (shouldWriteKeyframe || !track.trajectory.hasTrajectory())) {
    pushEditHistory();
    track.trajectory.pushUndoSnapshot();
  }

  const nextPos = {
    azimuth: partial.azimuth ?? track.currentPos.azimuth,
    elevation: partial.elevation ?? track.currentPos.elevation,
    distance: partial.distance ?? track.currentPos.distance,
  };

  if (shouldWriteKeyframe) {
    const trackTime = engine.getTrackTime(track);
    track.trajectory.upsertPoint(trackTime, nextPos, 0.12);
  } else if (!track.trajectory.hasTrajectory()) {
    track.trajectory.setBasePosition(nextPos);
  }

  engine.applyTrackPosition(track, nextPos);
  syncPositionInputs(nextPos);
  updateTrajectoryControls();
  renderTrackList();
}

// プリセットボタン
document.querySelectorAll('.preset-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const preset = PRESET_POSITIONS.find((p) => p.id === btn.dataset.preset);
    if (!preset) return;
    applyManualPositionChange(
      { azimuth: preset.azimuth, elevation: preset.elevation, distance: preset.distance },
      true
    );
  });
});

// 空間の響きプリセット切替（配置モード・再生空間モード・Pro編集で同期）
const roomButtons = document.querySelectorAll('.room-btn');
roomButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    const roomId = btn.dataset.room;
    if (!roomId) return;
    engine.setRoomPreset(roomId);
    roomButtons.forEach((b) => {
      const active = b.dataset.room === roomId;
      b.classList.toggle('active', active);
      b.setAttribute('aria-pressed', String(active));
    });
  });
});

// 空間エフェクトの強さ（0% 〜 100%）調整バー（全モード同期）
const roomIntensitySliders = document.querySelectorAll('.room-intensity-slider');
const roomIntensityVals = document.querySelectorAll('.room-intensity-val');
function syncRoomIntensity(pct) {
  const clamped = Math.max(0, Math.min(100, Math.round(pct)));
  engine.setRoomIntensity(clamped / 100);
  roomIntensitySliders.forEach((s) => {
    s.value = String(clamped);
  });
  roomIntensityVals.forEach((el) => {
    el.textContent = `${clamped}%`;
  });
}

roomIntensitySliders.forEach((slider) => {
  slider.addEventListener('input', () => {
    syncRoomIntensity(parseInt(slider.value, 10) || 0);
  });
});

// スライダー操作（pointerdown時にUndoスナップショットを1回保存）
let sliderUndoCaptured = false;
function bindPositionSlider(sliderEl, key) {
  sliderEl.addEventListener('pointerdown', () => {
    const track = getSelectedTrack();
    if (track && (state.padMode === 'record' || !track.trajectory.hasTrajectory())) {
      track.trajectory.pushUndoSnapshot();
      sliderUndoCaptured = true;
    }
  });
  sliderEl.addEventListener('input', () => {
    const val = parseFloat(sliderEl.value);
    if (!Number.isFinite(val)) return;
    const needUndo = !sliderUndoCaptured;
    sliderUndoCaptured = true;
    applyManualPositionChange({ [key]: val }, needUndo);
  });
  sliderEl.addEventListener('change', () => {
    sliderUndoCaptured = false;
  });
}

bindPositionSlider(dom.sliderAzimuth, 'azimuth');
bindPositionSlider(dom.sliderElevation, 'elevation');
bindPositionSlider(dom.sliderDistance, 'distance');
bindPositionSlider(dom.proSliderAz, 'azimuth');
bindPositionSlider(dom.proSliderEl, 'elevation');
bindPositionSlider(dom.proSliderDist, 'distance');

// Pro編集インスペクター・タイムライン固有操作
dom.proInputName.addEventListener('input', () => {
  const track = getSelectedTrack();
  if (!track) return;
  track.name = dom.proInputName.value.trim() || track.fileName;
  dom.inputTrackName.value = track.name;
  renderTrackList();
});

dom.proInputStart.addEventListener('change', () => {
  const track = getSelectedTrack();
  if (!track) return;
  const val = parseFloat(dom.proInputStart.value);
  if (!Number.isFinite(val)) return;
  pushEditHistory();
  engine.setTrackStartTime(track, Math.max(0, val));
  refreshAllUI();
});

dom.proSliderVol.addEventListener('input', () => {
  const track = getSelectedTrack();
  if (!track) return;
  const pct = parseInt(dom.proSliderVol.value, 10);
  engine.setTrackVolume(track, pct / 100);
  dom.proValVol.textContent = `${pct}%`;
  dom.sliderTrackVolume.value = String(pct);
  dom.valTrackVolume.textContent = `${pct}%`;
  renderTrackList();
});

dom.btnProDeleteTrack.addEventListener('click', () => {
  dom.btnTrackDelete.click();
});

dom.btnProDeleteClip.addEventListener('click', () => {
  dom.btnTrackDelete.click();
});

// 再生ヘッド位置で選択トラックを分割（カット編集）
function splitSelectedTrackAtPlayhead() {
  const track = getSelectedTrack();
  if (!track) return;
  const now = engine.getCurrentTime();
  const startTime = track.startTime || 0;
  const clipDur = engine.getClipDuration(track);
  const localSplit = now - startTime;
  if (localSplit <= 0.08 || localSplit >= clipDur - 0.08) return;

  pushEditHistory();
  const created = engine.splitTrackAt(track, now);
  if (created) {
    proTimeline.clearSelectedKeyframe();
    selectTrack(created.id);
    refreshAllUI();
  }
}

dom.btnProSplit.addEventListener('click', splitSelectedTrackAtPlayhead);

// 立体音響タイムライン全体を WAV で書き出し
let isExportingWav = false;
dom.btnProExport.addEventListener('click', async () => {
  if (isExportingWav || engine.tracks.length === 0) return;
  isExportingWav = true;
  dom.btnProExport.disabled = true;
  dom.btnProExport.textContent = '書き出し中…';

  try {
    const wavBlob = await engine.exportWavBlob(44100);
    const url = URL.createObjectURL(wavBlob);
    const a = document.createElement('a');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    a.href = url;
    a.download = `oribina-spatial-${stamp}.wav`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  } catch (err) {
    dom.loadErrorList.innerHTML = '';
    const li = document.createElement('li');
    li.textContent = `書き出しエラー：${err && err.message ? err.message : 'WAVの生成に失敗しました'}`;
    dom.loadErrorList.appendChild(li);
    dom.loadError.classList.remove('hidden');
  } finally {
    isExportingWav = false;
    dom.btnProExport.textContent = 'WAV書き出し';
    dom.btnProExport.disabled = engine.tracks.length === 0;
  }
});

dom.btnProAddKey.addEventListener('click', () => {
  const track = getSelectedTrack();
  if (!track) return;
  pushEditHistory();
  track.trajectory.pushUndoSnapshot();
  const trackTime = engine.getTrackTime(track);
  track.trajectory.upsertPoint(trackTime, track.currentPos, 0.06);
  refreshAllUI();
});

function deleteSelectedProKeyframe() {
  const sel = proTimeline.selectedKeyframe;
  if (!sel) return;
  const track = engine.tracks.find((t) => t.id === sel.trackId);
  if (!track) return;
  pushEditHistory();
  if (track.trajectory.removePointAt(sel.index, true)) {
    proTimeline.clearSelectedKeyframe();
    const pos = track.trajectory.getPositionAt(engine.getTrackTime(track));
    engine.applyTrackPosition(track, pos);
    refreshAllUI();
  }
}

dom.btnProDelKey.addEventListener('click', deleteSelectedProKeyframe);
dom.btnProUndo.addEventListener('click', () => {
  if (!undoLastEdit()) {
    dom.btnUndoTraj.click();
  }
});
dom.btnProClearKeys.addEventListener('click', () => {
  const track = getSelectedTrack();
  if (track && track.trajectory.hasTrajectory()) {
    pushEditHistory();
  }
  proTimeline.clearSelectedKeyframe();
  dom.btnClearTraj.click();
});

dom.btnProSnap.addEventListener('click', () => {
  const next = !proTimeline.snapEnabled;
  proTimeline.setSnap(next);
  dom.btnProSnap.classList.toggle('active', next);
  dom.btnProSnap.setAttribute('aria-pressed', String(next));
});

dom.proZoomSlider.addEventListener('input', () => {
  proTimeline.setZoom(parseInt(dom.proZoomSlider.value, 10));
});

dom.btnProZoomOut.addEventListener('click', () => {
  const next = Math.max(20, proTimeline.pxPerSec - 20);
  dom.proZoomSlider.value = String(next);
  proTimeline.setZoom(next);
});

dom.btnProZoomIn.addEventListener('click', () => {
  const next = Math.min(220, proTimeline.pxPerSec + 20);
  dom.proZoomSlider.value = String(next);
  proTimeline.setZoom(next);
});

// 音源名・音量・ループ・ミュート・削除
dom.inputTrackName.addEventListener('input', () => {
  const track = getSelectedTrack();
  if (!track) return;
  track.name = dom.inputTrackName.value.trim() || track.fileName;
  renderTrackList();
});

dom.sliderTrackVolume.addEventListener('input', () => {
  const track = getSelectedTrack();
  if (!track) return;
  const pct = parseInt(dom.sliderTrackVolume.value, 10);
  engine.setTrackVolume(track, pct / 100);
  dom.valTrackVolume.textContent = `${pct}%`;
  renderTrackList();
});

dom.btnTrackLoop.addEventListener('click', () => {
  const track = getSelectedTrack();
  if (!track) return;
  engine.setTrackLoop(track, !track.loop);
  refreshAllUI();
});

dom.btnTrackMute.addEventListener('click', () => {
  const track = getSelectedTrack();
  if (!track) return;
  engine.setTrackMuted(track, !track.muted);
  refreshAllUI();
});

dom.btnTrackDelete.addEventListener('click', () => {
  const track = getSelectedTrack();
  if (!track) return;
  pushEditHistory();
  engine.removeTrack(track.id);
  state.selectedTrackId = engine.tracks.length > 0 ? engine.tracks[0].id : null;
  refreshAllUI();
});

// 軌跡の取り消し・消去
dom.btnUndoTraj.addEventListener('click', () => {
  const track = getSelectedTrack();
  if (!track) return;
  if (track.trajectory.undo()) {
    const pos = track.trajectory.getPositionAt(engine.getTrackTime(track));
    engine.applyTrackPosition(track, pos);
    refreshAllUI();
  }
});

dom.btnClearTraj.addEventListener('click', () => {
  const track = getSelectedTrack();
  if (!track) return;
  if (track.trajectory.clear(true)) {
    const pos = track.trajectory.getPositionAt(0);
    engine.applyTrackPosition(track, pos);
    refreshAllUI();
  }
});

// ==================== 再生コントロール ====================
dom.btnPlayPause.addEventListener('click', async () => {
  await engine.togglePlay();
  refreshTransportUI();
});

dom.btnRestart.addEventListener('click', async () => {
  await engine.restartFromBeginning();
  refreshTransportUI();
});

dom.seekSlider.addEventListener('pointerdown', () => {
  state.isSeeking = true;
});

dom.seekSlider.addEventListener('input', () => {
  state.isSeeking = true;
  const t = parseFloat(dom.seekSlider.value) || 0;
  dom.timeCurrent.textContent = formatTime(t);
  engine.seek(t);
  const track = getSelectedTrack();
  if (track) {
    syncPositionInputs(track.currentPos);
  }
});

const finishSeek = () => {
  state.isSeeking = false;
};
dom.seekSlider.addEventListener('pointerup', finishSeek);
dom.seekSlider.addEventListener('change', finishSeek);

dom.sliderMasterVolume.addEventListener('input', () => {
  const pct = parseInt(dom.sliderMasterVolume.value, 10);
  engine.setMasterVolume(pct / 100);
  dom.valMasterVolume.textContent = `${pct}%`;
});

// ==================== 再生空間モードのセンサー＆視点リセット ====================
dom.btnEnableSensor.addEventListener('click', async () => {
  if (spaceView.sensorActive) {
    spaceView.disableSensor();
    dom.btnEnableSensor.textContent = 'センサー連動';
    dom.btnEnableSensor.classList.remove('btn-toggle', 'active');
    dom.sensorNotice.textContent = 'センサー連動をオフにしました。画面をスワイプして見回せます。';
  } else {
    await spaceView.enableSensor();
  }
});

dom.btnResetView.addEventListener('click', () => {
  spaceView.resetView();
});

// ==================== タブ別ヘルプモーダル ====================
const TAB_HELP_CONTENT = {
  placement: {
    title: '「音源配置」の使い方',
    lead: 'イヤホン・ヘッドホンを装着してお使いください。音声ファイルは端末内のみで処理され、外部へ送信されません。',
    steps: [
      { head: '音声を追加する', body: '「＋ 音声を追加」から端末内の MP3 / WAV / M4A ファイルを選べます（複数選択可）。初期状態ではサンプル音源が入っています。' },
      { head: '視聴モードと記録モード', body: '初期状態の「視聴」では既存の軌跡を上書きせず安全に試聴できます。「記録」に切り替えて再生中にパッドを動かすと、時間に合わせて移動軌跡が自動記録されます。' },
      { head: '2D と 3D天蓋の切替', body: '「2D」は方位と距離（最大2m）、「3D天蓋」は方位と仰角を立体的に操作できます。3D天蓋では右クリックドラッグで視点を回転できます。' },
      { head: 'プリセットと細かい調整', body: '「左耳元」「正面」「右耳元」「頭上」「背面」ボタンや、下部の音源設定（音量・方位・仰角・距離・空間の響き）で細かな調律ができます。' },
    ],
    note: 'ページを再読み込みすると、追加した音源や編集内容はリセットされます。',
  },
  space: {
    title: '「再生空間」の使い方',
    lead: '配置した音源や移動軌跡を、部屋・天蓋の座標空間の中で体験するモードです。',
    steps: [
      { head: '空間グリッドの見方', body: '正面が方位角 0°、水平面が仰角 0° です。音源アイコンは距離に応じて大きさが変わり、記録した軌跡に沿ってリアルタイムに動きます。' },
      { head: '右下の鳥瞰図', body: '上が常に正面（0°）固定です。中央の白い点が自分の位置、青緑の扇形が現在の視野範囲、色付きの点が各音源の位置を表します。' },
      { head: 'スマホの向き連動と視点リセット', body: '「センサー」を押して許可すると、スマートフォンの向きに合わせて視点と音の方向が連動します。「視点リセット」で今向いている方向を正面・水平（0°/0°）に戻せます。' },
      { head: 'スワイプで見回す', body: 'PC やセンサー未許可・非対応の端末では、画面をドラッグ（スワイプ）して自由に空間を見回せます。左上で「空間の響き」も切り替えられます。' },
    ],
    note: 'AirPods などの頭部センサーは使わず、スマートフォン本体の向きセンサーのみを使用します。',
  },
  pro: {
    title: '「Pro編集」の使い方（PC大画面向け）',
    lead: '複数の音声トラックを時間軸に並べ、カット編集・キーフレーム・立体音響書き出しまで行える編集モードです。',
    steps: [
      { head: '2段重ねタイムライン', body: '各トラックは上段「音声波形クリップ」と下段「◆ 位置キー」の2段構成です。上段クリップを左右にドラッグして開始時刻を配置できます。' },
      { head: 'カット編集（分割・トリミング）', body: 'ルーラーで再生ヘッドを合わせて「✂ 分割」（または C キー）で前後2つに分割できます。クリップの左右端をドラッグして先頭・末尾をトリミングすることもできます。' },
      { head: '位置キーフレームの編集', body: '「◆ キー追加」または下段レーンのダブルクリックで位置キーを追加できます。◆ を左右ドラッグで時刻移動、選択して「キー削除」（または Delete / Backspace）で削除できます。' },
      { head: '空間モニターと拡大縮小', body: '左上の空間モニターは「2D / 3D天蓋」（3Dは右ドラッグで視点回転）に対応し、下部の「最大半径」バーで円の広さを 50cm 〜 10m で変更できます。' },
      { head: '立体音響 WAV 書き出し', body: '「WAV書き出し」を押すと、カット編集・複数トラック・移動軌跡・空間の響きをすべて反映したステレオ（バイノーラル）WAV ファイルを生成して保存できます（Space キーで再生/一時停止）。' },
    ],
    note: '編集したトラック構成や軌跡は「音源配置」「再生空間」タブともそのまま共有されます。',
  },
};

function openHelp(tabKey = state.mode) {
  const info = TAB_HELP_CONTENT[tabKey] || TAB_HELP_CONTENT.placement;
  dom.helpTitle.textContent = info.title;
  dom.helpLead.textContent = info.lead;
  dom.helpNote.textContent = info.note;

  dom.helpSteps.innerHTML = '';
  for (const step of info.steps) {
    const li = document.createElement('li');
    const strong = document.createElement('strong');
    strong.textContent = step.head;
    li.append(strong, `：${step.body}`);
    dom.helpSteps.appendChild(li);
  }

  dom.helpModal.classList.remove('hidden');
}

function closeHelp() {
  dom.helpModal.classList.add('hidden');
}

document.querySelectorAll('.tab-help-btn').forEach((btn) => {
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    openHelp(btn.dataset.helpTab || state.mode);
  });
});

dom.btnCloseHelp.addEventListener('click', closeHelp);
dom.btnOkHelp.addEventListener('click', closeHelp);
dom.helpModal.addEventListener('click', (e) => {
  if (e.target === dom.helpModal) closeHelp();
});
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !dom.helpModal.classList.contains('hidden')) {
    closeHelp();
    return;
  }
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA') return;

  // Cmd/Ctrl + Z で「戻る」(Undo)
  if ((e.metaKey || e.ctrlKey) && !e.shiftKey && (e.key === 'z' || e.key === 'Z')) {
    e.preventDefault();
    undoLastEdit();
    return;
  }

  // Space キーで再生/一時停止、C キーで分割（PC編集ショートカット）
  if (e.code === 'Space' && engine.tracks.length > 0) {
    e.preventDefault();
    engine.togglePlay().then(() => refreshTransportUI());
  } else if ((e.key === 'c' || e.key === 'C') && state.mode === 'pro') {
    e.preventDefault();
    splitSelectedTrackAtPlayhead();
  } else if ((e.key === 'Delete' || e.key === 'Backspace') && state.mode === 'pro' && proTimeline.selectedKeyframe) {
    e.preventDefault();
    deleteSelectedProKeyframe();
  }
});

// ==================== リサイズ・アンロード・描画ループ ====================
window.addEventListener('resize', () => {
  placementView.resize();
  spaceView.resize();
  proPadView.resize();
  proTimeline.resize();
});

window.addEventListener('beforeunload', () => {
  spaceView.disableSensor();
  engine.dispose();
});

let lastFrameTime = performance.now();

function animationLoop(now) {
  const dt = Math.min(0.1, (now - lastFrameTime) / 1000);
  lastFrameTime = now;

  const currentTime = engine.getCurrentTime();
  const skipTrackId = state.isPadDragging ? state.selectedTrackId : null;

  if (engine.tracks.length > 0) {
    engine.updateSpatialPositions(currentTime, skipTrackId);
  }

  // 再生中はシークバーと選択中音源の座標表示をリアルタイム更新
  if (engine.isPlaying) {
    refreshTransportUI();
    const selected = getSelectedTrack();
    if (selected && !state.isPadDragging && selected.trajectory.hasTrajectory()) {
      syncPositionInputs(selected.currentPos);
    }
  } else if (!dom.iconPause.classList.contains('hidden')) {
    // 非ループ再生終了時にアイコン表示を復帰
    refreshTransportUI();
  }

  if (state.mode === 'placement') {
    placementView.render(engine.tracks, state.selectedTrackId, engine.isPlaying, dt);
  } else if (state.mode === 'space') {
    spaceView.render(engine.tracks, state.selectedTrackId, engine.isPlaying, dt);
  } else if (state.mode === 'pro') {
    proPadView.render(engine.tracks, state.selectedTrackId, engine.isPlaying, dt);
    proTimeline.render(engine.tracks, state.selectedTrackId, currentTime);
  }

  requestAnimationFrame(animationLoop);
}

// 初期化
refreshAllUI();
requestAnimationFrame(() => {
  placementView.resize();
  spaceView.resize();
  proPadView.resize();
  proTimeline.resize();
  requestAnimationFrame(animationLoop);
});

// 初期サンプル音声（COEIROINK:リリンちゃん ＋ シャイニングスター / 魔王魂）を自動読み込み
(async function loadDefaultSamples() {
  try {
    const voiceTrack = await engine.addAudioFromUrl(
      'assets/coeiroink_ririn_whisper_sample.wav',
      'ささやきサンプル（リリンちゃん）',
      'coeiroink_ririn_whisper_sample.wav',
      { loop: false }
    );
    // ささやき声が立体的に聴きやすい距離（正面 0.65m）へ初期配置
    voiceTrack.trajectory.setBasePosition({ azimuth: 0, elevation: 0, distance: 0.65 });
    engine.applyTrackPosition(voiceTrack, voiceTrack.trajectory.getPositionAt(0));
    if (!state.selectedTrackId) {
      state.selectedTrackId = voiceTrack.id;
    }
    refreshAllUI();
  } catch (_) {
    refreshAllUI();
  }

  try {
    const musicTrack = await engine.addAudioFromUrl(
      'assets/maou_14_shining_star.mp3',
      'シャイニングスター',
      'maou_14_shining_star.mp3',
      { loop: false }
    );
    // 初期状態ではささやきサンプルが明瞭に聴こえるよう音楽サンプルは消音で待機
    engine.setTrackMuted(musicTrack, true);
    if (!state.selectedTrackId) {
      state.selectedTrackId = musicTrack.id;
    }
    refreshAllUI();
  } catch (_) {
    refreshAllUI();
  }
})();
