/**
 * whisper.js
 * LPCボコーダ（線形予測符号化）によるささやき声変換モジュール
 * - プリエンファシス → フレーム分割（Hann窓）→ 自己相関 → Levinson-Durbin法で声道フィルタ推定
 * - ホワイトノイズ（＋残差ブレンド）を全極合成フィルタへ通してささやき声を合成 → デエンファシス
 * - 外部ライブラリ・外部サーバー不使用、ブラウザ内で非同期チャンク実行
 *
 * Inspired by toWhisper (Copyright (c) 2017 <zeta>, BSD 2-Clause License)
 */

/**
 * Levinson-Durbin 法で自己相関 R[0..order] から LPC 係数 a[1..order] と予測誤差エネルギーを算出
 * フィルタの安定性を保証するため反射係数を (-0.995, 0.995) に制限する
 */
function levinsonDurbin(r, order, a, aPrev) {
  let err = r[0];
  if (err <= 1e-12) return 0;

  a[0] = 1.0;
  for (let i = 1; i <= order; i++) {
    a[i] = 0.0;
  }

  for (let m = 1; m <= order; m++) {
    let acc = r[m];
    for (let j = 1; j < m; j++) {
      acc += a[j] * r[m - j];
    }

    let k = -acc / err;
    if (!Number.isFinite(k)) break;
    if (k > 0.995) k = 0.995;
    else if (k < -0.995) k = -0.995;

    for (let j = 1; j < m; j++) {
      aPrev[j] = a[j];
    }
    for (let j = 1; j < m; j++) {
      a[j] = aPrev[j] + k * aPrev[m - j];
    }
    a[m] = k;

    err *= 1.0 - k * k;
    if (err <= 1e-12) break;
  }

  return err;
}

/**
 * AudioBuffer をささやき声へ変換した新しい AudioBuffer を返す
 * @param {AudioContext} audioContext
 * @param {AudioBuffer} sourceBuffer
 * @param {{ whisperAmount?: number, frameMs?: number, preEmphasis?: number, deEmphasis?: number }} options
 * @param {(progress: number) => void} [onProgress]
 * @param {AbortSignal} [signal]
 * @returns {Promise<AudioBuffer>}
 */
