/**
 * @file iOS CoreDevice 只读实时投屏预览独立窗口组件（Windows / Linux WebCodecs 解码渲染）
 * 通过后端 `ios-mirror-frame` / `ios-mirror-status` 事件接收 HVCC 封装的 HEVC 帧，
 * 优先使用硬件加速 `VideoDecoder` 渲染至 `<canvas>`，并确保每次 `VideoFrame` 及时 `close()` 防显存泄漏。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import {
  AlertTriangle,
  ClipboardCopy,
  ClipboardPaste,
  Copy,
  Download,
  Loader2,
  MonitorSmartphone,
  Pin,
  PinOff,
  RotateCw,
} from "lucide-react";
import {
  adbPullDeviceClipboard,
  adbPushDeviceClipboard,
  closeDeviceScreenMirror,
  copyBase64PngToClipboard,
  iosMirrorWindowReady,
  onDevicesChanged,
  onIosMirrorFrame,
  onIosMirrorStatus,
  saveBase64Png,
  setCurrentWindowAlwaysOnTop,
  type IosMirrorFrameEvent,
} from "../../api/tauri";
import { useToolWindowEnv } from "../../hooks/useToolWindowEnv";
import { copyText } from "../../utils/clipboard";
import { formatBackendError } from "../../utils/errorMessages";
import { IS_LINUX, IS_MAC } from "../../utils/hostPlatform";
import {
  detectRightBottomBlackPadding,
  hasNonBlackPixel,
  mergeDetectedPadding,
  resolveVideoFrameSourceRect,
  type DetectedPaddingState,
  type SpsCropMetadata,
} from "../../utils/mirrorCrop";
import { GlobalTooltip } from "../GlobalTooltip";

const NON_AUTO_RETRYABLE_MIRROR_ERRORS = [
  "ERR_CODE:IOS_DISABLED",
  "ERR_CODE:IOS_WINDOWS_ADMIN_REQUIRED",
  "ERR_CODE:IOS_REQUIRES_IOS17",
  "ERR_CODE:IOS_REQUIRES_USB",
  "ERR_CODE:IOS_SERVICE_UNSUPPORTED",
];

const AUTO_RECONNECT_BACKOFF_MS = [1500, 2500, 4000, 6000, 8000];

/** 判断投屏错误是否为永久性配置/版本受限错误（此类错误无需自动重试）。 */
function isNonAutoRetryableMirrorError(raw: string): boolean {
  return NON_AUTO_RETRYABLE_MIRROR_ERRORS.some((code) => raw.includes(code));
}

