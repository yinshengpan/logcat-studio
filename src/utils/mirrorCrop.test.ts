/**
 * @file iOS 投屏黑边检测与 `visibleRect` 裁剪算法单元测试
 */
import { describe, expect, it } from "vitest";
import {
  detectRightBottomBlackPadding,
  hasNonBlackPixel,
  mergeDetectedPadding,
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

    // 1px 发丝黑线忽略为 0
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
});
