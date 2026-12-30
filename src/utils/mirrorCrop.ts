/**
 * @file iOS 投屏帧可见区域解析与 HEVC 宏块对齐黑边检测工具
 * 解决 WebKit VideoDecoder 在部分 macOS / iOS CoreDevice 投屏流下忽略 SPS conformance window
 * 或硬件编码器在右侧/底部填充对齐黑边的问题；检测采用单调收缩与对侧非黑守卫，避免深色界面误裁切。
 */

/** 视频帧实际绘制源矩形（像素坐标，相对于解码输出帧左上角）。 */
export interface VideoSourceRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 从 HEVC SPS 传递的裁剪元数据（用于 WebKit 未上报 `visibleRect` 时的兜底）。 */
export interface SpsCropMetadata {
  width: number;
  height: number;
  codedWidth?: number;
  codedHeight?: number;
  cropLeft?: number;
  cropTop?: number;
}

/** 已锁定的右侧/底部黑边像素数（`null` 表示尚未确定）。 */
export interface DetectedPaddingState {
  padRight: number | null;
  padBottom: number | null;
}

/** 判定 HEVC 编码黑边与振铃噪声的默认 RGB 分量阈值。 */
export const DEFAULT_BLACK_LUMA_THRESHOLD = 12;
/** 紧邻纯黑编码填充边的 1px HEVC 4:2:0 色度子采样暗过渡发丝边亮度上限。 */
export const HEVC_BLEED_LUMA_THRESHOLD = 36;
/** 暗过渡发丝边内侧必须存在亮画面内容的最小亮度阈值（防止误裁正常渐变暗边）。 */
export const HEVC_INNER_CONTENT_THRESHOLD = 48;

/** 基于 5 参 `drawImage(videoFrame, -cropX, -cropY, drawWidth, drawHeight)` 的绘制几何参数。 */
export interface VideoFrameDrawGeometry {
  /** 解码帧绘制宽度（优先 `displayWidth`，缺失时回退 `codedWidth`） */
  drawWidth: number;
  /** 解码帧绘制高度（优先 `displayHeight`，缺失时回退 `codedHeight`） */
  drawHeight: number;
  /** 左侧需要裁切的偏移像素（仅在解码器忽略 SPS 裁剪时非零） */
  cropX: number;
  /** 顶部需要裁切的偏移像素（仅在解码器忽略 SPS 裁剪时非零） */
  cropY: number;
  /** 裁剪后的有效宽度 */
  width: number;
  /** 裁剪后的有效高度 */
  height: number;
}

/** `resolveVideoFrameDrawGeometry` 的输入参数。 */
export interface ResolveVideoFrameDrawGeometryInput {
  codedWidth: number;
  codedHeight: number;
  displayWidth?: number;
  displayHeight?: number;
  sps?: SpsCropMetadata | null;
}

/**
 * 解析兼容 macOS WebKit 5 参 `drawImage` 的视频帧绘制几何参数（彻底规避 9 参源子矩形缺陷）：
 * - 若解码器未自动应用 SPS conformance window（`drawWidth/drawHeight` 仍等于 `codedWidth/codedHeight`），
 *   返回 SPS 指定的偏移与有效宽高；
 * - 若解码器已按 `visibleRect` 输出较小的 `displayWidth/displayHeight`，不再重复裁剪。
 */
export function resolveVideoFrameDrawGeometry(
  input: ResolveVideoFrameDrawGeometryInput
): VideoFrameDrawGeometry {
  const drawWidth = Math.max(0, Math.floor(input.displayWidth || input.codedWidth || 0));
  const drawHeight = Math.max(0, Math.floor(input.displayHeight || input.codedHeight || 0));
  if (drawWidth <= 0 || drawHeight <= 0) {
    return { drawWidth: 0, drawHeight: 0, cropX: 0, cropY: 0, width: 0, height: 0 };
  }

  const sps = input.sps;
  if (
    sps &&
    sps.codedWidth &&
    sps.codedHeight &&
    sps.width > 0 &&
    sps.height > 0 &&
    (sps.width < sps.codedWidth || sps.height < sps.codedHeight) &&
    drawWidth === sps.codedWidth &&
    drawHeight === sps.codedHeight
  ) {
    const clamped = clampSourceRect(
      sps.cropLeft ?? 0,
      sps.cropTop ?? 0,
      sps.width,
      sps.height,
      drawWidth,
      drawHeight
    );
    return {
      drawWidth,
      drawHeight,
      cropX: clamped.x,
      cropY: clamped.y,
      width: clamped.width,
      height: clamped.height,
    };
  }

  return { drawWidth, drawHeight, cropX: 0, cropY: 0, width: drawWidth, height: drawHeight };
}