/** 将 Base64 字符串解码为二进制字节数组。 */
function base64ToBytes(b64: string): Uint8Array {
  const bin = window.atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

/** 读取预览窗口 URL 查询参数。 */
function parseMirrorParams(): { serial: string; label: string; os: string } {
  const params = new URLSearchParams(window.location.search);
  const serial = params.get("serial") ?? "";
  const label = params.get("label") ?? (serial || "iOS Device");
  const os = params.get("os")?.trim() || "iOS";
  return { serial, label, os };
}

/** Windows / Linux 独立 iOS 只读投屏预览窗口根组件。 */
export default function IosMirrorApp() {
  const [{ serial, label, os: initialOs }] = useState(parseMirrorParams);
  const [osLabel, setOsLabel] = useState(initialOs);
  const closeSelf = useCallback(async () => {
    if (serial) {
      await closeDeviceScreenMirror(serial).catch(() => {});
    }
    window.close();
  }, [serial]);

  const { t, toast, showToast } = useToolWindowEnv({
    getWindowTitle: () => label,
    onCloseWindow: closeSelf,
  });

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const mountedRef = useRef(true);
  const reconnectingRef = useRef(false);
  const rawErrorRef = useRef("");
  const autoRetryAttemptRef = useRef(0);
  const autoRetryTimerRef = useRef<number | null>(null);
  const decoderRef = useRef<VideoDecoder | null>(null);
  const configKeyRef = useRef<string>("");
  const waitingKeyframeRef = useRef(true);
  const unsupportedRef = useRef(false);
  const lastFrameSeqRef = useRef(0);
  const lastHubGenRef = useRef(0);
  const lastKfReqAtRef = useRef(0);
  const consecutiveDecodeErrorsRef = useRef(0);
  const reconnectGraceTimerRef = useRef<number | null>(null);
  const spsMetaRef = useRef<SpsCropMetadata | null>(null);
  const paddingBaseKeyRef = useRef("");
  const paddingStateRef = useRef<DetectedPaddingState>({ padRight: null, padBottom: null });
  const lastProbeAtRef = useRef(0);
  const probeCountRef = useRef(0);
  const stableProbeCountRef = useRef(0);
  const lastReportedAspectRef = useRef("");
  const probeCanvasesRef = useRef<{
    right: HTMLCanvasElement;
    bottom: HTMLCanvasElement;
    left: HTMLCanvasElement;
    top: HTMLCanvasElement;
  } | null>(null);
  const tRef = useRef(t);
  tRef.current = t;

  const [streamState, setStreamState] = useState<"connecting" | "streaming" | "disconnected" | "error">("connecting");
  const streamStateRef = useRef(streamState);
  streamStateRef.current = streamState;
  const [errorMsg, setErrorMsg] = useState<string>("");
  const [hasFrame, setHasFrame] = useState(false);
  const hasFrameRef = useRef(hasFrame);
  hasFrameRef.current = hasFrame;
  const [hevcUnsupported, setHevcUnsupported] = useState(false);
  const [alwaysOnTop, setAlwaysOnTop] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [clipboardSyncing, setClipboardSyncing] = useState<"pull" | "push" | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (autoRetryTimerRef.current !== null) {
        window.clearTimeout(autoRetryTimerRef.current);
        autoRetryTimerRef.current = null;
      }
      if (reconnectGraceTimerRef.current !== null) {
        window.clearTimeout(reconnectGraceTimerRef.current);
        reconnectGraceTimerRef.current = null;
      }
      probeCanvasesRef.current = null;
    };
  }, []);

  const requestKeyframeThrottled = useCallback(() => {
    if (!serial) return;
    const now = performance.now();
    if (now - lastKfReqAtRef.current < 500) return;
    lastKfReqAtRef.current = now;
    void iosMirrorWindowReady(serial, true).catch(() => {});
  }, [serial]);

  const disposeDecoder = useCallback(() => {
    const dec = decoderRef.current;
    decoderRef.current = null;
    configKeyRef.current = "";
    waitingKeyframeRef.current = true;
    lastFrameSeqRef.current = 0;
    paddingBaseKeyRef.current = "";
    paddingStateRef.current = { padRight: null, padBottom: null };
    lastProbeAtRef.current = 0;
    probeCountRef.current = 0;
    stableProbeCountRef.current = 0;
    lastReportedAspectRef.current = "";
    if (dec && dec.state !== "closed") {
      try {
        dec.close();
      } catch {
        // 忽略重复关闭异常
      }
    }
  }, []);

  const ensureDecoderConfigured = useCallback(
    async (frame: IosMirrorFrameEvent): Promise<VideoDecoder | null> => {
      if (unsupportedRef.current) return null;
      if (typeof VideoDecoder === "undefined" || typeof EncodedVideoChunk === "undefined") {
        unsupportedRef.current = true;
        setHevcUnsupported(true);
        void iosMirrorWindowReady(serial, false, false, undefined, undefined, true).catch(() => {});
        return null;
      }
      spsMetaRef.current = {
        width: frame.width,
        height: frame.height,
        codedWidth: frame.codedWidth,
        codedHeight: frame.codedHeight,
        cropLeft: frame.cropLeft,
        cropTop: frame.cropTop,
      };
      const codedW = frame.codedWidth || frame.width;
      const codedH = frame.codedHeight || frame.height;
      const key = `${frame.paramGen}:${frame.codec}:${codedW}x${codedH}:${frame.width}x${frame.height}`;
      if (decoderRef.current && decoderRef.current.state === "configured" && configKeyRef.current === key) {
        return decoderRef.current;
      }
      if (!frame.descriptionB64) {
        return null;
      }
      disposeDecoder();
      const description = base64ToBytes(frame.descriptionB64);

      const candidates: VideoDecoderConfig[] = [
        {
          codec: frame.codec,
          codedWidth: codedW,
          codedHeight: codedH,
          displayAspectWidth: frame.width,
          displayAspectHeight: frame.height,
          description,
          hardwareAcceleration: "prefer-hardware",
          optimizeForLatency: true,
        },
        {
          codec: frame.codec,
          codedWidth: codedW,
          codedHeight: codedH,
          displayAspectWidth: frame.width,
          displayAspectHeight: frame.height,
          description,
          hardwareAcceleration: "no-preference",
          optimizeForLatency: true,
        },
      ];

      let chosen: VideoDecoderConfig | null = null;
      for (const cfg of candidates) {
        try {
          const support = await VideoDecoder.isConfigSupported(cfg);
          if (!mountedRef.current || unsupportedRef.current) return null;
          if (support.supported) {
            chosen = cfg;
            break;
          }
        } catch {
          // 继续尝试下一个候选配置
        }
      }
      if (!mountedRef.current || unsupportedRef.current) return null;
      if (!chosen) {
        unsupportedRef.current = true;
        setHevcUnsupported(true);
        void iosMirrorWindowReady(serial, false, false, undefined, undefined, true).catch(() => {});
        return null;
      }

      const dec = new VideoDecoder({
        output: (videoFrame) => {
          try {
            const canvas = canvasRef.current;
            if (!canvas) return;
            const baseRect = resolveVideoFrameSourceRect({
              codedWidth: videoFrame.codedWidth,
              codedHeight: videoFrame.codedHeight,
              displayWidth: videoFrame.displayWidth,
              displayHeight: videoFrame.displayHeight,
              visibleRect: videoFrame.visibleRect,
              sps: spsMetaRef.current,
            });
            if (baseRect.width <= 0 || baseRect.height <= 0) return;

            const baseKey = `${baseRect.width}x${baseRect.height}`;
            if (paddingBaseKeyRef.current !== baseKey) {
              paddingBaseKeyRef.current = baseKey;
              paddingStateRef.current = { padRight: null, padBottom: null };
              lastProbeAtRef.current = 0;
              probeCountRef.current = 0;
              stableProbeCountRef.current = 0;
              lastReportedAspectRef.current = "";
            }

            const curPad = paddingStateRef.current;
            const hasUnresolved = curPad.padRight !== 0 || curPad.padBottom !== 0;
            const needsProbe =
              hasUnresolved && probeCountRef.current < 8 && stableProbeCountRef.current < 3;
            const now = performance.now();
            if (needsProbe && (lastProbeAtRef.current === 0 || now - lastProbeAtRef.current >= 500)) {
              lastProbeAtRef.current = now;
              probeCountRef.current += 1;
              const maxPadX = Math.min(48, Math.floor(baseRect.width * 0.05));
              const maxPadY = Math.min(48, Math.floor(baseRect.height * 0.05));
              const SAMPLE_LINES = 96;
              if (maxPadX >= 2 && maxPadY >= 2) {
                try {
                  if (!probeCanvasesRef.current) {
                    probeCanvasesRef.current = {
                      right: document.createElement("canvas"),
                      bottom: document.createElement("canvas"),
                      left: document.createElement("canvas"),
                      top: document.createElement("canvas"),
                    };
                  }
                  const probes = probeCanvasesRef.current;
                  const sampleStrip = (
                    el: HTMLCanvasElement,
                    dstW: number,
                    dstH: number,
                    sx: number,
                    sy: number,
                    sw: number,
                    sh: number
                  ): Uint8ClampedArray | null => {
                    if (el.width !== dstW || el.height !== dstH) {
                      el.width = dstW;
                      el.height = dstH;
                    }
                    const pctx = el.getContext("2d", { willReadFrequently: true });
                    if (!pctx) return null;
                    pctx.imageSmoothingEnabled = false;
                    pctx.clearRect(0, 0, dstW, dstH);
                    pctx.drawImage(videoFrame, sx, sy, sw, sh, 0, 0, dstW, dstH);
                    return pctx.getImageData(0, 0, dstW, dstH).data;
                  };

                  const rightData = sampleStrip(
                    probes.right,
                    maxPadX,
                    SAMPLE_LINES,
                    baseRect.x + baseRect.width - maxPadX,
                    baseRect.y,
                    maxPadX,
                    baseRect.height
                  );
                  const bottomData = sampleStrip(
                    probes.bottom,
                    SAMPLE_LINES,
                    maxPadY,
                    baseRect.x,
                    baseRect.y + baseRect.height - maxPadY,
                    baseRect.width,
                    maxPadY
                  );
                  const leftData = sampleStrip(
                    probes.left,
                    2,
                    SAMPLE_LINES,
                    baseRect.x,
                    baseRect.y,
                    2,
                    baseRect.height
                  );
                  const topData = sampleStrip(
                    probes.top,
                    SAMPLE_LINES,
                    2,
                    baseRect.x,
                    baseRect.y,
                    baseRect.width,
                    2
                  );

                  if (rightData && bottomData) {
                    const measured = detectRightBottomBlackPadding({
                      rightStripRgba: rightData,
                      rightStripWidth: maxPadX,
                      rightStripHeight: SAMPLE_LINES,
                      bottomStripRgba: bottomData,
                      bottomStripWidth: SAMPLE_LINES,
                      bottomStripHeight: maxPadY,
                    });
                    const nextPad = mergeDetectedPadding(curPad, measured, {
                      leftHasContent: leftData ? hasNonBlackPixel(leftData) : false,
                      topHasContent: topData ? hasNonBlackPixel(topData) : false,
                    });
                    if (
                      nextPad.padRight !== null &&
                      nextPad.padBottom !== null &&
                      nextPad.padRight === curPad.padRight &&
                      nextPad.padBottom === curPad.padBottom
                    ) {
                      stableProbeCountRef.current += 1;
                    } else {
                      stableProbeCountRef.current = 0;
                    }
                    paddingStateRef.current = nextPad;
                  }
                } catch {
                  // 个别 WebView 环境读回像素失败时保持当前裁切状态，不中断渲染
                }
              }
            }

            const padR = paddingStateRef.current.padRight ?? 0;
            const padB = paddingStateRef.current.padBottom ?? 0;
            const outW = Math.max(2, baseRect.width - padR);
            const outH = Math.max(2, baseRect.height - padB);
            if (canvas.width !== outW || canvas.height !== outH) {
              canvas.width = outW;
              canvas.height = outH;
            }
            const ctx = canvas.getContext("2d");
            if (ctx) {
              ctx.drawImage(videoFrame, baseRect.x, baseRect.y, outW, outH, 0, 0, outW, outH);
            }
            const sps = spsMetaRef.current;
            if (
              outW !== baseRect.width ||
              outH !== baseRect.height ||
              (sps && (outW !== sps.width || outH !== sps.height))
            ) {
              const aspectKey = `${outW}x${outH}`;
              if (lastReportedAspectRef.current !== aspectKey) {
                lastReportedAspectRef.current = aspectKey;
                void iosMirrorWindowReady(serial, false, false, outW, outH).catch(() => {});
              }
            }
            setHasFrame(true);
            consecutiveDecodeErrorsRef.current = 0;
            if (reconnectGraceTimerRef.current !== null) {
              window.clearTimeout(reconnectGraceTimerRef.current);
              reconnectGraceTimerRef.current = null;
            }
            // 若解码器此前报错但后续关键帧已成功恢复出图，清除残留错误横幅
            if (streamStateRef.current !== "streaming") {
              setStreamState("streaming");
              setErrorMsg("");
            }
          } finally {
            // 务必及时释放 GPU VideoFrame，防止显存池耗尽导致画面冻结
            videoFrame.close();
          }
        },
        error: (err) => {
          disposeDecoder();
          consecutiveDecodeErrorsRef.current += 1;
          // 首帧或切换期间的偶发解码错误先静默请求关键帧自愈，避免闪现「投屏流已断开」
          if (consecutiveDecodeErrorsRef.current < 3) {
            requestKeyframeThrottled();
            return;
          }
          setStreamState("error");
          setErrorMsg(err.message || tRef.current.iosMirrorHevcUnsupportedDesc);
        },
      });
      dec.configure(chosen);
      decoderRef.current = dec;
      configKeyRef.current = key;
      waitingKeyframeRef.current = true;
      return dec;
    },
    [serial, disposeDecoder, requestKeyframeThrottled]
  );

  useEffect(() => {
    if (!serial) {
      setStreamState("error");
      setErrorMsg("Missing device serial");
      return;
    }
    let cancelled = false;
    const MAX_PENDING_FRAMES = 4;
    const pendingQueue: IosMirrorFrameEvent[] = [];
    let draining = false;
    let unlistenFrame: (() => void) | null = null;
    let unlistenStatus: (() => void) | null = null;

    const drainQueue = async () => {
      if (draining) return;
      draining = true;
      try {
        while (!cancelled && !unsupportedRef.current && pendingQueue.length > 0) {
          const ev = pendingQueue.shift()!;
          try {
            // 后端屏幕流枢纽代际变更时立即归零帧序号，防止主窗口重开投屏误丢弃新会话前 N 帧
            if (typeof ev.hubGen === "number" && ev.hubGen > 0 && ev.hubGen !== lastHubGenRef.current) {
              lastHubGenRef.current = ev.hubGen;
              lastFrameSeqRef.current = 0;
              waitingKeyframeRef.current = true;
            }
            // 跳过比已解码帧更旧的缓存回放关键帧，防止乱序喂入解码器触发 EncodingError
            if (
              hasFrameRef.current &&
              ev.frameSeq > 0 &&
              lastFrameSeqRef.current > 0 &&
              ev.frameSeq <= lastFrameSeqRef.current
            ) {
              continue;
            }
            spsMetaRef.current = {
              width: ev.width,
              height: ev.height,
              codedWidth: ev.codedWidth,
              codedHeight: ev.codedHeight,
              cropLeft: ev.cropLeft,
              cropTop: ev.cropTop,
            };
            // 解码器尚未就绪时遇到增量帧，先请求关键帧再配置，避免无意义的瞬态报错
            if (!decoderRef.current && !ev.isKeyframe) {
              requestKeyframeThrottled();
              continue;
            }
            const dec = await ensureDecoderConfigured(ev);
            if (cancelled || !mountedRef.current) {
              disposeDecoder();
              break;
            }
            if (!dec || dec.state !== "configured") {
              if (!unsupportedRef.current) {
                requestKeyframeThrottled();
              }
              continue;
            }
            if (waitingKeyframeRef.current && !ev.isKeyframe) {
              requestKeyframeThrottled();
              continue;
            }
            // 若检测到帧序号断层（后端背压丢帧）或解码队列积压过多，等待并主动请求下一个关键帧
            const seqGap =
              !ev.isKeyframe &&
              ev.frameSeq > 0 &&
              lastFrameSeqRef.current > 0 &&
              ev.frameSeq !== lastFrameSeqRef.current + 1;
            if (seqGap || (dec.decodeQueueSize > 8 && !ev.isKeyframe)) {
              waitingKeyframeRef.current = true;
              requestKeyframeThrottled();
              continue;
            }
            const data = base64ToBytes(ev.dataB64);
            const chunk = new EncodedVideoChunk({
              type: ev.isKeyframe ? "key" : "delta",
              timestamp: ev.timestampUs,
              data,
            });
            dec.decode(chunk);
            lastFrameSeqRef.current = ev.frameSeq;
            if (ev.isKeyframe) {
              waitingKeyframeRef.current = false;
            }
          } catch {
            waitingKeyframeRef.current = true;
            requestKeyframeThrottled();
          }
        }
      } finally {
        draining = false;
      }
    };

    const setup = async () => {
      const statusUnlisten = await onIosMirrorStatus((ev) => {
        if (cancelled || ev.serial !== serial) return;
        // 重连过程中忽略无明确错误码的瞬态 disconnected 广播，防止 UI 闪烁
        if (reconnectingRef.current && ev.state === "disconnected" && !ev.message) {
          return;
        }
        setStreamState(ev.state);
        if (ev.state === "disconnected" || ev.state === "error") {
          lastFrameSeqRef.current = 0;
          waitingKeyframeRef.current = true;
        }
        if (ev.message) {
          rawErrorRef.current = ev.message;
          setErrorMsg(formatBackendError(ev.message, tRef.current));
        } else if (ev.state === "streaming") {
          rawErrorRef.current = "";
          autoRetryAttemptRef.current = 0;
          if (reconnectGraceTimerRef.current !== null) {
            window.clearTimeout(reconnectGraceTimerRef.current);
            reconnectGraceTimerRef.current = null;
          }
          setErrorMsg("");
        }
      });
      if (cancelled) {
        statusUnlisten();
        return;
      }
      unlistenStatus = statusUnlisten;

      const frameUnlisten = await onIosMirrorFrame((ev) => {
        if (cancelled || ev.serial !== serial || unsupportedRef.current) return;
        // 关键帧到达时丢弃陈旧待解码帧；队列满时丢弃增量帧并主动请求新关键帧，防止内存无界堆积
        if (ev.isKeyframe) {
          pendingQueue.length = 0;
          pendingQueue.push(ev);
        } else if (pendingQueue.length >= MAX_PENDING_FRAMES) {
          waitingKeyframeRef.current = true;
          requestKeyframeThrottled();
          return;
        } else {
          pendingQueue.push(ev);
        }
        void drainQueue();
      });
      if (cancelled) {
        frameUnlisten();
        return;
      }
      unlistenFrame = frameUnlisten;

      if (!cancelled) {
        await iosMirrorWindowReady(serial).catch((e) => {
          if (!cancelled) {
            setStreamState("error");
            setErrorMsg(formatBackendError(e, tRef.current));
          }
        });
      }
    };

    void setup();

    return () => {
      cancelled = true;
      pendingQueue.length = 0;
      unlistenFrame?.();
      unlistenStatus?.();
      disposeDecoder();
    };
  }, [serial, ensureDecoderConfigured, disposeDecoder, requestKeyframeThrottled]);

  const handleTogglePin = async () => {
    const next = !alwaysOnTop;
    try {
      await setCurrentWindowAlwaysOnTop(next);
      setAlwaysOnTop(next);
    } catch (e) {
      showToast(formatBackendError(e, t));
    }
  };

  const attemptReconnect = useCallback(
    async (manual: boolean) => {
      if (!serial || reconnectingRef.current || unsupportedRef.current) return;
      if (autoRetryTimerRef.current !== null) {
        window.clearTimeout(autoRetryTimerRef.current);
        autoRetryTimerRef.current = null;
      }
      if (reconnectGraceTimerRef.current !== null) {
        window.clearTimeout(reconnectGraceTimerRef.current);
        reconnectGraceTimerRef.current = null;
      }
      reconnectingRef.current = true;
      consecutiveDecodeErrorsRef.current = 0;
      setReconnecting(true);
      if (manual) {
        autoRetryAttemptRef.current = 0;
        rawErrorRef.current = "";
        setErrorMsg("");
        if (!hasFrameRef.current) {
          setStreamState("connecting");
        }
      }
      disposeDecoder();
      try {
        await iosMirrorWindowReady(serial, false, true);
        if (!mountedRef.current) return;
        autoRetryAttemptRef.current = 0;
        rawErrorRef.current = "";
        // 进入 connecting 等待首帧并挂 6s 宽限期，防止 1.5s 自动重连定时器立即误杀恢复中的流
        if (streamStateRef.current !== "streaming") {
          setStreamState("connecting");
          reconnectGraceTimerRef.current = window.setTimeout(() => {
            reconnectGraceTimerRef.current = null;
            if (mountedRef.current && streamStateRef.current === "connecting") {
              setStreamState("disconnected");
            }
          }, 6000);
        }
      } catch (e) {
        if (!mountedRef.current) return;
        const raw = String(e);
        rawErrorRef.current = raw;
        autoRetryAttemptRef.current += 1;
        setStreamState("error");
        setErrorMsg(formatBackendError(e, tRef.current));
      } finally {
        reconnectingRef.current = false;
        if (mountedRef.current) {
          setReconnecting(false);
        }
      }
    },
    [serial, disposeDecoder]
  );

  // 断线或错误态下按退避节奏静默自动重连（永久性受限错误不重试）
  useEffect(() => {
    if (
      !serial ||
      hevcUnsupported ||
      reconnecting ||
      (streamState !== "disconnected" && streamState !== "error") ||
      isNonAutoRetryableMirrorError(rawErrorRef.current)
    ) {
      return;
    }
    const delay =
      AUTO_RECONNECT_BACKOFF_MS[
        Math.min(autoRetryAttemptRef.current, AUTO_RECONNECT_BACKOFF_MS.length - 1)
      ];
    autoRetryTimerRef.current = window.setTimeout(() => {
      autoRetryTimerRef.current = null;
      void attemptReconnect(false);
    }, delay);
    return () => {
      if (autoRetryTimerRef.current !== null) {
        window.clearTimeout(autoRetryTimerRef.current);
        autoRetryTimerRef.current = null;
      }
    };
  }, [serial, streamState, hevcUnsupported, reconnecting, attemptReconnect]);

  // 监听设备列表变更：同步最新系统版本信息，并在目标设备恢复在线态时立即触发一次重连
  useEffect(() => {
    if (!serial) return;
    let disposed = false;
    const unlistenPromise = onDevicesChanged((list) => {
      if (disposed) return;
      const matched = list.find((d) => d.serial === serial);
      if (matched?.androidVersion) {
        const family = matched.product?.startsWith("iPad") ? "iPadOS" : "iOS";
        setOsLabel(`${family} ${matched.androidVersion}`);
      }
      if (unsupportedRef.current || reconnectingRef.current) return;
      if (streamStateRef.current !== "disconnected" && streamStateRef.current !== "error") return;
      if (isNonAutoRetryableMirrorError(rawErrorRef.current)) return;
      if (matched?.state === "device") {
        autoRetryAttemptRef.current = 0;
        void attemptReconnect(false);
      }
    });
    return () => {
      disposed = true;
      unlistenPromise.then((fn) => fn()).catch(() => {});
    };
  }, [serial, attemptReconnect]);

  const handleCopyFrame = async () => {
    const canvas = canvasRef.current;
    if (!canvas || !hasFrame) return;
    try {
      await copyBase64PngToClipboard(canvas.toDataURL("image/png"));
      showToast(t.iosMirrorFrameCopied);
    } catch (e) {
      showToast(formatBackendError(e, t));
    }
  };

  const handleSaveFrame = async () => {
    const canvas = canvasRef.current;
    if (!canvas || !hasFrame) return;
    try {
      const dest = await saveDialog({
        defaultPath: `ios-mirror-${Date.now()}.png`,
        filters: [{ name: "PNG Image", extensions: ["png"] }],
      });
      if (!dest) return;
      await saveBase64Png(canvas.toDataURL("image/png"), dest);
      showToast(t.iosMirrorFrameSaved);
    } catch (e) {
      showToast(formatBackendError(e, t));
    }
  };

  const formatClipboardPreview = (text: string): string => {
    const singleLine = text.replace(/\s+/g, " ").trim();
    if (!singleLine) return t.clipWhitespaceSummary(text.length);
    const chars = Array.from(singleLine);
    return chars.length > 40 ? `${chars.slice(0, 40).join("")}…` : singleLine;
  };

  const handlePullClipboard = async () => {
    if (!serial || clipboardSyncing) return;
    setClipboardSyncing("pull");
    try {
      const text = await adbPullDeviceClipboard(serial);
      if (!text) {
        showToast(t.toastClipDeviceEmpty);
      } else {
        showToast(t.toastClipPulled(formatClipboardPreview(text)));
      }
    } catch (e) {
      showToast(t.toastActionFailed(`${t.errPrefixClipboard}: ${formatBackendError(e, t)}`));
    } finally {
      setClipboardSyncing(null);
    }
  };

  const handlePushClipboard = async () => {
    if (!serial || clipboardSyncing) return;
    setClipboardSyncing("push");
    try {
      const text = await adbPushDeviceClipboard(serial);
      if (!text) {
        showToast(t.toastClipHostEmpty);
      } else {
        showToast(t.toastClipPushed(formatClipboardPreview(text)));
      }
    } catch (e) {
      showToast(t.toastActionFailed(`${t.errPrefixClipboard}: ${formatBackendError(e, t)}`));
    } finally {
      setClipboardSyncing(null);
    }
  };

  const handleReconnect = () => {
    void attemptReconnect(true);
  };

  return (
    <div className="ios-mirror-shell">
      <GlobalTooltip />
      <header className="ios-mirror-topbar" data-tauri-drag-region>
        <div className="ios-mirror-title-group" data-tauri-drag-region>
          <MonitorSmartphone size={13} strokeWidth={1.6} aria-hidden="true" />
          <span className="ios-mirror-title" title={osLabel}>
            {osLabel}
          </span>
        </div>
        <div className="ios-mirror-meta">
          <button
            type="button"
            className={`icon-btn ${alwaysOnTop ? "active" : ""}`}
            style={{ width: 22, height: 22 }}
            title={alwaysOnTop ? t.iosMirrorUnpinTip : t.iosMirrorPinTip}
            aria-label={alwaysOnTop ? t.iosMirrorUnpinTip : t.iosMirrorPinTip}
            aria-pressed={alwaysOnTop}
            onClick={() => void handleTogglePin()}
          >
            {alwaysOnTop ? (
              <PinOff size={13} strokeWidth={1.6} aria-hidden="true" />
            ) : (
              <Pin size={13} strokeWidth={1.6} aria-hidden="true" />
            )}
          </button>
          <button
            type="button"
            className="icon-btn"
            style={{ width: 22, height: 22 }}
            title={clipboardSyncing === "pull" ? t.syncingClipboard : t.pullDeviceClipboard}
            aria-label={clipboardSyncing === "pull" ? t.syncingClipboard : t.pullDeviceClipboard}
            disabled={!serial || clipboardSyncing !== null}
            onClick={() => void handlePullClipboard()}
          >
            {clipboardSyncing === "pull" ? (
              <Loader2 size={12} strokeWidth={1.6} className="spin-icon" aria-hidden="true" />
            ) : (
              <ClipboardCopy size={12} strokeWidth={1.6} aria-hidden="true" />
            )}
          </button>
          <button
            type="button"
            className="icon-btn"
            style={{ width: 22, height: 22 }}
            title={clipboardSyncing === "push" ? t.syncingClipboard : t.pushDeviceClipboard}
            aria-label={clipboardSyncing === "push" ? t.syncingClipboard : t.pushDeviceClipboard}
            disabled={!serial || clipboardSyncing !== null}
            onClick={() => void handlePushClipboard()}
          >
            {clipboardSyncing === "push" ? (
              <Loader2 size={12} strokeWidth={1.6} className="spin-icon" aria-hidden="true" />
            ) : (
              <ClipboardPaste size={12} strokeWidth={1.6} aria-hidden="true" />
            )}
          </button>
          <button
            type="button"
            className="icon-btn"
            style={{ width: 22, height: 22 }}
            title={t.iosMirrorCopyFrameTip}
            aria-label={t.iosMirrorCopyFrameTip}
            disabled={!hasFrame}
            onClick={() => void handleCopyFrame()}
          >
            <Copy size={12} strokeWidth={1.6} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="icon-btn"
            style={{ width: 22, height: 22 }}
            title={t.iosMirrorSaveFrameTip}
            aria-label={t.iosMirrorSaveFrameTip}
            disabled={!hasFrame}
            onClick={() => void handleSaveFrame()}
          >
            <Download size={12} strokeWidth={1.6} aria-hidden="true" />
          </button>
        </div>
      </header>

      <main className="ios-mirror-stage">
        <canvas
          ref={canvasRef}
          className={`ios-mirror-canvas ${hasFrame && !hevcUnsupported ? "is-visible" : ""}`}
        />

        {hevcUnsupported ? (
          <div className="ios-mirror-overlay-card">
            <AlertTriangle size={24} strokeWidth={1.6} className="ios-mirror-warn-icon" aria-hidden="true" />
            <div className="ios-mirror-overlay-title">{t.iosMirrorHevcUnsupportedTitle}</div>
            <div className="ios-mirror-overlay-desc">
              {IS_LINUX
                ? t.iosMirrorHevcUnsupportedDescLinux
                : IS_MAC
                  ? t.iosMirrorHevcUnsupportedDescMac
                  : t.iosMirrorHevcUnsupportedDesc}
            </div>
          </div>
        ) : !hasFrame && streamState === "connecting" ? (
          <div className="ios-mirror-overlay-card">
            <Loader2 size={20} strokeWidth={1.6} className="spin-icon" aria-hidden="true" />
            <div className="ios-mirror-overlay-desc">{t.iosMirrorConnecting}</div>
          </div>
        ) : !hasFrame && streamState === "streaming" ? (
          <div className="ios-mirror-overlay-card">
            <Loader2 size={20} strokeWidth={1.6} className="spin-icon" aria-hidden="true" />
            <div className="ios-mirror-overlay-desc">{t.iosMirrorWaitingFrame}</div>
          </div>
        ) : !hasFrame && (streamState === "disconnected" || streamState === "error") ? (
          <div className="ios-mirror-overlay-card">
            <AlertTriangle size={22} strokeWidth={1.6} className="ios-mirror-warn-icon" aria-hidden="true" />
            <div className="ios-mirror-overlay-title">{t.iosMirrorDisconnected}</div>
            {errorMsg && <div className="ios-mirror-overlay-desc mono">{errorMsg}</div>}
            <div style={{ display: "flex", gap: 6, marginTop: 4 }}>
              <button
                type="button"
                className="ij-btn primary"
                disabled={reconnecting || !serial}
                onClick={() => void handleReconnect()}
              >
                <RotateCw size={12} strokeWidth={1.6} className={reconnecting ? "spin-icon" : ""} aria-hidden="true" />
                <span>{t.iosMirrorReconnectBtn}</span>
              </button>
              {errorMsg && (
                <button
                  type="button"
                  className="ij-btn"
                  onClick={() => {
                    void copyText(errorMsg).then(() => showToast(t.copiedBtn));
                  }}
                >
                  <Copy size={12} strokeWidth={1.6} aria-hidden="true" />
                  <span>{t.iosMirrorCopyErrorBtn}</span>
                </button>
              )}
            </div>
          </div>
        ) : streamState === "disconnected" || streamState === "error" ? (
          <div className="ios-mirror-status-banner">
            <AlertTriangle size={13} strokeWidth={1.6} aria-hidden="true" />
            <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>
              {streamState === "disconnected"
                ? t.iosMirrorDisconnected
                : errorMsg || t.iosMirrorDisconnected}
            </span>
            <button
              type="button"
              className="ij-btn"
              style={{ height: 22, fontSize: 11, padding: "0 8px" }}
              disabled={reconnecting || !serial}
              onClick={() => void handleReconnect()}
            >
              {t.iosMirrorReconnectBtn}
            </button>
          </div>
        ) : null}
      </main>

      {toast && (
        <div className="tw-toast ios-mirror-toast" role="status">
          {toast}
        </div>
      )}
    </div>
  );
}
