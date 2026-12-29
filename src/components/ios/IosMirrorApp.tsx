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
  Maximize2,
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
  onIosMirrorFrame,
  onIosMirrorStatus,
  openDeviceScreenMirror,
  resizeCurrentWindowLogical,
  saveBase64Png,
  setCurrentWindowAlwaysOnTop,
  type IosMirrorFrameEvent,
} from "../../api/tauri";
import { useToolWindowEnv } from "../../hooks/useToolWindowEnv";
import { copyText } from "../../utils/clipboard";
import { formatBackendError } from "../../utils/errorMessages";
import { GlobalTooltip } from "../GlobalTooltip";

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
function parseMirrorParams(): { serial: string; label: string } {
  const params = new URLSearchParams(window.location.search);
  const serial = params.get("serial") ?? "";
  const label = params.get("label") ?? (serial || "iOS Device");
  return { serial, label };
}

/** Windows / Linux 独立 iOS 只读投屏预览窗口根组件。 */
export default function IosMirrorApp() {
  const [{ serial, label }] = useState(parseMirrorParams);
  const closeSelf = useCallback(async () => {
    if (serial) {
      await closeDeviceScreenMirror(serial).catch(() => {});
    }
    window.close();
  }, [serial]);

  const { t, toast, showToast } = useToolWindowEnv({
    getWindowTitle: (msg) => `${label} — ${msg.iosMirrorBtnTitle}`,
    onCloseWindow: closeSelf,
  });

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const decoderRef = useRef<VideoDecoder | null>(null);
  const configKeyRef = useRef<string>("");
  const waitingKeyframeRef = useRef(true);
  const unsupportedRef = useRef(false);
  const lastFrameSeqRef = useRef(0);
  const lastKfReqAtRef = useRef(0);
  const fpsCountRef = useRef(0);
  const lastFpsAtRef = useRef(0);
  const tRef = useRef(t);
  tRef.current = t;

  const [streamState, setStreamState] = useState<"connecting" | "streaming" | "disconnected" | "error">("connecting");
  const streamStateRef = useRef(streamState);
  streamStateRef.current = streamState;
  const [errorMsg, setErrorMsg] = useState<string>("");
  const [hasFrame, setHasFrame] = useState(false);
  const [dimensions, setDimensions] = useState<{ width: number; height: number } | null>(null);
  const [fps, setFps] = useState(0);
  const [hevcUnsupported, setHevcUnsupported] = useState(false);
  const [alwaysOnTop, setAlwaysOnTop] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [clipboardSyncing, setClipboardSyncing] = useState<"pull" | "push" | null>(null);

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
        return null;
      }
      const key = `${frame.paramGen}:${frame.codec}:${frame.width}x${frame.height}`;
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
          codedWidth: frame.width,
          codedHeight: frame.height,
          description,
          hardwareAcceleration: "prefer-hardware",
          optimizeForLatency: true,
        },
        {
          codec: frame.codec,
          codedWidth: frame.width,
          codedHeight: frame.height,
          description,
          hardwareAcceleration: "no-preference",
          optimizeForLatency: true,
        },
      ];

      let chosen: VideoDecoderConfig | null = null;
      for (const cfg of candidates) {
        try {
          const support = await VideoDecoder.isConfigSupported(cfg);
          if (support.supported) {
            chosen = cfg;
            break;
          }
        } catch {
          // 继续尝试下一个候选配置
        }
      }
      if (!chosen) {
        unsupportedRef.current = true;
        setHevcUnsupported(true);
        return null;
      }

      const dec = new VideoDecoder({
        output: (videoFrame) => {
          try {
            const canvas = canvasRef.current;
            if (!canvas) return;
            const fw = videoFrame.displayWidth || videoFrame.codedWidth;
            const fh = videoFrame.displayHeight || videoFrame.codedHeight;
            if (fw > 0 && fh > 0 && (canvas.width !== fw || canvas.height !== fh)) {
              canvas.width = fw;
              canvas.height = fh;
              setDimensions({ width: fw, height: fh });
            }
            const ctx = canvas.getContext("2d");
            if (ctx) {
              ctx.drawImage(videoFrame, 0, 0, canvas.width, canvas.height);
            }
            setHasFrame(true);
            // 若解码器此前报错但后续关键帧已成功恢复出图，清除残留错误横幅
            if (streamStateRef.current !== "streaming") {
              setStreamState("streaming");
              setErrorMsg("");
            }
            fpsCountRef.current += 1;
            const now = performance.now();
            if (lastFpsAtRef.current === 0) {
              lastFpsAtRef.current = now;
            } else if (now - lastFpsAtRef.current >= 1000) {
              setFps(Math.round((fpsCountRef.current * 1000) / (now - lastFpsAtRef.current)));
              fpsCountRef.current = 0;
              lastFpsAtRef.current = now;
            }
          } finally {
            // 务必及时释放 GPU VideoFrame，防止显存池耗尽导致画面冻结
            videoFrame.close();
          }
        },
        error: (err) => {
          setStreamState("error");
          setErrorMsg(err.message || tRef.current.iosMirrorHevcUnsupportedDesc);
          disposeDecoder();
        },
      });
      dec.configure(chosen);
      decoderRef.current = dec;
      configKeyRef.current = key;
      waitingKeyframeRef.current = true;
      return dec;
    },
    [disposeDecoder]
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
            const dec = await ensureDecoderConfigured(ev);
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
        setStreamState(ev.state);
        if (ev.message) {
          setErrorMsg(formatBackendError(ev.message, tRef.current));
        } else if (ev.state === "streaming") {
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

  const handleFitAspect = async () => {
    if (!dimensions || dimensions.width <= 0 || dimensions.height <= 0) return;
    const topbarH = 34;
    const maxW = Math.max(300, (window.screen?.availWidth || 1440) - 60);
    const maxH = Math.max(360, (window.screen?.availHeight || 900) - 100 - topbarH);
    const ratio = dimensions.width / dimensions.height;
    let targetH = Math.min(maxH, Math.max(420, window.innerHeight - topbarH));
    let targetW = targetH * ratio;
    if (targetW > maxW) {
      targetW = maxW;
      targetH = targetW / ratio;
    }
    if (targetW < 300) {
      targetW = 300;
      targetH = Math.min(maxH, targetW / ratio);
    }
    try {
      await resizeCurrentWindowLogical(targetW, targetH + topbarH);
    } catch (e) {
      showToast(formatBackendError(e, t));
    }
  };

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

  const handleReconnect = async () => {
    if (!serial || reconnecting) return;
    setReconnecting(true);
    setStreamState("connecting");
    setErrorMsg("");
    disposeDecoder();
    try {
      await openDeviceScreenMirror(serial, label);
      await iosMirrorWindowReady(serial, true);
    } catch (e) {
      setStreamState("error");
      setErrorMsg(formatBackendError(e, t));
    } finally {
      setReconnecting(false);
    }
  };

  return (
    <div className="ios-mirror-shell">
      <GlobalTooltip />
      <header className="ios-mirror-topbar" data-tauri-drag-region>
        <div className="ios-mirror-title-group" data-tauri-drag-region>
          <MonitorSmartphone size={13} strokeWidth={1.6} aria-hidden="true" />
          <span className="ios-mirror-title" title={label}>
            {label}
          </span>
          <span className="ios-mirror-badge">{t.iosMirrorReadOnlyBadge}</span>
        </div>
        <div className="ios-mirror-meta">
          {dimensions && (
            <span className="mono">
              {dimensions.width}×{dimensions.height}
            </span>
          )}
          {hasFrame && fps > 0 && <span className="mono">{fps} fps</span>}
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
            title={t.iosMirrorFitAspectTip}
            aria-label={t.iosMirrorFitAspectTip}
            disabled={!dimensions}
            onClick={() => void handleFitAspect()}
          >
            <Maximize2 size={12} strokeWidth={1.6} aria-hidden="true" />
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
            <div className="ios-mirror-overlay-desc">{t.iosMirrorHevcUnsupportedDesc}</div>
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

      {toast && <div className="tw-toast">{toast}</div>}
    </div>
  );
}
