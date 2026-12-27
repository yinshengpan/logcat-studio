/**
 * @file 崩溃异常符号提取、诊断查询解析与轻量 Java 语法着色纯函数模块。
 */

/** 从异常消息或堆栈中提取到的待诊断符号。 */
export interface ExtractedCrashSymbol {
  /** 全限定类名（点号分隔，如 `com.example.MainActivity`） */
  className: string;
  /** 目标方法或字段名（如 `onCreate`、`<init>`，未识别时省略） */
  memberName?: string;
  /** 命中的原始异常摘要短文本 */
  summary?: string;
}

const FRAMEWORK_PREFIXES = [
  "java.",
  "javax.",
  "android.",
  "androidx.",
  "dalvik.",
  "sun.",
  "kotlin.",
  "kotlinx.",
  "com.android.internal.",
  "libcore.",
];

const CLASS_NOT_FOUND_RE =
  /(?:ClassNotFoundException|NoClassDefFoundError):\s*(?:Didn't find class "([^"]+)" on path|Failed resolution of:\s*(L[A-Za-z0-9_$/]+;|[A-Za-z_][A-Za-z0-9_$]*(?:[./][A-Za-z0-9_$]+)+)|(L[A-Za-z0-9_$/]+;|[A-Za-z_][A-Za-z0-9_$]*(?:[./][A-Za-z0-9_$]+)+))/;
const NO_SUCH_METHOD_RE =
  /NoSuchMethod(?:Error|Exception):\s*(?:No (?:virtual|direct|static|interface|super) method\s+([A-Za-z0-9_$<>]+)\([^)]*\).*?in class\s+L([A-Za-z0-9_/$]+);|([A-Za-z0-9_$.]+)\.([A-Za-z0-9_$<>]+)(?:\(|\s+\[))/;
const NO_SUCH_FIELD_RE =
  /NoSuchField(?:Error|Exception):\s*(?:No (?:(?:instance|static)\s+)?field\s+([A-Za-z0-9_$]+)(?:\s+of type\s+[^\s]+)?\s+in class\s+L([A-Za-z0-9_/$]+);|([A-Za-z0-9_$.]+)\.([A-Za-z0-9_$]+))/;
const ABSTRACT_METHOD_RE =
  /AbstractMethodError:\s*abstract method\s+"[^"]*\s+L?([A-Za-z0-9_$/.;]+)\.([A-Za-z0-9_$<>]+)\(/;
const STACK_FRAME_RE = /^\s*at\s+([A-Za-z0-9_$.]+)\.([A-Za-z0-9_$<>]+)\(/gm;

function normalizeClassName(raw: string): string {
  let s = raw.trim();
  if (s.startsWith("L") && s.endsWith(";")) {
    s = s.slice(1, -1);
  }
  return s.replace(/\//g, ".").replace(/;+$/, "");
}

function isFrameworkClass(fqcn: string): boolean {
  return FRAMEWORK_PREFIXES.some((p) => fqcn.startsWith(p));
}

/**
 * 从日志/异常堆栈文本中优先提取缺失类/方法/字段符号，其次回退首个非框架业务堆栈帧。
 */
export function extractCrashSymbol(text: string): ExtractedCrashSymbol | null {
  if (!text || !text.trim()) return null;

  const cnf = text.match(CLASS_NOT_FOUND_RE);
  if (cnf) {
    const raw = cnf[1] || cnf[2] || cnf[3];
    if (raw) {
      return {
        className: normalizeClassName(raw),
        summary: cnf[0].trim().slice(0, 140),
      };
    }
  }

  const nsm = text.match(NO_SUCH_METHOD_RE);
  if (nsm) {
    if (nsm[1] && nsm[2]) {
      return {
        className: normalizeClassName(nsm[2]),
        memberName: nsm[1],
        summary: nsm[0].trim().slice(0, 140),
      };
    }
    if (nsm[3] && nsm[4]) {
      return {
        className: normalizeClassName(nsm[3]),
        memberName: nsm[4],
        summary: nsm[0].trim().slice(0, 140),
      };
    }
  }

  const nsf = text.match(NO_SUCH_FIELD_RE);
  if (nsf) {
    if (nsf[1] && nsf[2]) {
      return {
        className: normalizeClassName(nsf[2]),
        memberName: nsf[1],
        summary: nsf[0].trim().slice(0, 140),
      };
    }
    if (nsf[3] && nsf[4]) {
      return {
        className: normalizeClassName(nsf[3]),
        memberName: nsf[4],
        summary: nsf[0].trim().slice(0, 140),
      };
    }
  }

  const ame = text.match(ABSTRACT_METHOD_RE);
  if (ame && ame[1] && ame[2]) {
    return {
      className: normalizeClassName(ame[1]),
      memberName: ame[2],
      summary: ame[0].trim().slice(0, 140),
    };
  }

  STACK_FRAME_RE.lastIndex = 0;
  let firstAny: ExtractedCrashSymbol | null = null;
  let m: RegExpExecArray | null;
  while ((m = STACK_FRAME_RE.exec(text)) !== null) {
    const cls = normalizeClassName(m[1]);
    const member = m[2];
    if (!firstAny) {
      firstAny = { className: cls, memberName: member };
    }
    if (!isFrameworkClass(cls)) {
      return { className: cls, memberName: member };
    }
  }

  return firstAny;
}

/**
 * 解析诊断输入框文本，兼容 `com.foo.Bar`、`com.foo.Bar#baz`、`com.foo.Bar.baz()` 与 `Lcom/foo/Bar;`。
 */
export function parseDiagnosticQuery(input: string): {
  className: string;
  memberName?: string;
} | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  // 兼容显式 Class#member 格式
  const hashIdx = trimmed.indexOf("#");
  if (hashIdx > 0) {
    const cls = normalizeClassName(trimmed.slice(0, hashIdx));
    const mem = trimmed
      .slice(hashIdx + 1)
      .replace(/\(.*$/, "")
      .trim();
    if (!cls) return null;
    return mem ? { className: cls, memberName: mem } : { className: cls };
  }

  // 兼容 Class.method(...) 格式
  const parenIdx = trimmed.indexOf("(");
  const withoutArgs = parenIdx > 0 ? trimmed.slice(0, parenIdx).trim() : trimmed;
  if (parenIdx > 0) {
    const dotIdx = withoutArgs.lastIndexOf(".");
    if (dotIdx > 0) {
      const cls = normalizeClassName(withoutArgs.slice(0, dotIdx));
      const mem = withoutArgs.slice(dotIdx + 1).trim();
      if (cls && mem) {
        return { className: cls, memberName: mem };
      }
    }
  }

  const cls = normalizeClassName(withoutArgs);
  return cls ? { className: cls } : null;
}

/** Java 源码高亮词法片段类型（复用 `tokens.css` 语义高亮变量） */
export type JavaTokenKind = "plain" | "kw" | "str" | "comment" | "num" | "ann" | "type";

export interface JavaToken {
  kind: JavaTokenKind;
  text: string;
}

const JAVA_KEYWORDS = new Set([
  "abstract",
  "assert",
  "boolean",
  "break",
  "byte",
  "case",
  "catch",
  "char",
  "class",
  "const",
  "continue",
  "default",
  "do",
  "double",
  "else",
  "enum",
  "extends",
  "final",
  "finally",
  "float",
  "for",
  "if",
  "implements",
  "import",
  "instanceof",
  "int",
  "interface",
  "long",
  "native",
  "new",
  "null",
  "package",
  "private",
  "protected",
  "public",
  "return",
  "short",
  "static",
  "super",
  "switch",
  "synchronized",
  "this",
  "throw",
  "throws",
  "transient",
  "try",
  "true",
  "false",
  "void",
  "volatile",
  "while",
]);

const JAVA_LINE_TOKEN_RE =
  /(\/\/.*$|\/\*.*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|@[A-Za-z_]\w*|\b\d+(?:\.\d+)?[lLfFdD]?\b|\b[A-Za-z_$][\w$]*\b)/g;

/**
 * 对单行 Java 反编译/存根代码做轻量词法切分，供界面快速语义着色。
 */
export function tokenizeJavaLine(line: string): JavaToken[] {
  const out: JavaToken[] = [];
  let last = 0;
  JAVA_LINE_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = JAVA_LINE_TOKEN_RE.exec(line)) !== null) {
    if (m.index > last) {
      out.push({ kind: "plain", text: line.slice(last, m.index) });
    }
    const tok = m[0];
    let kind: JavaTokenKind = "plain";
    if (tok.startsWith("//") || tok.startsWith("/*")) {
      kind = "comment";
    } else if (tok.startsWith('"') || tok.startsWith("'")) {
      kind = "str";
    } else if (tok.startsWith("@")) {
      kind = "ann";
    } else if (/^\d/.test(tok)) {
      kind = "num";
    } else if (JAVA_KEYWORDS.has(tok)) {
      kind = "kw";
    } else if (/^[A-Z]/.test(tok)) {
      kind = "type";
    }
    out.push({ kind, text: tok });
    last = m.index + tok.length;
  }
  if (last < line.length) {
    out.push({ kind: "plain", text: line.slice(last) });
  }
  return out;
}