export async function createWhisperBuffer(
  audioContext,
  sourceBuffer,
  options = {},
  onProgress = null,
  signal = null
) {
  const sr = sourceBuffer.sampleRate;
  const numChannels = sourceBuffer.numberOfChannels;
  const totalSamples = sourceBuffer.length;

  // whisperAmount: 100 = 完全なささやき声（ノイズ100%）, 50 = 元の声の芯を半分残す
  const whisperAmount = Math.max(0, Math.min(100, options.whisperAmount ?? 100));
  const voiceMix = (100 - whisperAmount) / 100; // 元の声帯残差の混合率
  const noiseMix = 1.0 - voiceMix;

  const frameMs = options.frameMs ?? 20;
  const preEmphasis = options.preEmphasis ?? 0.97;
  const deEmphasis = options.deEmphasis ?? 0.94;

  // 20ms の偶数フレーム長・50% オーバーラップ（Hann 窓の COLA 条件を満たす）
  let frameLen = Math.max(128, Math.round((sr * frameMs) / 1000));
  if (frameLen % 2 !== 0) frameLen += 1;
  const hopLen = frameLen >> 1;

  // サンプリング周波数に応じた標準 LPC 次数（44.1kHz で 48次、上限 56次）
  const order = Math.min(56, Math.max(16, Math.round(sr / 1000) + 4));

  // ハニング窓
  const hann = new Float32Array(frameLen);
  for (let i = 0; i < frameLen; i++) {
    hann[i] = 0.5 * (1.0 - Math.cos((2.0 * Math.PI * i) / frameLen));
  }

  const outBuffer = audioContext.createBuffer(numChannels, totalSamples, sr);

  // 作業用バッファ（GC を抑えるため再利用）
  const frame = new Float32Array(frameLen);
  const autocorr = new Float64Array(order + 1);
  const lpc = new Float64Array(order + 1);
  const lpcPrev = new Float64Array(order + 1);
  const residual = new Float32Array(frameLen);
  const synth = new Float32Array(frameLen);

  const numFramesPerCh = Math.max(1, Math.ceil((totalSamples - frameLen) / hopLen) + 1);
  const totalWorkFrames = numFramesPerCh * numChannels;
  let processedFrames = 0;

  for (let ch = 0; ch < numChannels; ch++) {
    const src = sourceBuffer.getChannelData(ch);
    const dst = outBuffer.getChannelData(ch);

    // 元のチャンネルの RMS を記録（変換後の音量合わせ用）
    let srcEnergy = 0;
    for (let i = 0; i < totalSamples; i++) {
      srcEnergy += src[i] * src[i];
    }
    const srcRms = Math.sqrt(srcEnergy / Math.max(1, totalSamples));

    // 1. プリエンファシス
    const pre = new Float32Array(totalSamples);
    if (totalSamples > 0) {
      pre[0] = src[0];
      for (let i = 1; i < totalSamples; i++) {
        pre[i] = src[i] - preEmphasis * src[i - 1];
      }
    }

    // 2. フレーム単位で LPC 分析・ホワイトノイズ励振合成
    for (let start = 0; start < totalSamples; start += hopLen) {
      if (signal && signal.aborted) {
        throw new DOMException('変換をキャンセルしました', 'AbortError');
      }

      // 窓掛けフレーム作成
      let frameEnergy = 0;
      for (let i = 0; i < frameLen; i++) {
        const idx = start + i;
        const val = idx < totalSamples ? pre[idx] * hann[i] : 0;
        frame[i] = val;
        frameEnergy += val * val;
      }

      // 無音フレームはスキップ（無音区間にノイズが乗らないようにする）
      if (frameEnergy > 1e-9) {
        // 自己相関 R[0..order]
        autocorr[0] = frameEnergy;
        for (let lag = 1; lag <= order; lag++) {
          let sum = 0;
          const limit = frameLen - lag;
          for (let i = 0; i < limit; i++) {
            sum += frame[i] * frame[i + lag];
          }
          autocorr[lag] = sum;
        }

        // Levinson-Durbin で LPC 係数を推定
        const predErr = levinsonDurbin(autocorr, order, lpc, lpcPrev);

        if (predErr > 1e-12) {
          // 声の芯を混ぜる場合のみ元の予測残差を計算
          if (voiceMix > 0.001) {
            for (let i = 0; i < frameLen; i++) {
              let e = frame[i];
              const maxK = Math.min(order, i);
              for (let k = 1; k <= maxK; k++) {
                e += lpc[k] * frame[i - k];
              }
              residual[i] = e;
            }
          }

          // ホワイトノイズの分散 (U[-1,1] は 1/3) を予測誤差分散に揃える
          const noiseGain = Math.sqrt((3.0 * predErr) / frameLen);

          // 全極合成フィルタ（ホワイトノイズ＋残差ブレンド → 声道フィルタ）
          for (let i = 0; i < frameLen; i++) {
            const white = (Math.random() * 2.0 - 1.0) * noiseGain;
            let u = voiceMix > 0.001 ? voiceMix * residual[i] + noiseMix * white : white;

            const maxK = Math.min(order, i);
            for (let k = 1; k <= maxK; k++) {
              u -= lpc[k] * synth[i - k];
            }
            // 万一の数値発散を防止
            if (u > 4.0) u = 4.0;
            else if (u < -4.0) u = -4.0;
            synth[i] = u;
          }

          // 50% オーバーラップ加算（Hann 窓でフレーム端のクリックを除去）
          const writeEnd = Math.min(frameLen, totalSamples - start);
          for (let i = 0; i < writeEnd; i++) {
            dst[start + i] += synth[i] * hann[i];
          }
        }
      }

      processedFrames++;
      // UIスレッドを固めないよう 30フレームごとに譲る
      if (processedFrames % 30 === 0) {
        if (onProgress) {
          onProgress(Math.min(0.98, processedFrames / totalWorkFrames));
        }
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }

    // 3. デエンファシス
    let outEnergy = 0;
    let peak = 0;
    for (let i = 1; i < totalSamples; i++) {
      dst[i] = dst[i] + deEmphasis * dst[i - 1];
    }
    for (let i = 0; i < totalSamples; i++) {
      const v = dst[i];
      outEnergy += v * v;
      const absV = Math.abs(v);
      if (absV > peak) peak = absV;
    }

    // 4. 元の音量（RMS）に合わせて自然なレベルへ正規化（ピーククリップ防止付き）
    const outRms = Math.sqrt(outEnergy / Math.max(1, totalSamples));
    if (outRms > 1e-8 && srcRms > 1e-8) {
      let scale = (srcRms / outRms) * 0.92;
      if (peak * scale > 0.95) {
        scale = 0.95 / peak;
      }
      for (let i = 0; i < totalSamples; i++) {
        dst[i] *= scale;
      }
    }
  }

  if (onProgress) onProgress(1.0);
  return outBuffer;
}
