import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;

/**
 * 极简 Android 剪贴板桥接入口（通过 `app_process` 以 shell/root 身份运行，免安装 APK）。
 *
 * 全程采用反射调用 Android Framework 隐藏 API，编译不依赖 `android.jar`：
 * - `ClipBridge get`：读取当前活跃用户主剪贴板文本，以 Base64 包装在 `__CLIP_B64_START__...__CLIP_B64_END__` 中输出；
 * - `ClipBridge set`：从 stdin 逐行读取 UTF-8 文本的 Base64，遇 `__CLIP_STDIN_END__` 结束并写入剪贴板，成功后输出 `__CLIP_SET_OK__`。
 */
public final class ClipBridge {
    private static final String SHELL_PACKAGE = "com.android.shell";
    private static final String ROOT_PACKAGE = "root";
    private static final String STDIN_END_MARKER = "__CLIP_STDIN_END__";
    private static final int MAX_STDIN_BYTES = 2 * 1024 * 1024;

    public static void main(String[] args) {
        if (args == null || args.length < 1) {
            System.err.println("__CLIP_ERR__:Missing mode (expected get or set)");
            System.exit(2);
            return;
        }
        try {
            exemptHiddenApisIfPossible();
            prepareLooperIfPossible();
            int uid = getMyUid();
            int userId = getCurrentUserId();
            Object clipboard = getClipboardService();
            String mode = args[0];
            if ("get".equals(mode)) {
                handleGet(clipboard, uid, userId);
                System.exit(0);
            } else if ("set".equals(mode)) {
                handleSet(clipboard, uid, userId);
                System.exit(0);
            } else {
                System.err.println("__CLIP_ERR__:Unknown mode: " + mode);
                System.exit(2);
            }
        } catch (Throwable t) {
            Throwable cause = unwrap(t);
            String name = cause.getClass().getSimpleName();
            String msg = cause.getMessage();
            System.err.println("__CLIP_ERR__:" + name + (msg != null ? ": " + msg : ""));
            System.exit(1);
        }
    }

    private static void exemptHiddenApisIfPossible() {
        try {
            Class<?> vmRuntimeClass = Class.forName("dalvik.system.VMRuntime");
            Method getRuntime = vmRuntimeClass.getDeclaredMethod("getRuntime");
            Object runtime = getRuntime.invoke(null);
            Method setExemptions = vmRuntimeClass.getDeclaredMethod("setHiddenApiExemptions", String[].class);
            setExemptions.invoke(runtime, (Object) new String[]{"L"});
        } catch (Throwable ignored) {
            // 部分平台或低版本无该接口，安全忽略
        }
    }

    private static void prepareLooperIfPossible() {
        try {
            Class<?> looperClass = Class.forName("android.os.Looper");
            Method prepare = looperClass.getDeclaredMethod("prepareMainLooper");
            prepare.invoke(null);
        } catch (Throwable ignored) {
            // 部分 ROM 不要求或已初始化 Looper，安全忽略
        }
    }

    private static int getMyUid() {
        try {
            Class<?> processClass = Class.forName("android.os.Process");
            Method myUid = processClass.getMethod("myUid");
            return ((Integer) myUid.invoke(null)).intValue();
        } catch (Throwable ignored) {
            return 2000;
        }
    }

    private static int getCurrentUserId() {
        try {
            Class<?> amClass = Class.forName("android.app.ActivityManager");
            Method getCurrentUser = amClass.getMethod("getCurrentUser");
            return ((Integer) getCurrentUser.invoke(null)).intValue();
        } catch (Throwable ignored) {
            return 0;
        }
    }

    private static String[] candidateCallingPackages(int uid) {
        if (uid == 0) {
            return new String[]{ROOT_PACKAGE, null};
        }
        return new String[]{SHELL_PACKAGE};
    }

    private static Object getClipboardService() throws Exception {
        Class<?> smClass = Class.forName("android.os.ServiceManager");
        Method getService = smClass.getDeclaredMethod("getService", String.class);
        Object binder = getService.invoke(null, "clipboard");
        if (binder == null) {
            throw new IllegalStateException("Clipboard service unavailable");
        }
        Class<?> iBinderClass = Class.forName("android.os.IBinder");
        Class<?> stubClass = Class.forName("android.content.IClipboard$Stub");
        Method asInterface = stubClass.getDeclaredMethod("asInterface", iBinderClass);
        Object clipboard = asInterface.invoke(null, binder);
        if (clipboard == null) {
            throw new IllegalStateException("Failed to obtain IClipboard proxy");
        }
        return clipboard;
    }