/** `resolveVideoFrameSourceRect` 的输入参数。 */
export interface ResolveVideoFrameSourceRectInput {
  codedWidth: number;
  codedHeight: number;
  displayWidth?: number;
  displayHeight?: number;
  visibleRect?: { x: number; y: number; width: number; height: number } | null;
  sps?: SpsCropMetadata | null;
}

/** 将源矩形钳制在 `[0, frameW] × [0, frameH]` 内，并保证宽高为正整数。 */
function clampSourceRect(
  rawX: number,
  rawY: number,
  rawW: number,
  rawH: number,
  frameW: number,
  frameH: number
): VideoSourceRect {
  const x = Math.max(0, Math.min(Math.floor(rawX), Math.max(0, frameW - 1)));
  const y = Math.max(0, Math.min(Math.floor(rawY), Math.max(0, frameH - 1)));
  const width = Math.max(1, Math.min(Math.floor(rawW), frameW - x));
  const height = Math.max(1, Math.min(Math.floor(rawH), frameH - y));
  return { x, y, width, height };
}

/**
 * 解析解码后 `VideoFrame` 的有效内容区域：
 * 1. 优先采用严格小于帧尺寸的 `visibleRect`；
 * 2. 若 WebKit 忽略了 SPS conformance window 且当前帧仍为 coded 尺寸，回退采用 SPS 裁剪参数；
 * 3. 否则返回整帧区域。
 */
export function resolveVideoFrameSourceRect(
  input: ResolveVideoFrameSourceRectInput
): VideoSourceRect {
  const codedW = Math.max(0, Math.floor(input.codedWidth || input.displayWidth || 0));
  const codedH = Math.max(0, Math.floor(input.codedHeight || input.displayHeight || 0));
  if (codedW <= 0 || codedH <= 0) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }

  const vr = input.visibleRect;
  if (
    vr &&
    Number.isFinite(vr.x) &&
    Number.isFinite(vr.y) &&
    Number.isFinite(vr.width) &&
    Number.isFinite(vr.height) &&
    vr.width > 0 &&
    vr.height > 0 &&
    (vr.x > 0 || vr.y > 0 || vr.width < codedW || vr.height < codedH)
  ) {
    return clampSourceRect(vr.x, vr.y, vr.width, vr.height, codedW, codedH);
  }

  const sps = input.sps;
  if (
    sps &&
    sps.codedWidth &&
    sps.codedHeight &&
    sps.width > 0 &&
    sps.height > 0 &&
    (sps.width < sps.codedWidth || sps.height < sps.codedHeight) &&
    codedW === sps.codedWidth &&
    codedH === sps.codedHeight
  ) {
    return clampSourceRect(
      sps.cropLeft ?? 0,
      sps.cropTop ?? 0,
      sps.width,
      sps.height,
      codedW,
      codedH
    );
  }

  return { x: 0, y: 0, width: codedW, height: codedH };
}

/**
 * 判断 RGBA 采样条中是否存在任一非黑像素（忽略完全透明像素 `a === 0`）。
 * 用于左侧/顶部内容守卫，防止深色/纯黑 OLED 界面误判为黑边。
 */
export function hasNonBlackPixel(
  rgba: Uint8ClampedArray,
  lumaThreshold = DEFAULT_BLACK_LUMA_THRESHOLD
): boolean {
  for (let i = 0; i + 3 < rgba.length; i += 4) {
    if (rgba[i + 3] === 0) continue;
    if (rgba[i] > lumaThreshold || rgba[i + 1] > lumaThreshold || rgba[i + 2] > lumaThreshold) {
      return true;
    }
  }
  return false;
}

