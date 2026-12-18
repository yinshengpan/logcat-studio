export type LogLevel = "VERBOSE" | "DEBUG" | "INFO" | "WARN" | "ERROR" | "ASSERT";

export type EntryType = "log" | "process_started" | "process_ended" | "system_notice";

export interface LogEntry {
  id: number;
  entryType: EntryType;
  timestampSec: number;
  timestampNanos: number;
  pid: number;
  tid: number;
  uid?: number | null;
  level: LogLevel;
  tag: string;
  packageName: string;
  processName: string;
  message: string;
  isCrash: boolean;
  isStacktrace: boolean;
  lineCount: number;
}

export interface DeviceInfo {
  serial: string;
  state: string;
  model: string;
  product: string;
  androidVersion: string;
  apiLevel?: number | null;
  connectionType: string;
  isOfflineFile: boolean;
}

export type PackageAliases = Record<string, string[]>;

export interface DisplayRow {
  entry: LogEntry;
  foldedCount: number;
  foldedLabel?: string | null;
}

export interface MarkerTick {
  filteredIndex: number;
  level: number;
}

export interface QueryEvalResult {
  totalBuffered: number;
  filteredCount: number;
  firstEntryId?: number;
  frontEvicted?: number;
  tailStartIndex?: number;
  tailEntries?: DisplayRow[];
  errorCount: number;
  warnCount: number;
  crashCount: number;
  bufferBytes: number;
  markers: MarkerTick[];
  stacktraceIndices: number[];
  queryError?: string | null;
  queryName?: string | null;
}

export type CrashKind = "java_crash" | "native_crash" | "anr";

export interface CrashSummaryItem {
  filteredIndex: number;
  entryId: number;
  kind: CrashKind;
  timestampSec: number;
  timestampNanos: number;
  pid: number;
  tag: string;
  packageName: string;
  summary: string;
  message: string;
}

export interface AutocompleteSuggestions {
  tags: string[];
  packages: string[];
  processes: string[];
}

export interface FormattingOptions {
  preset: "standard" | "compact" | "custom";
  showTimestamp: boolean;
  timestampFormat: "datetime" | "time";
  showPid: boolean;
  showTid: boolean;
  showTag: boolean;
  tagWidth: number;
  showRepeatedTags: boolean;
  showPackage: boolean;
  packageWidth: number;
  showRepeatedPackages: boolean;
  softWrap: boolean;
}

export const STANDARD_FORMATTING: FormattingOptions = {
  preset: "standard",
  showTimestamp: true,
  timestampFormat: "datetime",
  showPid: true,
  showTid: true,
  showTag: true,
  tagWidth: 23,
  showRepeatedTags: true,
  showPackage: true,
  packageWidth: 26,
  showRepeatedPackages: true,
  softWrap: false,
};

export const COMPACT_FORMATTING: FormattingOptions = {
  preset: "compact",
  showTimestamp: true,
  timestampFormat: "time",
  showPid: false,
  showTid: false,
  showTag: false,
  tagWidth: 23,
  showRepeatedTags: false,
  showPackage: false,
  packageWidth: 32,
  showRepeatedPackages: false,
  softWrap: false,
};

export type ThemeMode = "system" | "dark" | "light";
export type LanguageMode = "auto" | "zh" | "en";

export interface LogLevelColor {
  fg: string;
  badgeBg: string;
  badgeFg: string;
}

export type LogColorScheme = Record<LogLevel, LogLevelColor>;

export interface FilterHistoryItem {
  id: string;
  query: string;
  name?: string;
  starred: boolean;
  lastUsedAt: number;
}

export interface FoldRule {
  id: string;
  kind: "tag" | "message_contains" | "regex";
  pattern: string;
  enabled: boolean;
}

export interface PaneState {
  id: string;
  deviceSerial: string;
  query: string;
  caseSensitive: boolean;
  minEntryId: number;
  isPaused: boolean;
  pausedMaxId?: number | null;
  autoScroll: boolean;
  formatting: FormattingOptions;
  findOpen: boolean;
  findQuery: string;
  findRegex: boolean;
  findCaseSensitive: boolean;
}

export type SplitNode =
  | { type: "leaf"; paneId: string }
  | {
      type: "split";
      id: string;
      direction: "horizontal" | "vertical";
      ratio: number;
      first: SplitNode;
      second: SplitNode;
    };

export interface LogcatTab {
  id: string;
  title: string;
  customTitle?: boolean;
  root: SplitNode;
  activePaneId: string;
}

export interface AppSettings {
  settingsVersion?: number;
  themeMode: ThemeMode;
  language: LanguageMode;
  fontSize: number;
  maxBufferMb: number;
  buffers: string[];
  defaultNewTabQuery: string;
  clearDeviceOnClear: boolean;
  adbPath: string;
  externalEditorCmd: string;
  projectRoot: string;
  mappingPath: string;
  darkColors: LogColorScheme;
  lightColors: LogColorScheme;
}

export const DEFAULT_DARK_COLORS: LogColorScheme = {
  VERBOSE: { fg: "#9DA0A8", badgeBg: "#43454A", badgeFg: "#D0D2D8" },
  DEBUG: { fg: "#6897BB", badgeBg: "#253B56", badgeFg: "#6AA8F5" },
  INFO: { fg: "#6AAB73", badgeBg: "#263B2A", badgeFg: "#6CC078" },
  WARN: { fg: "#E2A83B", badgeBg: "#4A3A19", badgeFg: "#F5BD4F" },
  ERROR: { fg: "#F75464", badgeBg: "#4E2226", badgeFg: "#FF6B78" },
  ASSERT: { fg: "#FF6B68", badgeBg: "#611F24", badgeFg: "#FF8785" },
};

export const DEFAULT_LIGHT_COLORS: LogColorScheme = {
  VERBOSE: { fg: "#5A5D65", badgeBg: "#E6E8EC", badgeFg: "#4E5157" },
  DEBUG: { fg: "#1D5CC2", badgeBg: "#D9E8FC", badgeFg: "#174EA6" },
  INFO: { fg: "#2E7D32", badgeBg: "#D8F0DC", badgeFg: "#1E6B23" },
  WARN: { fg: "#A66A00", badgeBg: "#FCEBC2", badgeFg: "#8A5600" },
  ERROR: { fg: "#CF222E", badgeBg: "#FADADD", badgeFg: "#B81420" },
  ASSERT: { fg: "#A40E26", badgeBg: "#F7C5CA", badgeFg: "#8E0B1F" },
};

export const DEFAULT_SETTINGS: AppSettings = {
  settingsVersion: 3,
  themeMode: "system",
  language: "auto",
  fontSize: 12,
  maxBufferMb: 10,
  buffers: ["main", "system", "crash"],
  defaultNewTabQuery: "",
  clearDeviceOnClear: true,
  adbPath: "",
  externalEditorCmd: "code -g {file}:{line}",
  projectRoot: "",
  mappingPath: "",
  darkColors: DEFAULT_DARK_COLORS,
  lightColors: DEFAULT_LIGHT_COLORS,
};
