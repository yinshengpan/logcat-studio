/**
 * @file iOS 投屏黑边检测与 `visibleRect` 裁剪算法单元测试
 */
import { describe, expect, it } from "vitest";
import {
  detectRightBottomBlackPadding,
  hasNonBlackPixel,
  mergeDetectedPadding,
  resolveVideoFrameDrawGeometry,
  resolveVideoFrameSourceRect,
} from "./mirrorCrop";

/** 生成指定宽高的 RGBA 缓冲区，默认填充给定颜色。 */
function makeRgba(w: number, h: number, r: number, g: number, b: number, a = 255): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i += 1) {
    const off = i * 4;
    buf[off] = r;
    buf[off + 1] = g;
    buf[off + 2] = b;
    buf[off + 3] = a;
  }
  return buf;
}

/** 写入单个像素 RGBA 值。 */
function setPixel(
  buf: Uint8ClampedArray,
  w: number,
  x: number,
  y: number,
  r: number,
  g: number,
  b: number,
  a = 255
): void {
  const off = (y * w + x) * 4;
  buf[off] = r;
  buf[off + 1] = g;
  buf[off + 2] = b;
  buf[off + 3] = a;
}

describe("mirrorCrop", () => {
  it("resolves source rect from visibleRect, SPS fallback, or full frame", () => {
    expect(
      resolveVideoFrameSourceRect({
        codedWidth: 1184,
        codedHeight: 2560,
        visibleRect: { x: 4, y: 2, width: 1170, height: 2532 },
        sps: { width: 1170, height: 2532, codedWidth: 1184, codedHeight: 2560, cropLeft: 0, cropTop: 0 },
      })
    ).toEqual({ x: 4, y: 2, width: 1170, height: 2532 });

    expect(
      resolveVideoFrameSourceRect({
        codedWidth: 1184,
        codedHeight: 2560,
        displayWidth: 1170,
        displayHeight: 2532,
        visibleRect: { x: 0, y: 0, width: 1184, height: 2560 },
        sps: { width: 1170, height: 2532, codedWidth: 1184, codedHeight: 2560, cropLeft: 2, cropTop: 4 },
      })
    ).toEqual({ x: 2, y: 4, width: 1170, height: 2532 });

    expect(
      resolveVideoFrameSourceRect({
        codedWidth: 1184,
        codedHeight: 2560,
        displayWidth: 1184,
        displayHeight: 2560,
        visibleRect: { x: 0, y: 0, width: 1184, height: 2560 },
        sps: { width: 1170, height: 2532, codedWidth: 1184, codedHeight: 2560, cropLeft: 2, cropTop: 4 },
      })
    ).toEqual({ x: 2, y: 4, width: 1170, height: 2532 });

    expect(
      resolveVideoFrameSourceRect({
        codedWidth: 692,
        codedHeight: 1502,
        visibleRect: null,
        sps: { width: 692, height: 1502, codedWidth: 692, codedHeight: 1502, cropLeft: 0, cropTop: 0 },
      })
    ).toEqual({ x: 0, y: 0, width: 692, height: 1502 });
  });

  it("detects clean frames, HEVC ringing black padding, all-black screens, and ignores 1px hairlines", () => {
    // 正常画面无黑边
    const cleanR = makeRgba(40, 20, 80, 140, 220);
    const cleanB = makeRgba(20, 40, 90, 100, 110);
    expect(
      detectRightBottomBlackPadding({
        rightStripRgba: cleanR,
        rightStripWidth: 40,
        rightStripHeight: 20,
        bottomStripRgba: cleanB,
        bottomStripWidth: 20,
        bottomStripHeight: 40,
      })
    ).toEqual({ right: 0, bottom: 0 });

    // 右侧 8px + 底部 25px 纯黑填充（含 (1,1,1) HEVC 振铃噪声）
    const padR = makeRgba(40, 20, 88, 149, 222);
    for (let x = 32; x < 40; x += 1) {
      for (let y = 0; y < 20; y += 1) {
        const v = x === 32 ? 1 : 0;
        setPixel(padR, 40, x, y, v, v, v);
      }
    }
    const padB = makeRgba(20, 40, 105, 107, 98);
    for (let y = 15; y < 40; y += 1) {
      for (let x = 0; x < 20; x += 1) {
        const v = y === 15 ? 2 : 0;
        setPixel(padB, 20, x, y, v, v, v);
      }
    }
    expect(
      detectRightBottomBlackPadding({
        rightStripRgba: padR,
        rightStripWidth: 40,
        rightStripHeight: 20,
        bottomStripRgba: padB,
        bottomStripWidth: 20,
        bottomStripHeight: 40,
      })
    ).toEqual({ right: 8, bottom: 25 });

    // 全黑画面（熄屏/深色页）返回 null 表示不确定
    expect(
      detectRightBottomBlackPadding({
        rightStripRgba: makeRgba(40, 20, 0, 0, 0),
        rightStripWidth: 40,
        rightStripHeight: 20,
        bottomStripRgba: makeRgba(20, 40, 0, 0, 0),
        bottomStripWidth: 20,
        bottomStripHeight: 40,
      })
    ).toEqual({ right: null, bottom: null });

    // 1px 纯黑边直接检出；若紧邻纯黑边的 1px 为暗过渡边（maxRGB=29）且内侧为亮画面，一并吸收
    const hairR = makeRgba(20, 10, 120, 120, 120);
    for (let y = 0; y < 10; y += 1) setPixel(hairR, 20, 19, y, 0, 0, 0);
    const hairB = makeRgba(10, 20, 120, 120, 120);
    for (let x = 0; x < 10; x += 1) setPixel(hairB, 10, x, 19, 0, 0, 0);
    expect(
      detectRightBottomBlackPadding({
        rightStripRgba: hairR,
        rightStripWidth: 20,
        rightStripHeight: 10,
        bottomStripRgba: hairB,
        bottomStripWidth: 10,
        bottomStripHeight: 20,
      })
    ).toEqual({ right: 1, bottom: 1 });

    // 1px 纯黑 + 1px HEVC 4:2:0 暗过渡边（26, 27, 29）且内侧亮内容（168, 172, 166）
    const bleedR = makeRgba(20, 10, 168, 172, 166);
    for (let y = 0; y < 10; y += 1) {
      setPixel(bleedR, 20, 18, y, 26, 27, 29);
      setPixel(bleedR, 20, 19, y, 1, 1, 4);
    }
    const bleedB = makeRgba(10, 20, 168, 172, 166);
    for (let x = 0; x < 10; x += 1) {
      setPixel(bleedB, 10, x, 18, 26, 27, 29);
      setPixel(bleedB, 10, x, 19, 0, 0, 2);
    }
    expect(
      detectRightBottomBlackPadding({
        rightStripRgba: bleedR,
        rightStripWidth: 20,
        rightStripHeight: 10,
        bottomStripRgba: bleedB,
        bottomStripWidth: 10,
        bottomStripHeight: 20,
      })
    ).toEqual({ right: 2, bottom: 2 });

    // 1px 纯黑 + 2px HEVC 4:2:0 连续暗过渡边（14,17,21 与 28,30,32）且内侧亮内容，完整吸收 3px
    const bleed2R = makeRgba(20, 10, 168, 172, 166);
    for (let y = 0; y < 10; y += 1) {
      setPixel(bleed2R, 20, 17, y, 28, 30, 32);
      setPixel(bleed2R, 20, 18, y, 14, 17, 21);
      setPixel(bleed2R, 20, 19, y, 0, 0, 2);
    }
    const bleed2B = makeRgba(10, 20, 168, 172, 166);
    for (let x = 0; x < 10; x += 1) {
      setPixel(bleed2B, 10, x, 17, 28, 30, 32);
      setPixel(bleed2B, 10, x, 18, 14, 17, 21);
      setPixel(bleed2B, 10, x, 19, 0, 0, 2);
    }
    expect(
      detectRightBottomBlackPadding({
        rightStripRgba: bleed2R,
        rightStripWidth: 20,
        rightStripHeight: 10,
        bottomStripRgba: bleed2B,
        bottomStripWidth: 10,
        bottomStripHeight: 20,
      })
    ).toEqual({ right: 3, bottom: 3 });

    // 1px 纯黑 + 3px 暗渐变（均 <= 36）不误吸收暗过渡层，仅返回纯黑厚度
    const grad3R = makeRgba(20, 10, 168, 172, 166);
    for (let y = 0; y < 10; y += 1) {
      setPixel(grad3R, 20, 16, y, 35, 35, 35);
      setPixel(grad3R, 20, 17, y, 28, 28, 28);
      setPixel(grad3R, 20, 18, y, 18, 18, 18);
      setPixel(grad3R, 20, 19, y, 0, 0, 1);
    }
    const grad3B = makeRgba(10, 20, 168, 172, 166);
    for (let x = 0; x < 10; x += 1) {
      setPixel(grad3B, 10, x, 16, 35, 35, 35);
      setPixel(grad3B, 10, x, 17, 28, 28, 28);
      setPixel(grad3B, 10, x, 18, 18, 18, 18);
      setPixel(grad3B, 10, x, 19, 0, 0, 1);
    }
    expect(
      detectRightBottomBlackPadding({
        rightStripRgba: grad3R,
        rightStripWidth: 20,
        rightStripHeight: 10,
        bottomStripRgba: grad3B,
        bottomStripWidth: 10,
        bottomStripHeight: 20,
      })
    ).toEqual({ right: 1, bottom: 1 });

    // 无纯黑边时暗色边缘绝不误裁
    const darkEdgeR = makeRgba(20, 10, 168, 172, 166);
    for (let y = 0; y < 10; y += 1) setPixel(darkEdgeR, 20, 19, y, 26, 27, 29);
    const darkEdgeB = makeRgba(10, 20, 168, 172, 166);
    for (let x = 0; x < 10; x += 1) setPixel(darkEdgeB, 10, x, 19, 26, 27, 29);
    expect(
      detectRightBottomBlackPadding({
        rightStripRgba: darkEdgeR,
        rightStripWidth: 20,
        rightStripHeight: 10,
        bottomStripRgba: darkEdgeB,
        bottomStripWidth: 10,
        bottomStripHeight: 20,
      })
    ).toEqual({ right: 0, bottom: 0 });

    // 透明像素不计为内容
    expect(hasNonBlackPixel(makeRgba(4, 4, 255, 255, 255, 0))).toBe(false);
    const withOneBright = makeRgba(4, 4, 0, 0, 0);
    setPixel(withOneBright, 4, 2, 1, 20, 0, 0);
    expect(hasNonBlackPixel(withOneBright)).toBe(true);
  });

  it("merges detected padding monotonically with opposite-edge content guards", () => {
    const initial = { padRight: null, padBottom: null };

    // 深色 OLED 界面（左/顶均为黑）不得首次误裁切
    expect(
      mergeDetectedPadding(initial, { right: 12, bottom: 24 }, { leftHasContent: false, topHasContent: false })
    ).toEqual({ padRight: null, padBottom: null });

    // 亮色画面通过守卫后锁定精确厚度
    const locked = mergeDetectedPadding(
      initial,
      { right: 8, bottom: 25 },
      { leftHasContent: true, topHasContent: true }
    );
    expect(locked).toEqual({ padRight: 8, padBottom: 25 });

    // 后续深色画面出现更大黑边也不能扩大裁切
    expect(
      mergeDetectedPadding(locked, { right: 30, bottom: 50 }, { leftHasContent: false, topHasContent: false })
    ).toEqual({ padRight: 8, padBottom: 25 });

    // 后续出现更亮画面时允许单调收缩
    const shrunk = mergeDetectedPadding(
      locked,
      { right: 6, bottom: 20 },
      { leftHasContent: true, topHasContent: true }
    );
    expect(shrunk).toEqual({ padRight: 6, padBottom: 20 });

    // 确认无黑边时即使对侧为黑也立即锁定为 0
    expect(
      mergeDetectedPadding(initial, { right: 0, bottom: 0 }, { leftHasContent: false, topHasContent: false })
    ).toEqual({ padRight: 0, padBottom: 0 });
    expect(
      mergeDetectedPadding(shrunk, { right: 0, bottom: 0 }, { leftHasContent: false, topHasContent: false })
    ).toEqual({ padRight: 0, padBottom: 0 });
  });

  it("resolves 5-arg draw geometry without double-cropping and detects 64px CTU padding", () => {
    // WebKit 已应用 visibleRect 使 displayWidth < codedWidth，不再重复裁剪
    expect(
      resolveVideoFrameDrawGeometry({
        codedWidth: 1184,
        codedHeight: 2560,
        displayWidth: 1170,
        displayHeight: 2532,
        sps: { width: 1170, height: 2532, codedWidth: 1184, codedHeight: 2560, cropLeft: 2, cropTop: 4 },
      })
    ).toEqual({ drawWidth: 1170, drawHeight: 2532, cropX: 0, cropY: 0, width: 1170, height: 2532 });

    // 解码器忽略 SPS 裁剪使 display 仍等于 coded，返回 SPS 偏移与有效尺寸
    expect(
      resolveVideoFrameDrawGeometry({
        codedWidth: 1184,
        codedHeight: 2560,
        displayWidth: 1184,
        displayHeight: 2560,
        sps: { width: 1170, height: 2532, codedWidth: 1184, codedHeight: 2560, cropLeft: 2, cropTop: 4 },
      })
    ).toEqual({ drawWidth: 1184, drawHeight: 2560, cropX: 2, cropY: 4, width: 1170, height: 2532 });

    // 无 SPS 裁剪时整帧透传
    expect(
      resolveVideoFrameDrawGeometry({
        codedWidth: 692,
        codedHeight: 1502,
        sps: { width: 692, height: 1502, codedWidth: 692, codedHeight: 1502, cropLeft: 0, cropTop: 0 },
      })
    ).toEqual({ drawWidth: 692, drawHeight: 1502, cropX: 0, cropY: 0, width: 692, height: 1502 });

    // 64px HEVC CTU 对齐黑边（在 96px 采样条内可精确检出）
    const padR = makeRgba(96, 16, 60, 130, 200);
    for (let x = 32; x < 96; x += 1) {
      for (let y = 0; y < 16; y += 1) setPixel(padR, 96, x, y, 0, 0, 0);
    }
    const padB = makeRgba(16, 96, 60, 130, 200);
    for (let y = 32; y < 96; y += 1) {
      for (let x = 0; x < 16; x += 1) setPixel(padB, 16, x, y, 0, 0, 0);
    }
    expect(
      detectRightBottomBlackPadding({
        rightStripRgba: padR,
        rightStripWidth: 96,
        rightStripHeight: 16,
        bottomStripRgba: padB,
        bottomStripWidth: 16,
        bottomStripHeight: 96,
      })
    ).toEqual({ right: 64, bottom: 64 });
  });
});