/** `detectRightBottomBlackPadding` 的输入参数。 */
export interface DetectPaddingInput {
  rightStripRgba: Uint8ClampedArray;
  rightStripWidth: number;
  rightStripHeight: number;
  bottomStripRgba: Uint8ClampedArray;
  bottomStripWidth: number;
  bottomStripHeight: number;
  lumaThreshold?: number;
}

/**
 * 扫描右侧与底部边缘采样条的连续纯黑列/行厚度：
 * - 若黑边贯通整个采样宽度/高度（如熄屏或深色页），返回 `null` 表示结果不确定；
 * - 保留 `1px` 真实纯黑边（避免 2x Retina 屏放大为 `2px` 物理黑边，误裁已由对侧非黑守卫防护）；
 * - 若已检出纯黑边（`>= 1px`），进一步向内最多扫描 `2px` 连续 HEVC 4:2:0 暗过渡发丝边
 *   （整列/行 `<= 36`），且紧邻其内侧的 `1px` 存在明显亮画面（`> 48`）时一并吸收。
 */
export function detectRightBottomBlackPadding(input: DetectPaddingInput): {
  right: number | null;
  bottom: number | null;
} {
  const threshold = input.lumaThreshold ?? DEFAULT_BLACK_LUMA_THRESHOLD;

  let right: number | null = null;
  const rw = input.rightStripWidth;
  const rh = input.rightStripHeight;
  if (rw > 0 && rh > 0 && input.rightStripRgba.length >= rw * rh * 4) {
    let blackCols = 0;
    for (let col = rw - 1; col >= 0; col -= 1) {
      let colIsBlack = true;
      for (let row = 0; row < rh; row += 1) {
        const idx = (row * rw + col) * 4;
        if (input.rightStripRgba[idx + 3] === 0) continue;
        if (
          input.rightStripRgba[idx] > threshold ||
          input.rightStripRgba[idx + 1] > threshold ||
          input.rightStripRgba[idx + 2] > threshold
        ) {
          colIsBlack = false;
          break;
        }
      }
      if (!colIsBlack) break;
      blackCols += 1;
    }
    if (blackCols === rw) {
      right = null;
    } else {
      if (blackCols >= 1 && rw - blackCols >= 2) {
        let bleedCols = 0;
        for (let step = 1; step <= 2; step += 1) {
          const bleedCol = rw - blackCols - step;
          if (bleedCol < 1) break;
          let bleedAllDark = true;
          for (let row = 0; row < rh; row += 1) {
            const bIdx = (row * rw + bleedCol) * 4;
            if (input.rightStripRgba[bIdx + 3] === 0) continue;
            if (
              input.rightStripRgba[bIdx] > HEVC_BLEED_LUMA_THRESHOLD ||
              input.rightStripRgba[bIdx + 1] > HEVC_BLEED_LUMA_THRESHOLD ||
              input.rightStripRgba[bIdx + 2] > HEVC_BLEED_LUMA_THRESHOLD
            ) {
              bleedAllDark = false;
              break;
            }
          }
          if (!bleedAllDark) break;
          bleedCols += 1;
        }
        if (bleedCols > 0) {
          const innerCol = rw - blackCols - bleedCols - 1;
          if (innerCol >= 0) {
            let innerHasBright = false;
            for (let row = 0; row < rh; row += 1) {
              const iIdx = (row * rw + innerCol) * 4;
              if (input.rightStripRgba[iIdx + 3] === 0) continue;
              if (
                input.rightStripRgba[iIdx] > HEVC_INNER_CONTENT_THRESHOLD ||
                input.rightStripRgba[iIdx + 1] > HEVC_INNER_CONTENT_THRESHOLD ||
                input.rightStripRgba[iIdx + 2] > HEVC_INNER_CONTENT_THRESHOLD
              ) {
                innerHasBright = true;
                break;
              }
            }
            if (innerHasBright) {
              blackCols += bleedCols;
            }
          }
        }
      }
      right = blackCols;
    }
  }

  let bottom: number | null = null;
  const bw = input.bottomStripWidth;
  const bh = input.bottomStripHeight;
  if (bw > 0 && bh > 0 && input.bottomStripRgba.length >= bw * bh * 4) {
    let blackRows = 0;
    for (let row = bh - 1; row >= 0; row -= 1) {
      let rowIsBlack = true;
      const rowOffset = row * bw * 4;
      for (let col = 0; col < bw; col += 1) {
        const idx = rowOffset + col * 4;
        if (input.bottomStripRgba[idx + 3] === 0) continue;
        if (
          input.bottomStripRgba[idx] > threshold ||
          input.bottomStripRgba[idx + 1] > threshold ||
          input.bottomStripRgba[idx + 2] > threshold
        ) {
          rowIsBlack = false;
          break;
        }
      }
      if (!rowIsBlack) break;
      blackRows += 1;
    }
    if (blackRows === bh) {
      bottom = null;
    } else {
      if (blackRows >= 1 && bh - blackRows >= 2) {
        let bleedRows = 0;
        for (let step = 1; step <= 2; step += 1) {
          const bleedRow = bh - blackRows - step;
          if (bleedRow < 1) break;
          const bleedOffset = bleedRow * bw * 4;
          let bleedAllDark = true;
          for (let col = 0; col < bw; col += 1) {
            const bIdx = bleedOffset + col * 4;
            if (input.bottomStripRgba[bIdx + 3] === 0) continue;
            if (
              input.bottomStripRgba[bIdx] > HEVC_BLEED_LUMA_THRESHOLD ||
              input.bottomStripRgba[bIdx + 1] > HEVC_BLEED_LUMA_THRESHOLD ||
              input.bottomStripRgba[bIdx + 2] > HEVC_BLEED_LUMA_THRESHOLD
            ) {
              bleedAllDark = false;
              break;
            }
          }
          if (!bleedAllDark) break;
          bleedRows += 1;
        }
        if (bleedRows > 0) {
          const innerRow = bh - blackRows - bleedRows - 1;
          if (innerRow >= 0) {
            const innerOffset = innerRow * bw * 4;
            let innerHasBright = false;
            for (let col = 0; col < bw; col += 1) {
              const iIdx = innerOffset + col * 4;
              if (input.bottomStripRgba[iIdx + 3] === 0) continue;
              if (
                input.bottomStripRgba[iIdx] > HEVC_INNER_CONTENT_THRESHOLD ||
                input.bottomStripRgba[iIdx + 1] > HEVC_INNER_CONTENT_THRESHOLD ||
                input.bottomStripRgba[iIdx + 2] > HEVC_INNER_CONTENT_THRESHOLD
              ) {
                innerHasBright = true;
                break;
              }
            }
            if (innerHasBright) {
              blackRows += bleedRows;
            }
          }
        }
      }
      bottom = blackRows;
    }
  }

  return { right, bottom };
}

