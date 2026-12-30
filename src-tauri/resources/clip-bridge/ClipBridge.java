import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;

/**
 * 极简 Android 剪贴板桥接入口（通过 `app_process` 以 shell/root 身份运行，免安装 APK）。
 *
 * 全程采用反射调用 Android Framework 隐藏 API，编译不依赖 `android.jar`：
 * - `ClipBridge get`：读取当前活跃用户主剪贴板；纯文本/HTML/普通链接以 Base64 包装在
 *   `__CLIP_B64_START__...__CLIP_B64_END__` 中输出；图片 URI（`image/*` 或无文本的 `content://`/`file://` URI）
 *   以 JSON 元数据的 Base64 包装在 `__CLIP_IMG_START__...__CLIP_IMG_END__` 中输出；
 * - `ClipBridge set`：从 stdin 逐行读取 UTF-8 文本的 Base64，遇 `__CLIP_STDIN_END__` 结束并写入剪贴板，成功后输出 `__CLIP_SET_OK__`；
 * - `ClipBridge to-png`：从 stdin 读取原始图片字节（上限 20 MiB），经 `BitmapFactory` 解码并按 EXIF 方向校正后，
 *   以 PNG 二进制流输出到 stdout（用于 HEIC/HEIF/AVIF 等桌面端未内置解码器的格式兜底）。
 */
public final class ClipBridge {
    private static final String SHELL_PACKAGE = "com.android.shell";
    private static final String ROOT_PACKAGE = "root";
    private static final String STDIN_END_MARKER = "__CLIP_STDIN_END__";
    private static final int MAX_STDIN_BYTES = 2 * 1024 * 1024;
    private static final int MAX_IMAGE_BYTES = 20 * 1024 * 1024;
    private static final int MAX_IMAGE_DIMENSION = 16384;
    private static final long MAX_IMAGE_PIXELS = 64_000_000L;