    private static void handleGet(Object clipboard, int uid, int userId) throws Exception {
        Object clipData = invokeGetPrimaryClip(clipboard, uid, userId);
        String text = extractClipText(clipData);
        String encoded = "";
        if (text != null && !text.isEmpty()) {
            byte[] utf8 = text.getBytes("UTF-8");
            encoded = encodeBase64NoWrap(utf8);
        }
        System.out.print("__CLIP_B64_START__" + encoded + "__CLIP_B64_END__\n");
        System.out.flush();
    }

    private static void handleSet(Object clipboard, int uid, int userId) throws Exception {
        String b64 = readStdinAsciiTrimmed();
        byte[] utf8 = b64.isEmpty() ? new byte[0] : decodeBase64(b64);
        String text = new String(utf8, "UTF-8");

        Class<?> clipDataClass = Class.forName("android.content.ClipData");
        Method newPlainText = clipDataClass.getMethod("newPlainText", CharSequence.class, CharSequence.class);
        Object clipData = newPlainText.invoke(null, "logcat-studio", text);

        invokeSetPrimaryClip(clipboard, clipDataClass, clipData, uid, userId);
        System.out.print("__CLIP_SET_OK__\n");
        System.out.flush();
    }

    private static Object invokeGetPrimaryClip(Object clipboard, int uid, int userId) throws Exception {
        String[] pkgs = candidateCallingPackages(uid);
        Throwable lastErr = null;
        for (int p = 0; p < pkgs.length; p++) {
            String callingPkg = pkgs[p];
            boolean hasMorePkgs = p + 1 < pkgs.length;
            for (Method m : clipboard.getClass().getMethods()) {
                if (!"getPrimaryClip".equals(m.getName())) {
                    continue;
                }
                Class<?>[] types = m.getParameterTypes();
                Object[] invokeArgs = buildCallerArgs(types, 0, false, callingPkg, userId, uid);
                if (invokeArgs == null) {
                    continue;
                }
                try {
                    m.setAccessible(true);
                    return m.invoke(clipboard, invokeArgs);
                } catch (Throwable t) {
                    lastErr = unwrap(t);
                    if (lastErr instanceof SecurityException) {
                        if (hasMorePkgs) {
                            break;
                        }
                        throw (SecurityException) lastErr;
                    }
                }
            }
        }
        if (lastErr instanceof Exception) {
            throw (Exception) lastErr;
        }
        throw new NoSuchMethodException("No compatible IClipboard.getPrimaryClip method found");
    }

    private static void invokeSetPrimaryClip(
        Object clipboard,
        Class<?> clipDataClass,
        Object clipData,
        int uid,
        int userId
    ) throws Exception {
        String[] pkgs = candidateCallingPackages(uid);
        Throwable lastErr = null;
        for (int p = 0; p < pkgs.length; p++) {
            String callingPkg = pkgs[p];
            boolean hasMorePkgs = p + 1 < pkgs.length;
            for (Method m : clipboard.getClass().getMethods()) {
                if (!"setPrimaryClip".equals(m.getName())) {
                    continue;
                }
                Class<?>[] types = m.getParameterTypes();
                if (types.length < 2 || !types[0].isAssignableFrom(clipDataClass)) {
                    continue;
                }
                Object[] invokeArgs = buildCallerArgs(types, 1, true, callingPkg, userId, uid);
                if (invokeArgs == null) {
                    continue;
                }
                invokeArgs[0] = clipData;
                try {
                    m.setAccessible(true);
                    m.invoke(clipboard, invokeArgs);
                    return;
                } catch (Throwable t) {
                    lastErr = unwrap(t);
                    if (lastErr instanceof SecurityException) {
                        if (hasMorePkgs) {
                            break;
                        }
                        throw (SecurityException) lastErr;
                    }
                }
            }
        }
        if (lastErr instanceof Exception) {
            throw (Exception) lastErr;
        }
        throw new NoSuchMethodException("No compatible IClipboard.setPrimaryClip method found");
    }