/**
 * 合并单次采样结果到已锁定黑边状态（单调收缩 + 对侧非黑守卫）：
 * - 测量值为 `0` 时立即锁定为 `0`（不受对侧暗边影响）；
 * - 首次接受非零黑边时要求对侧采样条存在真实画面内容；
 * - 已锁定非零值后仅允许通过 `Math.min` 向小收缩，防止后续深色画面放大裁切。
 */
export function mergeDetectedPadding(
  prev: DetectedPaddingState,
  measured: { right: number | null; bottom: number | null },
  guards: { leftHasContent: boolean; topHasContent: boolean }
): DetectedPaddingState {
  let padRight = prev.padRight;
  if (measured.right === 0) {
    padRight = 0;
  } else if (measured.right !== null) {
    if (padRight === null) {
      padRight = guards.leftHasContent ? measured.right : null;
    } else {
      padRight = Math.min(padRight, measured.right);
    }
  }

  let padBottom = prev.padBottom;
  if (measured.bottom === 0) {
    padBottom = 0;
  } else if (measured.bottom !== null) {
    if (padBottom === null) {
      padBottom = guards.topHasContent ? measured.bottom : null;
    } else {
      padBottom = Math.min(padBottom, measured.bottom);
    }
  }

  return { padRight, padBottom };
}