    public static void main(String[] args) {
        if (args == null || args.length < 1) {
            System.err.println("__CLIP_ERR__:Missing mode (expected get, set or to-png)");
            System.exit(2);
            return;
        }
        try {
            exemptHiddenApisIfPossible();
            String mode = args[0];
            if ("to-png".equals(mode)) {
                handleToPng();
                System.exit(0);
                return;
            }
            prepareLooperIfPossible();
            int uid = getMyUid();
            int userId = getCurrentUserId();
            Object clipboard = getClipboardService();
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
        ClipPayload payload = inspectClipData(clipData);
        if (payload.isImageRef) {
            String json = "{\"uri\":\"" + escapeJson(payload.uri)
                + "\",\"mime\":\"" + escapeJson(payload.mime)
                + "\",\"userId\":" + userId
                + ",\"explicitImage\":" + (payload.explicitImage ? "true" : "false") + "}";
            String encoded = encodeBase64NoWrap(json.getBytes("UTF-8"));
            System.out.print("__CLIP_IMG_START__" + encoded + "__CLIP_IMG_END__\n");
            System.out.flush();
            return;
        }
        String encoded = "";
        if (payload.text != null && !payload.text.isEmpty()) {
            byte[] utf8 = payload.text.getBytes("UTF-8");
            encoded = encodeBase64NoWrap(utf8);
        }
        System.out.print("__CLIP_B64_START__" + encoded + "__CLIP_B64_END__\n");
        System.out.flush();
    }

    private static void handleToPng() throws Exception {
        byte[] raw = readStdinRawBytes(MAX_IMAGE_BYTES);
        if (raw.length == 0) {
            throw new IllegalArgumentException("Empty image input");
        }
        Class<?> bfClass = Class.forName("android.graphics.BitmapFactory");
        Class<?> optsClass = Class.forName("android.graphics.BitmapFactory$Options");
        Object opts = optsClass.newInstance();
        optsClass.getField("inJustDecodeBounds").setBoolean(opts, true);
        Method decodeByteArray = bfClass.getMethod(
            "decodeByteArray",
            byte[].class,
            int.class,
            int.class,
            optsClass
        );
        decodeByteArray.invoke(null, raw, Integer.valueOf(0), Integer.valueOf(raw.length), opts);
        int outW = optsClass.getField("outWidth").getInt(opts);
        int outH = optsClass.getField("outHeight").getInt(opts);
        if (outW <= 0 || outH <= 0) {
            throw new IllegalArgumentException("Unable to decode image dimensions");
        }
        if (outW > MAX_IMAGE_DIMENSION || outH > MAX_IMAGE_DIMENSION
            || ((long) outW) * ((long) outH) > MAX_IMAGE_PIXELS) {
            throw new IllegalArgumentException("Image dimensions exceed safe limit");
        }

        optsClass.getField("inJustDecodeBounds").setBoolean(opts, false);
        Object bitmap = decodeByteArray.invoke(
            null,
            raw,
            Integer.valueOf(0),
            Integer.valueOf(raw.length),
            opts
        );
        if (bitmap == null) {
            throw new IllegalArgumentException("Failed to decode image bitmap");
        }

        Object oriented = bitmap;
        // Android 9+ BitmapFactory 解码 HEIC/HEIF 时已应用容器内置 irot 旋转，避免再按 EXIF 二次旋转
        if (!isIsoBmffHeader(raw)) {
            try {
                int orientation = readExifOrientation(raw);
                Object transformed = applyExifOrientation(bitmap, orientation);
                if (transformed != null && transformed != bitmap) {
                    oriented = transformed;
                    recycleBitmapQuietly(bitmap);
                }
            } catch (Throwable ignored) {
                // EXIF 读取或旋转失败时回退使用原始方向位图
            }
        }

        try {
            Class<?> bitmapClass = Class.forName("android.graphics.Bitmap");
            Class<?> fmtClass = Class.forName("android.graphics.Bitmap$CompressFormat");
            @SuppressWarnings({"unchecked", "rawtypes"})
            Object pngFormat = Enum.valueOf((Class<Enum>) fmtClass, "PNG");
            Method compress = bitmapClass.getMethod(
                "compress",
                fmtClass,
                int.class,
                java.io.OutputStream.class
            );
            Boolean ok = (Boolean) compress.invoke(oriented, pngFormat, Integer.valueOf(100), System.out);
            if (ok == null || !ok.booleanValue()) {
                throw new IllegalStateException("PNG compression failed");
            }
            System.out.flush();
        } finally {
            recycleBitmapQuietly(oriented);
        }
    }

    private static int readExifOrientation(byte[] raw) throws Exception {
        Class<?> exifClass = Class.forName("android.media.ExifInterface");
        java.lang.reflect.Constructor<?> ctor = exifClass.getConstructor(java.io.InputStream.class);
        Object exif = ctor.newInstance(new java.io.ByteArrayInputStream(raw));
        Method getAttrInt = exifClass.getMethod("getAttributeInt", String.class, int.class);
        return ((Integer) getAttrInt.invoke(exif, "Orientation", Integer.valueOf(1))).intValue();
    }

    private static Object applyExifOrientation(Object bitmap, int orientation) throws Exception {
        // ExifInterface ORIENTATION_* 常量值：2=FLIP_H, 3=180, 4=FLIP_V, 5=TRANSPOSE, 6=90, 7=TRANSVERSE, 8=270
        if (orientation <= 1 || orientation > 8) {
            return bitmap;
        }
        Class<?> matrixClass = Class.forName("android.graphics.Matrix");
        Object matrix = matrixClass.newInstance();
        Method postRotate = matrixClass.getMethod("postRotate", float.class);
        Method postScale = matrixClass.getMethod("postScale", float.class, float.class);
        switch (orientation) {
            case 2:
                postScale.invoke(matrix, Float.valueOf(-1f), Float.valueOf(1f));
                break;
            case 3:
                postRotate.invoke(matrix, Float.valueOf(180f));
                break;
            case 4:
                postRotate.invoke(matrix, Float.valueOf(180f));
                postScale.invoke(matrix, Float.valueOf(-1f), Float.valueOf(1f));
                break;
            case 5:
                postRotate.invoke(matrix, Float.valueOf(90f));
                postScale.invoke(matrix, Float.valueOf(-1f), Float.valueOf(1f));
                break;
            case 6:
                postRotate.invoke(matrix, Float.valueOf(90f));
                break;
            case 7:
                postRotate.invoke(matrix, Float.valueOf(-90f));
                postScale.invoke(matrix, Float.valueOf(-1f), Float.valueOf(1f));
                break;
            case 8:
                postRotate.invoke(matrix, Float.valueOf(-90f));
                break;
            default:
                return bitmap;
        }
        Class<?> bitmapClass = Class.forName("android.graphics.Bitmap");
        int w = ((Integer) bitmapClass.getMethod("getWidth").invoke(bitmap)).intValue();
        int h = ((Integer) bitmapClass.getMethod("getHeight").invoke(bitmap)).intValue();
        Method createBitmap = bitmapClass.getMethod(
            "createBitmap",
            bitmapClass,
            int.class,
            int.class,
            int.class,
            int.class,
            matrixClass,
            boolean.class
        );
        return createBitmap.invoke(
            null,
            bitmap,
            Integer.valueOf(0),
            Integer.valueOf(0),
            Integer.valueOf(w),
            Integer.valueOf(h),
            matrix,
            Boolean.TRUE
        );
    }

    private static void recycleBitmapQuietly(Object bitmap) {
        if (bitmap == null) {
            return;
        }
        try {
            bitmap.getClass().getMethod("recycle").invoke(bitmap);
        } catch (Throwable ignored) {
            // 回收异常不影响输出结果
        }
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

    private static final class ClipPayload {
        final boolean isImageRef;
        final String text;
        final String uri;
        final String mime;
        final boolean explicitImage;

        static ClipPayload text(String value) {
            return new ClipPayload(false, value != null ? value : "", "", "", false);
        }

        static ClipPayload imageRef(String uri, String mime, boolean explicitImage) {
            return new ClipPayload(true, "", uri, mime != null ? mime : "", explicitImage);
        }

        private ClipPayload(
            boolean isImageRef,
            String text,
            String uri,
            String mime,
            boolean explicitImage
        ) {
            this.isImageRef = isImageRef;
            this.text = text;
            this.uri = uri;
            this.mime = mime;
            this.explicitImage = explicitImage;
        }
    }

    private static String findImageMimeType(Object clipData) {
        try {
            Object desc = clipData.getClass().getMethod("getDescription").invoke(clipData);
            if (desc == null) {
                return null;
            }
            int mimeCount = ((Integer) desc.getClass().getMethod("getMimeTypeCount").invoke(desc)).intValue();
            Method getMimeType = desc.getClass().getMethod("getMimeType", int.class);
            for (int i = 0; i < mimeCount; i++) {
                String mime = (String) getMimeType.invoke(desc, Integer.valueOf(i));
                if (mime != null && mime.toLowerCase(java.util.Locale.US).startsWith("image/")) {
                    return mime;
                }
            }
        } catch (Throwable ignored) {
            // 无法读取 ClipDescription 时退回 URI scheme 判定
        }
        return null;
    }

    private static boolean isIsoBmffHeader(byte[] raw) {
        return raw != null
            && raw.length >= 12
            && raw[4] == 'f'
            && raw[5] == 't'
            && raw[6] == 'y'
            && raw[7] == 'p';
    }

    private static boolean isLocalMediaUriScheme(String uriStr) {
        String lower = uriStr.toLowerCase(java.util.Locale.US);
        return lower.startsWith("content://") || lower.startsWith("file://");
    }

    private static ClipPayload inspectClipData(Object clipData) throws Exception {
        if (clipData == null) {
            return ClipPayload.text("");
        }
        Method getItemCount = clipData.getClass().getMethod("getItemCount");
        int count = ((Integer) getItemCount.invoke(clipData)).intValue();
        if (count <= 0) {
            return ClipPayload.text("");
        }
        String imageMime = findImageMimeType(clipData);
        Method getItemAt = clipData.getClass().getMethod("getItemAt", int.class);
        Object item0 = getItemAt.invoke(clipData, Integer.valueOf(0));
        Object textObj = item0 != null ? item0.getClass().getMethod("getText").invoke(item0) : null;
        Object htmlObj = item0 != null ? item0.getClass().getMethod("getHtmlText").invoke(item0) : null;
        Object uriObj = item0 != null ? item0.getClass().getMethod("getUri").invoke(item0) : null;

        if (imageMime != null && uriObj == null) {
            for (int i = 1; i < count; i++) {
                Object extraItem = getItemAt.invoke(clipData, Integer.valueOf(i));
                if (extraItem != null) {
                    Object extraUri = extraItem.getClass().getMethod("getUri").invoke(extraItem);
                    if (extraUri != null) {
                        uriObj = extraUri;
                        break;
                    }
                }
            }
        }

        if (uriObj != null) {
            String uriStr = uriObj.toString();
            if (isLocalMediaUriScheme(uriStr)) {
                if (imageMime != null) {
                    return ClipPayload.imageRef(uriStr, imageMime, true);
                }
                if (textObj == null && htmlObj == null) {
                    return ClipPayload.imageRef(uriStr, "", false);
                }
            }
        }

        if (textObj != null) {
            return ClipPayload.text(textObj.toString());
        }
        if (htmlObj != null) {
            return ClipPayload.text(htmlObj.toString());
        }
        if (uriObj != null) {
            return ClipPayload.text(uriObj.toString());
        }
        return ClipPayload.text("");
    }

    private static String escapeJson(String input) {
        if (input == null) {
            return "";
        }
        StringBuilder sb = new StringBuilder(input.length() + 16);
        for (int i = 0; i < input.length(); i++) {
            char ch = input.charAt(i);
            switch (ch) {
                case '\\':
                    sb.append("\\\\");
                    break;
                case '"':
                    sb.append("\\\"");
                    break;
                case '\b':
                    sb.append("\\b");
                    break;
                case '\f':
                    sb.append("\\f");
                    break;
                case '\n':
                    sb.append("\\n");
                    break;
                case '\r':
                    sb.append("\\r");
                    break;
                case '\t':
                    sb.append("\\t");
                    break;
                default:
                    if (ch < 0x20) {
                        String hex = Integer.toHexString(ch);
                        sb.append("\\u");
                        for (int pad = hex.length(); pad < 4; pad++) {
                            sb.append('0');
                        }
                        sb.append(hex);
                    } else {
                        sb.append(ch);
                    }
                    break;
            }
        }
        return sb.toString();
    }

    private static byte[] readStdinRawBytes(int maxBytes) throws Exception {
        java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
        byte[] buf = new byte[16 * 1024];
        int total = 0;
        int n;
        while ((n = System.in.read(buf)) != -1) {
            total += n;
            if (total > maxBytes) {
                throw new IllegalArgumentException("Image exceeds 20 MB limit");
            }
            out.write(buf, 0, n);
        }
        return out.toByteArray();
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