    private static Object tryBuildAttributionSource(int uid, String callingPkg) {
        try {
            Class<?> builderClass = Class.forName("android.content.AttributionSource$Builder");
            Object builder = builderClass.getConstructor(int.class).newInstance(Integer.valueOf(uid));
            if (callingPkg != null) {
                builderClass.getMethod("setPackageName", String.class).invoke(builder, callingPkg);
            }
            return builderClass.getMethod("build").invoke(builder);
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static Object[] buildCallerArgs(
        Class<?>[] types,
        int startIdx,
        boolean defaultBool,
        String callingPkg,
        int currentUserId,
        int uid
    ) {
        Object[] args = new Object[types.length];
        boolean pkgAssigned = false;
        boolean userIdAssigned = false;
        for (int i = startIdx; i < types.length; i++) {
            Class<?> t = types[i];
            if (t == String.class) {
                if (!pkgAssigned) {
                    args[i] = callingPkg;
                    pkgAssigned = true;
                } else {
                    args[i] = null;
                }
            } else if (t == int.class || t == Integer.class) {
                // 第 1 个 int 为 userId（兼容 HSUM/多用户），后续 int 为 deviceId（默认 0）
                if (!userIdAssigned) {
                    args[i] = Integer.valueOf(currentUserId);
                    userIdAssigned = true;
                } else {
                    args[i] = Integer.valueOf(0);
                }
            } else if (t == boolean.class || t == Boolean.class) {
                args[i] = Boolean.valueOf(defaultBool);
            } else if ("android.content.AttributionSource".equals(t.getName())) {
                Object attr = tryBuildAttributionSource(uid, callingPkg);
                if (attr == null) {
                    return null;
                }
                args[i] = attr;
            } else {
                return null;
            }
        }
        return args;
    }

    private static String extractClipText(Object clipData) throws Exception {
        if (clipData == null) {
            return "";
        }
        Method getItemCount = clipData.getClass().getMethod("getItemCount");
        int count = ((Integer) getItemCount.invoke(clipData)).intValue();
        if (count <= 0) {
            return "";
        }
        Method getItemAt = clipData.getClass().getMethod("getItemAt", int.class);
        Object item = getItemAt.invoke(clipData, Integer.valueOf(0));
        if (item == null) {
            return "";
        }
        Object text = item.getClass().getMethod("getText").invoke(item);
        if (text != null) {
            return text.toString();
        }
        Object html = item.getClass().getMethod("getHtmlText").invoke(item);
        if (html != null) {
            return html.toString();
        }
        Object uri = item.getClass().getMethod("getUri").invoke(item);
        if (uri != null) {
            return uri.toString();
        }
        return "";
    }

    private static String encodeBase64NoWrap(byte[] data) throws Exception {
        Class<?> b64Class = Class.forName("android.util.Base64");
        Method encodeToString = b64Class.getMethod("encodeToString", byte[].class, int.class);
        // Base64.NO_WRAP == 2
        return (String) encodeToString.invoke(null, data, Integer.valueOf(2));
    }

    private static byte[] decodeBase64(String b64) throws Exception {
        Class<?> b64Class = Class.forName("android.util.Base64");
        Method decode = b64Class.getMethod("decode", String.class, int.class);
        // Base64.DEFAULT == 0
        return (byte[]) decode.invoke(null, b64, Integer.valueOf(0));
    }

    private static String readStdinAsciiTrimmed() throws Exception {
        BufferedReader reader = new BufferedReader(new InputStreamReader(System.in, "UTF-8"));
        StringBuilder sb = new StringBuilder();
        int totalBytes = 0;
        String line;
        while ((line = reader.readLine()) != null) {
            String trimmed = line.trim();
            if (STDIN_END_MARKER.equals(trimmed)) {
                break;
            }
            totalBytes += line.length() + 1;
            if (totalBytes > MAX_STDIN_BYTES) {
                throw new IllegalArgumentException("Clipboard payload exceeds limit");
            }
            for (int i = 0; i < trimmed.length(); i++) {
                char ch = trimmed.charAt(i);
                if (!Character.isWhitespace(ch)) {
                    sb.append(ch);
                }
            }
        }
        return sb.toString();
    }

    private static Throwable unwrap(Throwable t) {
        Throwable cur = t;
        while (cur instanceof InvocationTargetException && cur.getCause() != null) {
            cur = cur.getCause();
        }
        return cur;
    }
}
