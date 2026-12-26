/**
 * @file 应用内强类型 CustomEvent 事件总线
 * 统一收敛窗格与全局快捷键/设备状态联动事件，消除散落的字符串事件名与 `as CustomEvent` 强制断言。
 */

/** 应用内事件名与载荷契约映射表 */
export interface AppEventPayloads {
  /** 聚焦并全选指定窗格的页内查找输入框（载荷为 `paneId`） */
  "logcat-focus-find": string;
  /** 聚焦并全选指定窗格的顶部查询输入框（载荷为 `paneId`） */
  "logcat-focus-query": string;
  /** 触发指定窗格执行清屏操作（载荷为 `paneId`） */
  "logcat-clear-pane": string;
  /** 某窗格重启设备流后通知同流兄弟窗格同步复位水位线 */
  "logcat-stream-restarted": { streamKey: string; sourcePaneId: string };
  /** ADB 路径切换引起后端全量流重启后通知所有窗格复位 */
  "logcat-adb-restarted": undefined;
  /** 某窗格清空设备日志缓冲后通知同流兄弟窗格推进 `minEntryId` */
  "logcat-stream-cleared": { streamKey: string; sourcePaneId: string; nextId: number };
}

export type AppEventName = keyof AppEventPayloads;

/** 派发一条强类型应用内事件 */
export function emitAppEvent<K extends AppEventName>(
  name: K,
  ...args: AppEventPayloads[K] extends undefined ? [] : [detail: AppEventPayloads[K]]
): void {
  const detail = args[0];
  window.dispatchEvent(
    detail === undefined ? new CustomEvent(name) : new CustomEvent(name, { detail })
  );
}

/** 订阅指定应用内事件并返回取消监听函数 */
export function onAppEvent<K extends AppEventName>(
  name: K,
  handler: (detail: AppEventPayloads[K]) => void
): () => void {
  const listener = (ev: Event) => {
    handler((ev as CustomEvent<AppEventPayloads[K]>).detail);
  };
  window.addEventListener(name, listener);
  return () => window.removeEventListener(name, listener);
}
