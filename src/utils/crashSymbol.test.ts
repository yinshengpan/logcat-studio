import { describe, expect, it } from "vitest";
import { extractCrashSymbol, parseDiagnosticQuery, tokenizeJavaLine } from "./crashSymbol";

describe("extractCrashSymbol", () => {
  it("extracts ClassNotFoundException and ART didn't find class messages", () => {
    const msg =
      'java.lang.ClassNotFoundException: Didn\'t find class "com.demo.FooBar" on path: DexPathList';
    expect(extractCrashSymbol(msg)).toMatchObject({ className: "com.demo.FooBar" });

    const defErr = "java.lang.NoClassDefFoundError: Failed resolution of: Lcom/demo/MyHelper;";
    expect(extractCrashSymbol(defErr)).toMatchObject({ className: "com.demo.MyHelper" });

    // 类名以 L 开头且无引号/无描述符时不应截掉首字母 L
    expect(extractCrashSymbol("java.lang.ClassNotFoundException: com.demo.LegacyHelper")).toMatchObject({
      className: "com.demo.LegacyHelper",
    });
    expect(
      extractCrashSymbol("java.lang.NoClassDefFoundError: Failed resolution of: Lcom/demo/LegacyHelper;")
    ).toMatchObject({ className: "com.demo.LegacyHelper" });
    expect(
      extractCrashSymbol(
        'java.lang.ClassNotFoundException: Didn\'t find class "LegacyHelper" on path: DexPathList'
      )
    ).toMatchObject({ className: "LegacyHelper" });

    // 英文提示句不应误匹配 "Class"，应回退到首个业务堆栈帧
    const proseFallback = [
      "java.lang.NoClassDefFoundError: Class not found using the boot class loader",
      "\tat android.app.Activity.onCreate(Activity.java:100)",
      "\tat com.demo.app.BootActivity.init(BootActivity.kt:12)",
    ].join("\n");
    expect(extractCrashSymbol(proseFallback)).toEqual({
      className: "com.demo.app.BootActivity",
      memberName: "init",
    });
  });

  it("extracts NoSuchMethodError and NoSuchFieldError with member names", () => {
    const nsm =
      "java.lang.NoSuchMethodError: No virtual method runTask(Ljava/lang/String;)V in class Lcom/demo/Worker;";
    expect(extractCrashSymbol(nsm)).toMatchObject({
      className: "com.demo.Worker",
      memberName: "runTask",
    });

    // ART reflection NoSuchMethodException format: class.method [arg types]
    const nsmReflect =
      "java.lang.NoSuchMethodException: com.demo.Foo.bar [class java.lang.String]";
    expect(extractCrashSymbol(nsmReflect)).toMatchObject({
      className: "com.demo.Foo",
      memberName: "bar",
    });

    const nsf =
      "java.lang.NoSuchFieldError: No static field INSTANCE of type Lcom/demo/Api; in class Lcom/demo/Api;";
    expect(extractCrashSymbol(nsf)).toMatchObject({
      className: "com.demo.Api",
      memberName: "INSTANCE",
    });

    // ART reflection NoSuchFieldException format without static/instance or "of type"
    const nsfReflect = "java.lang.NoSuchFieldException: No field mFoo in class Lcom/demo/Bar;";
    expect(extractCrashSymbol(nsfReflect)).toMatchObject({
      className: "com.demo.Bar",
      memberName: "mFoo",
    });
  });

  it("skips framework stack frames and picks the first app frame", () => {
    const stack = [
      "java.lang.NullPointerException: boom",
      "\tat android.os.Handler.handleCallback(Handler.java:938)",
      "\tat java.lang.reflect.Method.invoke(Native Method)",
      "\tat com.demo.ui.MainActivity.loadData(MainActivity.kt:42)",
    ].join("\n");
    expect(extractCrashSymbol(stack)).toEqual({
      className: "com.demo.ui.MainActivity",
      memberName: "loadData",
    });
  });
});

describe("parseDiagnosticQuery", () => {
  it("handles class, hash member, method call, and JVM descriptor formats", () => {
    expect(parseDiagnosticQuery("com.demo.Foo")).toEqual({ className: "com.demo.Foo" });
    expect(parseDiagnosticQuery("com.demo.Foo#bar")).toEqual({
      className: "com.demo.Foo",
      memberName: "bar",
    });
    expect(parseDiagnosticQuery("com.demo.Foo.bar(int, String)")).toEqual({
      className: "com.demo.Foo",
      memberName: "bar",
    });
    expect(parseDiagnosticQuery("Lcom/demo/Foo;")).toEqual({ className: "com.demo.Foo" });
    expect(parseDiagnosticQuery("   ")).toBeNull();
  });
});

describe("tokenizeJavaLine", () => {
  it("classifies keywords, annotations, types, strings, and comments", () => {
    const tokens = tokenizeJavaLine('@Keep public String name = "ok"; // note');
    expect(tokens.some((t) => t.kind === "ann" && t.text === "@Keep")).toBe(true);
    expect(tokens.some((t) => t.kind === "kw" && t.text === "public")).toBe(true);
    expect(tokens.some((t) => t.kind === "type" && t.text === "String")).toBe(true);
    expect(tokens.some((t) => t.kind === "str" && t.text === '"ok"')).toBe(true);
    expect(tokens.some((t) => t.kind === "comment" && t.text === "// note")).toBe(true);
  });
});
