#import <AVFoundation/AVFoundation.h>
#import <Cocoa/Cocoa.h>
#import <CoreImage/CoreImage.h>
#import <CoreMedia/CoreMedia.h>
#import <CoreMediaIO/CMIOHardware.h>
#import <CoreVideo/CoreVideo.h>
#import <QuartzCore/QuartzCore.h>
#import <dispatch/dispatch.h>
#include <math.h>
#include <stdatomic.h>
#import <stdint.h>
#import <stdlib.h>
#import <string.h>

typedef void (*LcsMirrorCallback)(const char *udid, int is_open);

static void lcs_write_err(char *buf, size_t len, NSString *msg) {
    if (!buf || len == 0) {
        return;
    }
    const char *utf8 = msg ? msg.UTF8String : "Unknown capture error";
    if (!utf8) {
        utf8 = "Unknown capture error";
    }
    size_t n = strlen(utf8);
    if (n >= len) {
        n = len - 1;
    }
    memcpy(buf, utf8, n);
    buf[n] = '\0';
}

static NSString *lcs_normalize_udid(NSString *raw) {
    if (!raw) {
        return @"";
    }
    NSString *s = [raw stringByReplacingOccurrencesOfString:@"-" withString:@""];
    s = [s stringByReplacingOccurrencesOfString:@":" withString:@""];
    return [s lowercaseString];
}

static void lcs_enable_screen_capture_devices(void) {
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        dispatch_block_t enableBlock = ^{
            CMIOObjectPropertyAddress prop = {
                kCMIOHardwarePropertyAllowScreenCaptureDevices,
                kCMIOObjectPropertyScopeGlobal,
                kCMIOObjectPropertyElementMain
            };
            UInt32 allow = 1;
            CMIOObjectSetPropertyData(kCMIOObjectSystemObject, &prop, 0, NULL, sizeof(allow), &allow);
        };
        if ([NSThread isMainThread]) {
            enableBlock();
        } else {
            dispatch_sync(dispatch_get_main_queue(), enableBlock);
        }
    });
}

static BOOL lcs_ensure_camera_permission(char *err_buf, size_t err_buf_len) {
    AVAuthorizationStatus status = [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeVideo];
    if (status == AVAuthorizationStatusAuthorized) {
        return YES;
    }
    if (status == AVAuthorizationStatusDenied || status == AVAuthorizationStatusRestricted) {
        lcs_write_err(err_buf, err_buf_len, @"ERR_CODE:IOS_MACOS_CAMERA_PERMISSION");
        return NO;
    }
    // NotDetermined：在后台线程等待系统授权弹窗（最多 60s）
    dispatch_semaphore_t sem = dispatch_semaphore_create(0);
    __block BOOL granted = NO;
    [AVCaptureDevice requestAccessForMediaType:AVMediaTypeVideo
                             completionHandler:^(BOOL ok) {
        granted = ok;
        dispatch_semaphore_signal(sem);
    }];
    dispatch_time_t timeout = dispatch_time(DISPATCH_TIME_NOW, (int64_t)(60 * NSEC_PER_SEC));
    if (dispatch_semaphore_wait(sem, timeout) != 0 || !granted) {
        lcs_write_err(err_buf, err_buf_len, @"ERR_CODE:IOS_MACOS_CAMERA_PERMISSION");
        return NO;
    }
    return YES;
}

static BOOL lcs_ensure_audio_permission_best_effort(void) {
    AVAuthorizationStatus status = [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio];
    if (status == AVAuthorizationStatusAuthorized) {
        return YES;
    }
    if (status == AVAuthorizationStatusDenied || status == AVAuthorizationStatusRestricted) {
        return NO;
    }
    // 仅当用户显式开启音频录制且状态为 NotDetermined 时触发麦克风授权，拒权不阻断视频录制
    dispatch_semaphore_t sem = dispatch_semaphore_create(0);
    __block BOOL granted = NO;
    [AVCaptureDevice requestAccessForMediaType:AVMediaTypeAudio
                             completionHandler:^(BOOL ok) {
        granted = ok;
        dispatch_semaphore_signal(sem);
    }];
    dispatch_time_t timeout = dispatch_time(DISPATCH_TIME_NOW, (int64_t)(60 * NSEC_PER_SEC));
    return dispatch_semaphore_wait(sem, timeout) == 0 && granted;
}

static NSData *lcs_encode_pixel_buffer_to_png(CVImageBufferRef imgBuf) {
    if (!imgBuf) {
        return nil;
    }
    static CIContext *sharedCtx = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        sharedCtx = [CIContext contextWithOptions:nil];
    });
    CIImage *ciImage = [CIImage imageWithCVImageBuffer:imgBuf];
    if (!ciImage) {
        return nil;
    }
    CGRect extent = ciImage.extent;
    if (CGRectIsEmpty(extent) || extent.size.width <= 0 || extent.size.height <= 0) {
        return nil;
    }
    CGImageRef cgImg = [sharedCtx createCGImage:ciImage fromRect:extent];
    if (!cgImg) {
        return nil;
    }
    NSBitmapImageRep *rep = [[NSBitmapImageRep alloc] initWithCGImage:cgImg];
    CGImageRelease(cgImg);
    if (!rep) {
        return nil;
    }
    return [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
}

static AVCaptureDevice *lcs_find_ios_capture_device_once(NSString *norm_udid) {
    // 统一使用 macOS 10.15+ 同义常量，避免 @available 在 Rust -nodefaultlibs 链接下引入 ___isPlatformVersionAtLeast
    NSArray<AVCaptureDeviceType> *types = @[AVCaptureDeviceTypeExternalUnknown];

    NSArray<AVMediaType> *mediaTypes = @[AVMediaTypeMuxed, AVMediaTypeVideo];
    for (AVMediaType mediaType in mediaTypes) {
        AVCaptureDeviceDiscoverySession *discovery = [AVCaptureDeviceDiscoverySession
            discoverySessionWithDeviceTypes:types
                                  mediaType:mediaType
                                   position:AVCaptureDevicePositionUnspecified];
        for (AVCaptureDevice *dev in discovery.devices) {
            NSString *devId = lcs_normalize_udid(dev.uniqueID);
            if ([devId isEqualToString:norm_udid] || [devId containsString:norm_udid]) {
                return dev;
            }
        }
    }
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    for (AVMediaType mediaType in mediaTypes) {
        for (AVCaptureDevice *dev in [AVCaptureDevice devicesWithMediaType:mediaType]) {
            NSString *devId = lcs_normalize_udid(dev.uniqueID);
            if ([devId isEqualToString:norm_udid] || [devId containsString:norm_udid]) {
                return dev;
            }
        }
    }
#pragma clang diagnostic pop
    return nil;
}

static AVCaptureDevice *lcs_wait_for_ios_capture_device(NSString *norm_udid) {
    AVCaptureDevice *immediate = lcs_find_ios_capture_device_once(norm_udid);
    if (immediate) {
        return immediate;
    }
    dispatch_semaphore_t sem = dispatch_semaphore_create(0);
    id observer = [[NSNotificationCenter defaultCenter]
        addObserverForName:AVCaptureDeviceWasConnectedNotification
                    object:nil
                     queue:nil
                usingBlock:^(NSNotification *note) {
        (void)note;
        dispatch_semaphore_signal(sem);
    }];
    AVCaptureDevice *found = nil;
    for (int i = 0; i < 35; i++) {
        found = lcs_find_ios_capture_device_once(norm_udid);
        if (found) {
            break;
        }
        dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(100 * NSEC_PER_MSEC)));
    }
    if (!found) {
        found = lcs_find_ios_capture_device_once(norm_udid);
    }
    [[NSNotificationCenter defaultCenter] removeObserver:observer];
    return found;
}

static void lcs_compute_even_output_size(
    int src_w,
    int src_h,
    int max_w,
    int max_h,
    int *out_w,
    int *out_h
) {
    int w = src_w > 0 ? src_w : 1080;
    int h = src_h > 0 ? src_h : 1920;
    // 长边对长边、短边对短边匹配方向，避免竖屏配置上限把横屏画面过度压缩
    if (max_w > 0 && max_h > 0 && ((w > h) != (max_w > max_h))) {
        int tmp = max_w;
        max_w = max_h;
        max_h = tmp;
    }
    double scale = 1.0;
    if (max_w > 0 && w > max_w) {
        double s = (double)max_w / (double)w;
        if (s < scale) scale = s;
    }
    if (max_h > 0 && h > max_h) {
        double s = (double)max_h / (double)h;
        if (s < scale) scale = s;
    }
    int rw = (int)llround((double)w * scale);
    int rh = (int)llround((double)h * scale);
    rw &= ~1;
    rh &= ~1;
    if (rw < 2) rw = 2;
    if (rh < 2) rh = 2;
    *out_w = rw;
    *out_h = rh;
}

static _Atomic(LcsMirrorCallback) gMirrorCallback = NULL;
static _Atomic(int) gMirrorThemeMode = 0; // 0 = System, 1 = Light, 2 = Dark
static NSHashTable<NSWindow *> *gOpenMirrorWindows = nil; // 仅主线程访问
static NSMutableDictionary<NSString *, id> *gContexts = nil;
static dispatch_queue_t gStateQueue = nil;

static NSHashTable<NSWindow *> *lcs_open_mirror_windows_main(void) {
    if (!gOpenMirrorWindows) {
        gOpenMirrorWindows = [NSHashTable weakObjectsHashTable];
    }
    return gOpenMirrorWindows;
}

static BOOL lcs_mirror_should_use_dark(NSWindow *win, int theme_mode) {
    if (theme_mode == 1) {
        return NO;
    }
    if (theme_mode == 2) {
        return YES;
    }
    NSAppearance *eff = win ? win.effectiveAppearance : nil;
    if (!eff) {
        eff = NSApp.effectiveAppearance;
    }
    NSAppearanceName best = [eff bestMatchFromAppearancesWithNames:@[NSAppearanceNameAqua, NSAppearanceNameDarkAqua]];
    return [best isEqualToString:NSAppearanceNameDarkAqua];
}

static NSColor *lcs_mirror_bg_color(BOOL isDark) {
    if (isDark) {
        // 深色背景与 display_stream.rs / --bg-editor (#1e1f22) 对齐
        return [NSColor colorWithSRGBRed:30.0/255.0 green:31.0/255.0 blue:34.0/255.0 alpha:1.0];
    }
    // 浅色背景与 display_stream.rs / --bg-window (#f2f3f5) 对齐
    return [NSColor colorWithSRGBRed:242.0/255.0 green:243.0/255.0 blue:245.0/255.0 alpha:1.0];
}

static void lcs_apply_mirror_window_colors(NSWindow *win, int theme_mode) {
    if (!win) {
        return;
    }
    NSColor *bg = lcs_mirror_bg_color(lcs_mirror_should_use_dark(win, theme_mode));
    win.backgroundColor = bg;
    if (win.contentView && win.contentView.layer) {
        win.contentView.layer.backgroundColor = bg.CGColor;
    }
}

static void lcs_apply_mirror_window_theme(NSWindow *win, int theme_mode) {
    if (!win) {
        return;
    }
    if (theme_mode == 1) {
        win.appearance = [NSAppearance appearanceNamed:NSAppearanceNameAqua];
    } else if (theme_mode == 2) {
        win.appearance = [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
    } else {
        win.appearance = nil;
    }
    lcs_apply_mirror_window_colors(win, theme_mode);
}

static void lcs_init_globals(void) {
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        gContexts = [NSMutableDictionary dictionary];
        gStateQueue = dispatch_queue_create("com.logcatstudio.ios.capture.state", DISPATCH_QUEUE_SERIAL);
    });
}

static void lcs_notify_mirror(NSString *udid, BOOL is_open) {
    LcsMirrorCallback cb = atomic_load_explicit(&gMirrorCallback, memory_order_acquire);
    if (!cb || !udid) {
        return;
    }
    cb(udid.UTF8String, is_open ? 1 : 0);
}

@class LcsIosCaptureContext;

@interface LcsMirrorWindowDelegate : NSObject <NSWindowDelegate>
@property (nonatomic, weak) LcsIosCaptureContext *ctx;
@end

@interface LcsIosCaptureContext : NSObject <
    AVCaptureVideoDataOutputSampleBufferDelegate,
    AVCaptureAudioDataOutputSampleBufferDelegate
>
@property (nonatomic, copy) NSString *udid;
@property (nonatomic, copy) NSString *normUdid;
@property (nonatomic, strong) AVCaptureDevice *device;
@property (nonatomic, strong) AVCaptureSession *session;
@property (nonatomic, strong) AVCaptureDeviceInput *deviceInput;
@property (nonatomic, strong) dispatch_queue_t sampleQueue;

// 预览窗相关（mirrorOpen 在 recordLock 下同步读写，其余 UI 对象仅主线程访问）
@property (nonatomic, strong) NSWindow *mirrorWindow;
@property (nonatomic, strong) AVCaptureVideoPreviewLayer *previewLayer;
@property (nonatomic, strong) LcsMirrorWindowDelegate *windowDelegate;
@property (nonatomic, assign) BOOL mirrorOpen;
@property (nonatomic, assign) BOOL suppressMirrorCloseNotify;
@property (nonatomic, assign) CGFloat lastAspectW;
@property (nonatomic, assign) CGFloat lastAspectH;

// 录屏相关（sampleQueue / recordLock 保护）
@property (nonatomic, strong) AVCaptureVideoDataOutput *videoOutput;
@property (nonatomic, strong) AVCaptureAudioDataOutput *audioOutput;
@property (nonatomic, strong) AVAssetWriter *writer;
@property (nonatomic, strong) AVAssetWriterInput *videoWriterInput;
@property (nonatomic, strong) AVAssetWriterInput *audioWriterInput;
@property (nonatomic, assign) BOOL recording;
@property (nonatomic, assign) BOOL writerStarted;
@property (nonatomic, assign) BOOL hasVideoFrame;
@property (nonatomic, assign) BOOL hasAudioTrack;
@property (nonatomic, assign) CMTime sessionStartPts;
@property (nonatomic, assign) int recMaxWidth;
@property (nonatomic, assign) int recMaxHeight;
@property (nonatomic, assign) int recBitRate;
@property (nonatomic, copy) NSString *recOutputPath;
@property (nonatomic, copy) NSString *recError;
@property (nonatomic, strong) NSObject *recordLock;

// 单帧截屏协同（recordLock 保护）
@property (nonatomic, assign) BOOL screenshotInFlight;
@property (nonatomic, assign) BOOL screenshotPending;
@property (nonatomic, strong) dispatch_semaphore_t screenshotSem;
@property (nonatomic, strong) NSData *screenshotPngData;
@property (nonatomic, copy) NSString *screenshotError;

@property (nonatomic, strong) id disconnectObserver;
@property (nonatomic, strong) id formatObserver;
@end

static void lcs_remove_context_if_idle(LcsIosCaptureContext *ctx);

@interface LcsMirrorContentView : NSView
@end

@implementation LcsMirrorContentView
- (void)viewDidChangeEffectiveAppearance {
    [super viewDidChangeEffectiveAppearance];
    if (self.window) {
        int mode = atomic_load_explicit(&gMirrorThemeMode, memory_order_acquire);
        lcs_apply_mirror_window_colors(self.window, mode);
    }
}
@end

@implementation LcsMirrorWindowDelegate
- (void)windowWillClose:(NSNotification *)notification {
    (void)notification;
    LcsIosCaptureContext *ctx = self.ctx;
    if (!ctx) {
        return;
    }
    BOOL wasOpen = NO;
    BOOL suppress = NO;
    @synchronized(ctx.recordLock) {
        wasOpen = ctx.mirrorOpen;
        suppress = ctx.suppressMirrorCloseNotify;
        ctx.mirrorOpen = NO;
        ctx.suppressMirrorCloseNotify = NO;
    }
    if (ctx.formatObserver) {
        id obs = ctx.formatObserver;
        ctx.formatObserver = nil;
        [[NSNotificationCenter defaultCenter] removeObserver:obs];
    }
    if (ctx.previewLayer) {
        [ctx.previewLayer removeFromSuperlayer];
        ctx.previewLayer.session = nil;
        ctx.previewLayer = nil;
    }
    if (gOpenMirrorWindows && ctx.mirrorWindow) {
        [gOpenMirrorWindows removeObject:ctx.mirrorWindow];
    }
    ctx.mirrorWindow = nil;
    ctx.windowDelegate = nil;

    if (wasOpen) {
        NSString *udid = [ctx.udid copy];
        dispatch_async(gStateQueue, ^{
            lcs_remove_context_if_idle(ctx);
            if (!suppress) {
                lcs_notify_mirror(udid, NO);
            }
        });
    }
}
@end

@implementation LcsIosCaptureContext

- (instancetype)initWithDevice:(AVCaptureDevice *)device udid:(NSString *)udid normUdid:(NSString *)normUdid {
    self = [super init];
    if (self) {
        _udid = [udid copy];
        _normUdid = [normUdid copy];
        _device = device;
        _recordLock = [[NSObject alloc] init];
        _sessionStartPts = kCMTimeInvalid;
        _sampleQueue = dispatch_queue_create("com.logcatstudio.ios.capture.samples", DISPATCH_QUEUE_SERIAL);
    }
    return self;
}

- (BOOL)ensureSessionStarted:(char *)err_buf errBufLen:(size_t)err_buf_len {
    if (self.session) {
        if (!self.session.running) {
            [self.session startRunning];
        }
        return YES;
    }
    NSError *inputErr = nil;
    AVCaptureDeviceInput *input = [AVCaptureDeviceInput deviceInputWithDevice:self.device error:&inputErr];
    if (!input || inputErr) {
        lcs_write_err(err_buf, err_buf_len, inputErr ? inputErr.localizedDescription : @"Failed to open iOS video input");
        return NO;
    }
    AVCaptureSession *session = [[AVCaptureSession alloc] init];
    [session beginConfiguration];
    if ([session canAddInput:input]) {
        [session addInput:input];
    } else {
        [session commitConfiguration];
        lcs_write_err(err_buf, err_buf_len, @"Unable to add iOS capture input to session");
        return NO;
    }
    [session commitConfiguration];
    @synchronized(self.recordLock) {
        self.deviceInput = input;
    }
    self.session = session;

    __weak typeof(self) weakSelf = self;
    self.disconnectObserver = [[NSNotificationCenter defaultCenter]
        addObserverForName:AVCaptureDeviceWasDisconnectedNotification
                    object:self.device
                     queue:nil
                usingBlock:^(NSNotification *note) {
        (void)note;
        __strong typeof(weakSelf) strongSelf = weakSelf;
        if (!strongSelf) {
            return;
        }
        dispatch_async(gStateQueue, ^{
            BOOL hadMirror = NO;
            dispatch_semaphore_t shotSem = nil;
            @synchronized(strongSelf.recordLock) {
                if (strongSelf.recording) {
                    strongSelf.recError = @"ERR_CODE:IOS_DEVICE_NOT_CONNECTED";
                }
                if (strongSelf.screenshotPending) {
                    strongSelf.screenshotPending = NO;
                    strongSelf.screenshotError = @"ERR_CODE:IOS_DEVICE_NOT_CONNECTED";
                    shotSem = strongSelf.screenshotSem;
                }
                hadMirror = strongSelf.mirrorOpen;
            }
            if (shotSem) {
                dispatch_semaphore_signal(shotSem);
            }
            NSString *udid = [strongSelf.udid copy];
            [strongSelf abortRecordingInternal];
            dispatch_async(dispatch_get_main_queue(), ^{
                if (strongSelf.mirrorWindow) {
                    // 由 windowWillClose: 统一单次触发 lcs_notify_mirror(udid, NO)
                    [strongSelf.mirrorWindow close];
                } else if (hadMirror) {
                    @synchronized(strongSelf.recordLock) {
                        strongSelf.mirrorOpen = NO;
                    }
                    lcs_notify_mirror(udid, NO);
                    // 若建窗前断连，首次 lcs_remove_context_if_idle 时 mirrorOpen 仍为 YES，此处补做回收
                    dispatch_async(gStateQueue, ^{
                        lcs_remove_context_if_idle(strongSelf);
                    });
                }
            });
            lcs_remove_context_if_idle(strongSelf);
        });
    }];

    [session startRunning];
    return YES;
}

- (void)stopSessionIfIdle {
    BOOL shouldStop = NO;
    @synchronized(self.recordLock) {
        shouldStop = !self.recording && !self.mirrorOpen && !self.screenshotInFlight;
    }
    if (!shouldStop) {
        return;
    }
    if (self.disconnectObserver) {
        [[NSNotificationCenter defaultCenter] removeObserver:self.disconnectObserver];
        self.disconnectObserver = nil;
    }
    id fmtObs = self.formatObserver;
    self.formatObserver = nil;
    if (fmtObs) {
        if ([NSThread isMainThread]) {
            [[NSNotificationCenter defaultCenter] removeObserver:fmtObs];
        } else {
            dispatch_async(dispatch_get_main_queue(), ^{
                [[NSNotificationCenter defaultCenter] removeObserver:fmtObs];
            });
        }
    }
    if (self.session) {
        if (self.session.running) {
            [self.session stopRunning];
        }
        self.session = nil;
        @synchronized(self.recordLock) {
            self.deviceInput = nil;
        }
    }
}

- (void)applyWindowAspectFromPort {
    AVCaptureDeviceInput *input = nil;
    @synchronized(self.recordLock) {
        input = self.deviceInput;
    }
    if (!self.mirrorWindow || !input) {
        return;
    }
    CGFloat vidW = 0;
    CGFloat vidH = 0;
    for (AVCaptureInputPort *port in input.ports) {
        if ([port.mediaType isEqualToString:AVMediaTypeVideo] || [port.mediaType isEqualToString:AVMediaTypeMuxed]) {
            CMFormatDescriptionRef desc = port.formatDescription;
            if (desc && CMFormatDescriptionGetMediaType(desc) == kCMMediaType_Video) {
                CGSize pres = CMVideoFormatDescriptionGetPresentationDimensions(desc, true, true);
                if (pres.width > 0 && pres.height > 0) {
                    vidW = pres.width;
                    vidH = pres.height;
                    break;
                }
                CMVideoDimensions dims = CMVideoFormatDescriptionGetDimensions(desc);
                if (dims.width > 0 && dims.height > 0) {
                    vidW = (CGFloat)dims.width;
                    vidH = (CGFloat)dims.height;
                    break;
                }
            }
        }
    }
    if (vidW <= 0 || vidH <= 0) {
        return;
    }
    if (fabs(self.lastAspectW - vidW) < 1.0 && fabs(self.lastAspectH - vidH) < 1.0) {
        return;
    }
    self.lastAspectW = vidW;
    self.lastAspectH = vidH;
    self.mirrorWindow.contentAspectRatio = NSMakeSize(vidW, vidH);

    NSScreen *screen = self.mirrorWindow.screen ?: [NSScreen mainScreen];
    NSRect visible = screen ? screen.visibleFrame : NSMakeRect(0, 0, 1440, 900);
    CGFloat maxW = visible.size.width * 0.82;
    CGFloat maxH = visible.size.height * 0.82;
    CGFloat ratio = vidH / vidW;
    CGFloat targetW = (vidW > vidH) ? fmin(680.0, maxW) : fmin(360.0, maxW);
    CGFloat targetH = targetW * ratio;
    if (targetH > maxH) {
        targetH = maxH;
        targetW = targetH / ratio;
    }
    NSRect curFrame = self.mirrorWindow.frame;
    NSRect contentRect = NSMakeRect(0, 0, round(targetW), round(targetH));
    NSRect newFrame = [self.mirrorWindow frameRectForContentRect:contentRect];
    CGFloat desiredX = round(curFrame.origin.x + (curFrame.size.width - newFrame.size.width) * 0.5);
    CGFloat desiredY = round(curFrame.origin.y + (curFrame.size.height - newFrame.size.height) * 0.5);
    CGFloat maxOriginX = visible.origin.x + fmax(0.0, visible.size.width - newFrame.size.width);
    CGFloat maxOriginY = visible.origin.y + fmax(0.0, visible.size.height - newFrame.size.height);
    newFrame.origin.x = fmin(fmax(desiredX, visible.origin.x), maxOriginX);
    newFrame.origin.y = fmin(fmax(desiredY, visible.origin.y), maxOriginY);
    [self.mirrorWindow setFrame:newFrame display:YES animate:YES];
}

- (void)openOrFocusMirrorWindowWithTitle:(NSString *)title {
    if (!self.session || !self.session.running) {
        @synchronized(self.recordLock) {
            self.mirrorOpen = NO;
            self.suppressMirrorCloseNotify = NO;
        }
        dispatch_async(gStateQueue, ^{
            lcs_remove_context_if_idle(self);
        });
        return;
    }
    if (self.mirrorWindow) {
        if (self.mirrorWindow.isMiniaturized) {
            [self.mirrorWindow deminiaturize:nil];
        }
        [NSApp activateIgnoringOtherApps:YES];
        [self.mirrorWindow makeKeyAndOrderFront:nil];
        return;
    }

    NSRect initialRect = NSMakeRect(0, 0, 360, 780);
    NSWindowStyleMask mask =
        NSWindowStyleMaskTitled |
        NSWindowStyleMaskClosable |
        NSWindowStyleMaskMiniaturizable |
        NSWindowStyleMaskResizable;
    NSWindow *win = [[NSWindow alloc] initWithContentRect:initialRect
                                                styleMask:mask
                                                  backing:NSBackingStoreBuffered
                                                    defer:NO];
    win.releasedWhenClosed = NO;
    win.title = title ?: @"iOS Screen Mirror";
    win.contentAspectRatio = NSMakeSize(360, 780);
    [win center];

    LcsMirrorContentView *content = [[LcsMirrorContentView alloc] initWithFrame:initialRect];
    content.wantsLayer = YES;
    win.contentView = content;
    lcs_apply_mirror_window_theme(win, atomic_load_explicit(&gMirrorThemeMode, memory_order_acquire));
    [lcs_open_mirror_windows_main() addObject:win];

    AVCaptureVideoPreviewLayer *layer = [AVCaptureVideoPreviewLayer layerWithSession:self.session];
    layer.videoGravity = AVLayerVideoGravityResizeAspect;
    layer.frame = content.bounds;
    layer.autoresizingMask = kCALayerWidthSizable | kCALayerHeightSizable;
    [content.layer addSublayer:layer];

    LcsMirrorWindowDelegate *delegate = [[LcsMirrorWindowDelegate alloc] init];
    delegate.ctx = self;
    win.delegate = delegate;

    self.windowDelegate = delegate;
    self.previewLayer = layer;
    self.mirrorWindow = win;
    @synchronized(self.recordLock) {
        self.mirrorOpen = YES;
        self.suppressMirrorCloseNotify = NO;
    }
    self.lastAspectW = 0;
    self.lastAspectH = 0;

    __weak typeof(self) weakSelf = self;
    self.formatObserver = [[NSNotificationCenter defaultCenter]
        addObserverForName:AVCaptureInputPortFormatDescriptionDidChangeNotification
                    object:nil
                     queue:[NSOperationQueue mainQueue]
                usingBlock:^(NSNotification *note) {
        __strong typeof(weakSelf) strongSelf = weakSelf;
        if (!strongSelf) {
            return;
        }
        AVCaptureInputPort *port = note.object;
        AVCaptureDeviceInput *curInput = nil;
        @synchronized(strongSelf.recordLock) {
            curInput = strongSelf.deviceInput;
        }
        if (port && curInput && port.input != curInput) {
            return;
        }
        BOOL open = NO;
        @synchronized(strongSelf.recordLock) {
            open = strongSelf.mirrorOpen;
        }
        if (!open) {
            return;
        }
        [strongSelf applyWindowAspectFromPort];
    }];

    [self applyWindowAspectFromPort];
    [NSApp activateIgnoringOtherApps:YES];
    [win makeKeyAndOrderFront:nil];
    lcs_notify_mirror(self.udid, YES);
}

- (void)setupWriterWithFirstVideoBuffer:(CMSampleBufferRef)sampleBuffer {
    CVImageBufferRef imgBuf = CMSampleBufferGetImageBuffer(sampleBuffer);
    if (!imgBuf) {
        return;
    }
    int srcW = (int)CVPixelBufferGetWidth(imgBuf);
    int srcH = (int)CVPixelBufferGetHeight(imgBuf);
    int outW = 0, outH = 0;
    lcs_compute_even_output_size(srcW, srcH, self.recMaxWidth, self.recMaxHeight, &outW, &outH);

    NSURL *outURL = [NSURL fileURLWithPath:self.recOutputPath];
    [[NSFileManager defaultManager] removeItemAtURL:outURL error:nil];

    NSError *writerErr = nil;
    AVAssetWriter *writer = [[AVAssetWriter alloc] initWithURL:outURL fileType:AVFileTypeMPEG4 error:&writerErr];
    if (!writer || writerErr) {
        self.recError = writerErr ? writerErr.localizedDescription : @"Failed to create AVAssetWriter";
        return;
    }
    writer.shouldOptimizeForNetworkUse = YES;

    int bitRate = self.recBitRate > 0 ? self.recBitRate : 6 * 1000 * 1000;
    NSDictionary *videoSettings = @{
        AVVideoCodecKey: AVVideoCodecTypeH264,
        AVVideoWidthKey: @(outW),
        AVVideoHeightKey: @(outH),
        AVVideoScalingModeKey: AVVideoScalingModeResizeAspect,
        AVVideoCompressionPropertiesKey: @{
            AVVideoAverageBitRateKey: @(bitRate),
            AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
            AVVideoExpectedSourceFrameRateKey: @(60),
        }
    };
    AVAssetWriterInput *vInput = [AVAssetWriterInput assetWriterInputWithMediaType:AVMediaTypeVideo
                                                                    outputSettings:videoSettings];
    vInput.expectsMediaDataInRealTime = YES;
    if ([writer canAddInput:vInput]) {
        [writer addInput:vInput];
    } else {
        self.recError = @"Failed to add H.264 video input to AVAssetWriter";
        return;
    }

    AVAssetWriterInput *aInput = nil;
    if (self.hasAudioTrack) {
        NSDictionary *audioSettings = @{
            AVFormatIDKey: @(kAudioFormatMPEG4AAC),
            AVSampleRateKey: @(48000),
            AVNumberOfChannelsKey: @(2),
            AVEncoderBitRateKey: @(128000),
        };
        AVAssetWriterInput *cand = [AVAssetWriterInput assetWriterInputWithMediaType:AVMediaTypeAudio
                                                                      outputSettings:audioSettings];
        cand.expectsMediaDataInRealTime = YES;
        if ([writer canAddInput:cand]) {
            [writer addInput:cand];
            aInput = cand;
        }
    }

    if (![writer startWriting]) {
        self.recError = writer.error ? writer.error.localizedDescription : @"Failed to start MP4 writer";
        return;
    }
    CMTime pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer);
    [writer startSessionAtSourceTime:pts];
    self.sessionStartPts = pts;
    self.writer = writer;
    self.videoWriterInput = vInput;
    self.audioWriterInput = aInput;
    self.writerStarted = YES;
}

- (void)captureOutput:(AVCaptureOutput *)output
didOutputSampleBuffer:(CMSampleBufferRef)sampleBuffer
       fromConnection:(AVCaptureConnection *)connection {
    (void)output;
    (void)connection;
    if (!CMSampleBufferDataIsReady(sampleBuffer)) {
        return;
    }
    CMFormatDescriptionRef fmt = CMSampleBufferGetFormatDescription(sampleBuffer);
    CMMediaType mediaType = fmt ? CMFormatDescriptionGetMediaType(fmt) : 0;
    BOOL isVideo = (mediaType == kCMMediaType_Video);
    BOOL isAudio = (mediaType == kCMMediaType_Audio);
    if (isVideo) {
        // 先提取一次性截屏请求，在锁外完成 PNG 编码，避免阻塞录屏写入路径
        dispatch_semaphore_t shotSem = nil;
        CVImageBufferRef shotBuf = NULL;
        @synchronized(self.recordLock) {
            if (self.screenshotPending) {
                CVImageBufferRef imgBuf = CMSampleBufferGetImageBuffer(sampleBuffer);
                if (imgBuf) {
                    self.screenshotPending = NO;
                    shotSem = self.screenshotSem;
                    shotBuf = CVPixelBufferRetain(imgBuf);
                }
            }
        }
        if (shotSem && shotBuf) {
            NSData *png = lcs_encode_pixel_buffer_to_png(shotBuf);
            CVPixelBufferRelease(shotBuf);
            @synchronized(self.recordLock) {
                if (png && png.length > 0) {
                    self.screenshotPngData = png;
                } else {
                    self.screenshotError = @"ERR_CODE:IOS_SCREENSHOT_INVALID";
                }
            }
            dispatch_semaphore_signal(shotSem);
        }
    }
    @synchronized(self.recordLock) {
        if (!self.recording || self.recError) {
            return;
        }
        if (isVideo) {
            if (!self.writerStarted) {
                [self setupWriterWithFirstVideoBuffer:sampleBuffer];
                if (self.recError) {
                    return;
                }
            }
            if (self.writerStarted && self.writer.status == AVAssetWriterStatusWriting && self.videoWriterInput.isReadyForMoreMediaData) {
                if ([self.videoWriterInput appendSampleBuffer:sampleBuffer]) {
                    self.hasVideoFrame = YES;
                } else {
                    self.recError = self.writer.error ? self.writer.error.localizedDescription : @"Failed to append video sample buffer";
                }
            } else if (self.writerStarted && self.writer.status == AVAssetWriterStatusFailed) {
                self.recError = self.writer.error ? self.writer.error.localizedDescription : @"AVAssetWriter failed";
            }
        } else if (isAudio) {
            CMTime audioPts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer);
            if (self.writerStarted
                && self.audioWriterInput
                && self.writer.status == AVAssetWriterStatusWriting
                && self.audioWriterInput.isReadyForMoreMediaData
                && CMTIME_IS_VALID(self.sessionStartPts)
                && CMTIME_IS_VALID(audioPts)
                && CMTimeCompare(audioPts, self.sessionStartPts) >= 0) {
                [self.audioWriterInput appendSampleBuffer:sampleBuffer];
            }
        }
    }
}

- (void)detachRecordOutputs {
    if (self.session) {
        BOOL keepVideoOutput = NO;
        AVCaptureVideoDataOutput *vOut = nil;
        AVCaptureAudioDataOutput *aOut = nil;
        @synchronized(self.recordLock) {
            keepVideoOutput = self.screenshotInFlight;
            if (!keepVideoOutput) {
                vOut = self.videoOutput;
                self.videoOutput = nil;
            }
            aOut = self.audioOutput;
            self.audioOutput = nil;
        }
        [self.session beginConfiguration];
        if (vOut) {
            [self.session removeOutput:vOut];
            [vOut setSampleBufferDelegate:nil queue:nil];
        }
        if (aOut) {
            [self.session removeOutput:aOut];
            [aOut setSampleBufferDelegate:nil queue:nil];
        }
        [self.session commitConfiguration];
        if (vOut || aOut) {
            // 在 gStateQueue（不持有 recordLock）上排空 sampleQueue，确保输出引用释放前无在途回调
            dispatch_sync(self.sampleQueue, ^{});
        }
    }
}

- (void)abortRecordingInternal {
    AVAssetWriter *writer = nil;
    NSString *outPath = nil;
    @synchronized(self.recordLock) {
        self.recording = NO;
        self.writerStarted = NO;
        self.hasVideoFrame = NO;
        self.sessionStartPts = kCMTimeInvalid;
        writer = self.writer;
        self.writer = nil;
        self.videoWriterInput = nil;
        self.audioWriterInput = nil;
        outPath = self.recOutputPath;
        self.recOutputPath = nil;
    }
    [self detachRecordOutputs];
    if (writer && writer.status == AVAssetWriterStatusWriting) {
        [writer cancelWriting];
    }
    if (outPath) {
        [[NSFileManager defaultManager] removeItemAtPath:outPath error:nil];
    }
}

@end

static void lcs_remove_context_if_idle(LcsIosCaptureContext *ctx) {
    if (!ctx) {
        return;
    }
    BOOL idle = NO;
    @synchronized(ctx.recordLock) {
        idle = !ctx.recording && !ctx.mirrorOpen && !ctx.screenshotInFlight;
    }
    if (idle) {
        [ctx stopSessionIfIdle];
        id current = gContexts[ctx.normUdid];
        if (current == ctx) {
            [gContexts removeObjectForKey:ctx.normUdid];
        }
    }
}

void lcs_ios_capture_set_mirror_callback(LcsMirrorCallback cb) {
    lcs_init_globals();
    atomic_store_explicit(&gMirrorCallback, cb, memory_order_release);
}

void lcs_ios_capture_set_theme(int theme_mode) {
    @autoreleasepool {
        int normalized = (theme_mode == 1 || theme_mode == 2) ? theme_mode : 0;
        atomic_store_explicit(&gMirrorThemeMode, normalized, memory_order_release);
        void (^updateBlock)(void) = ^{
            int mode = atomic_load_explicit(&gMirrorThemeMode, memory_order_acquire);
            NSArray<NSWindow *> *wins = [lcs_open_mirror_windows_main().allObjects copy];
            for (NSWindow *win in wins) {
                lcs_apply_mirror_window_theme(win, mode);
            }
        };
        if ([NSThread isMainThread]) {
            updateBlock();
        } else {
            dispatch_async(dispatch_get_main_queue(), updateBlock);
        }
    }
}

int lcs_ios_mirror_open(const char *udid_c, const char *title_c, char *err_buf, size_t err_buf_len) {
    @autoreleasepool {
        lcs_init_globals();
        if (!udid_c || udid_c[0] == '\0') {
            lcs_write_err(err_buf, err_buf_len, @"Invalid iOS UDID");
            return -1;
        }
        NSString *udid = [NSString stringWithUTF8String:udid_c];
        NSString *norm = lcs_normalize_udid(udid);
        NSString *title = (title_c && title_c[0] != '\0')
            ? [NSString stringWithUTF8String:title_c]
            : [NSString stringWithFormat:@"iOS Mirror (%@)", udid];

        if (!lcs_ensure_camera_permission(err_buf, err_buf_len)) {
            return -2;
        }
        lcs_enable_screen_capture_devices();

        __block LcsIosCaptureContext *ctx = nil;
        __block BOOL startedExisting = NO;
        __block BOOL existingFailed = NO;
        // 命中既有 ctx 时在同一串行队列块内完成启动与占位，防止双锁间被并发移除产生孤儿上下文
        dispatch_sync(gStateQueue, ^{
            ctx = gContexts[norm];
            if (ctx) {
                if ([ctx ensureSessionStarted:err_buf errBufLen:err_buf_len]) {
                    startedExisting = YES;
                    @synchronized(ctx.recordLock) {
                        ctx.mirrorOpen = YES;
                    }
                } else {
                    existingFailed = YES;
                }
            }
        });
        if (existingFailed) {
            return -4;
        }

        if (!startedExisting) {
            AVCaptureDevice *dev = lcs_wait_for_ios_capture_device(norm);
            if (!dev) {
                lcs_write_err(err_buf, err_buf_len, @"ERR_CODE:IOS_CAPTURE_DEVICE_NOT_FOUND");
                return -3;
            }
            ctx = [[LcsIosCaptureContext alloc] initWithDevice:dev udid:udid normUdid:norm];
            __block BOOL started = NO;
            dispatch_sync(gStateQueue, ^{
                LcsIosCaptureContext *existing = gContexts[norm];
                if (existing) {
                    ctx = existing;
                    started = [ctx ensureSessionStarted:err_buf errBufLen:err_buf_len];
                } else {
                    started = [ctx ensureSessionStarted:err_buf errBufLen:err_buf_len];
                    if (started) {
                        gContexts[norm] = ctx;
                    }
                }
                if (started) {
                    // 在切回主线程建窗前预先占位，防止并发停录误判空闲并提前停掉 AVCaptureSession 导致黑屏
                    @synchronized(ctx.recordLock) {
                        ctx.mirrorOpen = YES;
                    }
                }
            });
            if (!started) {
                return -4;
            }
        }

        dispatch_sync(dispatch_get_main_queue(), ^{
            [ctx openOrFocusMirrorWindowWithTitle:title];
        });
        return 0;
    }
}

void lcs_ios_mirror_close(const char *udid_c) {
    @autoreleasepool {
        if (!udid_c || udid_c[0] == '\0') {
            return;
        }
        lcs_init_globals();
        NSString *norm = lcs_normalize_udid([NSString stringWithUTF8String:udid_c]);
        __block LcsIosCaptureContext *ctx = nil;
        dispatch_sync(gStateQueue, ^{
            ctx = gContexts[norm];
        });
        if (!ctx) {
            return;
        }
        void (^closeBlock)(void) = ^{
            if (ctx.mirrorWindow) {
                [ctx.mirrorWindow close];
            }
        };
        if ([NSThread isMainThread]) {
            closeBlock();
        } else {
            dispatch_sync(dispatch_get_main_queue(), closeBlock);
        }
    }
}

int lcs_ios_record_start(
    const char *udid_c,
    const char *output_mp4_path_c,
    int max_width,
    int max_height,
    int bit_rate,
    int capture_audio,
    char *err_buf,
    size_t err_buf_len
) {
    @autoreleasepool {
        lcs_init_globals();
        if (!udid_c || udid_c[0] == '\0' || !output_mp4_path_c || output_mp4_path_c[0] == '\0') {
            lcs_write_err(err_buf, err_buf_len, @"Invalid iOS recording parameters");
            return -1;
        }
        NSString *udid = [NSString stringWithUTF8String:udid_c];
        NSString *norm = lcs_normalize_udid(udid);
        NSString *outPath = [NSString stringWithUTF8String:output_mp4_path_c];

        if (!lcs_ensure_camera_permission(err_buf, err_buf_len)) {
            return -2;
        }
        // 在进入串行 gStateQueue 前完成麦克风授权弹窗等待（最长 60s），避免阻塞其它采集操作与退出清理
        BOOL allowAudio = (capture_audio != 0) && lcs_ensure_audio_permission_best_effort();
        lcs_enable_screen_capture_devices();

        int (^reserveAndAttachLocked)(LcsIosCaptureContext *, BOOL) = ^int(LcsIosCaptureContext *target, BOOL insertIfMissing) {
            if (![target ensureSessionStarted:err_buf errBufLen:err_buf_len]) {
                return -4;
            }
            if (insertIfMissing) {
                gContexts[norm] = target;
            }
            @synchronized(target.recordLock) {
                if (target.recording) {
                    lcs_write_err(err_buf, err_buf_len, @"A recording is already active for this device");
                    return -5;
                }
                target.recording = YES;
                target.recMaxWidth = max_width;
                target.recMaxHeight = max_height;
                target.recBitRate = bit_rate;
                target.recOutputPath = outPath;
                target.recError = nil;
                target.writerStarted = NO;
                target.hasVideoFrame = NO;
                target.hasAudioTrack = NO;
                target.sessionStartPts = kCMTimeInvalid;
            }

            AVCaptureVideoDataOutput *vOut = [[AVCaptureVideoDataOutput alloc] init];
            vOut.alwaysDiscardsLateVideoFrames = NO;
            vOut.videoSettings = @{
                (id)kCVPixelBufferPixelFormatTypeKey: @(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange)
            };
            [vOut setSampleBufferDelegate:target queue:target.sampleQueue];

            AVCaptureAudioDataOutput *aOut = nil;
            if (allowAudio) {
                AVCaptureAudioDataOutput *cand = [[AVCaptureAudioDataOutput alloc] init];
                [cand setSampleBufferDelegate:target queue:target.sampleQueue];
                aOut = cand;
            }

            [target.session beginConfiguration];
            AVCaptureVideoDataOutput *existingVOut = nil;
            @synchronized(target.recordLock) {
                existingVOut = target.videoOutput;
            }
            if (existingVOut) {
                // 截屏请求正在临时使用 videoOutput，复用并关闭丢帧策略防止录屏掉帧
                existingVOut.alwaysDiscardsLateVideoFrames = NO;
            } else if ([target.session canAddOutput:vOut]) {
                [target.session addOutput:vOut];
                @synchronized(target.recordLock) {
                    target.videoOutput = vOut;
                }
            } else {
                [target.session commitConfiguration];
                @synchronized(target.recordLock) {
                    target.recording = NO;
                    target.recOutputPath = nil;
                }
                lcs_write_err(err_buf, err_buf_len, @"Unable to attach video output for iOS recording");
                lcs_remove_context_if_idle(target);
                return -6;
            }
            if (aOut && [target.session canAddOutput:aOut]) {
                [target.session addOutput:aOut];
                @synchronized(target.recordLock) {
                    target.audioOutput = aOut;
                    target.hasAudioTrack = YES;
                }
            }
            [target.session commitConfiguration];
            return 0;
        };

        __block LcsIosCaptureContext *ctx = nil;
        __block BOOL handledExisting = NO;
        __block int existingRc = 0;
        // 将检查、启动、占位与 output 挂载合并到同一串行队列块，杜绝 TOCTOU 孤儿会话与 abort 泄漏 output
        dispatch_sync(gStateQueue, ^{
            ctx = gContexts[norm];
            if (ctx) {
                handledExisting = YES;
                existingRc = reserveAndAttachLocked(ctx, NO);
            }
        });
        if (handledExisting) {
            if (existingRc != 0) {
                return existingRc;
            }
        } else {
            AVCaptureDevice *dev = lcs_wait_for_ios_capture_device(norm);
            if (!dev) {
                lcs_write_err(err_buf, err_buf_len, @"ERR_CODE:IOS_CAPTURE_DEVICE_NOT_FOUND");
                return -3;
            }
            ctx = [[LcsIosCaptureContext alloc] initWithDevice:dev udid:udid normUdid:norm];
            __block int startRc = 0;
            dispatch_sync(gStateQueue, ^{
                LcsIosCaptureContext *existing = gContexts[norm];
                if (existing) {
                    ctx = existing;
                    startRc = reserveAndAttachLocked(ctx, NO);
                } else {
                    startRc = reserveAndAttachLocked(ctx, YES);
                }
            });
            if (startRc != 0) {
                return startRc;
            }
        }

        // 等待最多 2.0s 确认采集会话成功出帧或无初始写入错误
        for (int i = 0; i < 40; i++) {
            __block BOOL hasFrame = NO;
            __block NSString *err = nil;
            @synchronized(ctx.recordLock) {
                hasFrame = ctx.hasVideoFrame;
                err = ctx.recError;
            }
            if (err) {
                dispatch_sync(gStateQueue, ^{
                    [ctx abortRecordingInternal];
                    lcs_remove_context_if_idle(ctx);
                });
                lcs_write_err(err_buf, err_buf_len, err);
                return -7;
            }
            if (hasFrame) {
                break;
            }
            usleep(50 * 1000);
        }
        return 0;
    }
}

int lcs_ios_record_finish(const char *udid_c, char *err_buf, size_t err_buf_len) {
    @autoreleasepool {
        if (!udid_c || udid_c[0] == '\0') {
            return 0;
        }
        lcs_init_globals();
        NSString *norm = lcs_normalize_udid([NSString stringWithUTF8String:udid_c]);
        __block LcsIosCaptureContext *ctx = nil;
        dispatch_sync(gStateQueue, ^{
            ctx = gContexts[norm];
        });
        if (!ctx) {
            lcs_write_err(err_buf, err_buf_len, @"ERR_CODE:SCREEN_RECORD_INTERRUPTED");
            return -4;
        }

        __block AVAssetWriter *writer = nil;
        __block AVAssetWriterInput *vInput = nil;
        __block AVAssetWriterInput *aInput = nil;
        __block BOOL hadVideoFrame = NO;
        __block NSString *recErr = nil;

        dispatch_sync(gStateQueue, ^{
            @synchronized(ctx.recordLock) {
                recErr = ctx.recError;
                ctx.recError = nil;
                if (!ctx.recording && !ctx.writer) {
                    return;
                }
                ctx.recording = NO;
                hadVideoFrame = ctx.hasVideoFrame;
                writer = ctx.writer;
                vInput = ctx.videoWriterInput;
                aInput = ctx.audioWriterInput;
                ctx.writer = nil;
                ctx.videoWriterInput = nil;
                ctx.audioWriterInput = nil;
                ctx.writerStarted = NO;
            }
            [ctx detachRecordOutputs];
        });

        // 等待已排队的最后一帧回调完成
        dispatch_sync(ctx.sampleQueue, ^{});

        if (!hadVideoFrame || !writer) {
            if (writer && writer.status == AVAssetWriterStatusWriting) {
                [writer cancelWriting];
            }
            dispatch_sync(gStateQueue, ^{
                @synchronized(ctx.recordLock) {
                    ctx.recOutputPath = nil;
                    ctx.recError = nil;
                }
                lcs_remove_context_if_idle(ctx);
            });
            lcs_write_err(err_buf, err_buf_len, recErr ?: @"ERR_CODE:SCREEN_RECORD_EMPTY");
            return -1;
        }
        if (recErr) {
            if (writer.status == AVAssetWriterStatusWriting) {
                [writer cancelWriting];
            }
            dispatch_sync(gStateQueue, ^{
                @synchronized(ctx.recordLock) {
                    ctx.recOutputPath = nil;
                    ctx.recError = nil;
                }
                lcs_remove_context_if_idle(ctx);
            });
            lcs_write_err(err_buf, err_buf_len, recErr);
            return -3;
        }

        [vInput markAsFinished];
        if (aInput) {
            [aInput markAsFinished];
        }

        dispatch_semaphore_t sem = dispatch_semaphore_create(0);
        [writer finishWritingWithCompletionHandler:^{
            dispatch_semaphore_signal(sem);
        }];
        dispatch_time_t timeout = dispatch_time(DISPATCH_TIME_NOW, (int64_t)(8 * NSEC_PER_SEC));
        long waited = dispatch_semaphore_wait(sem, timeout);

        int rc = 0;
        if (waited != 0) {
            [writer cancelWriting];
            lcs_write_err(err_buf, err_buf_len, @"ERR_CODE:SCREEN_RECORD_FINALIZE_TIMEOUT");
            rc = -2;
        } else if (writer.status != AVAssetWriterStatusCompleted) {
            NSString *detail = writer.error ? writer.error.localizedDescription : @"MP4 finalize failed";
            lcs_write_err(err_buf, err_buf_len, [NSString stringWithFormat:@"ERR_CODE:SCREEN_RECORD_ABNORMAL|%@", detail]);
            rc = -3;
        }

        dispatch_sync(gStateQueue, ^{
            @synchronized(ctx.recordLock) {
                ctx.recOutputPath = nil;
                ctx.recError = nil;
            }
            lcs_remove_context_if_idle(ctx);
        });
        return rc;
    }
}

void lcs_ios_record_abort(const char *udid_c) {
    @autoreleasepool {
        if (!udid_c || udid_c[0] == '\0') {
            return;
        }
        lcs_init_globals();
        NSString *norm = lcs_normalize_udid([NSString stringWithUTF8String:udid_c]);
        dispatch_sync(gStateQueue, ^{
            LcsIosCaptureContext *ctx = gContexts[norm];
            if (!ctx) {
                return;
            }
            [ctx abortRecordingInternal];
            lcs_remove_context_if_idle(ctx);
        });
    }
}

void lcs_ios_capture_cleanup_all(int clear_callback) {
    @autoreleasepool {
        lcs_init_globals();
        if (clear_callback) {
            atomic_store_explicit(&gMirrorCallback, NULL, memory_order_release);
        }
        __block NSArray<LcsIosCaptureContext *> *all = nil;
        dispatch_sync(gStateQueue, ^{
            all = [gContexts.allValues copy];
            for (LcsIosCaptureContext *ctx in all) {
                dispatch_semaphore_t shotSem = nil;
                @synchronized(ctx.recordLock) {
                    ctx.suppressMirrorCloseNotify = YES;
                    if (ctx.screenshotPending) {
                        ctx.screenshotPending = NO;
                        ctx.screenshotError = @"ERR_CODE:IOS_DEVICE_NOT_CONNECTED";
                        shotSem = ctx.screenshotSem;
                    }
                }
                if (shotSem) {
                    dispatch_semaphore_signal(shotSem);
                }
                [ctx abortRecordingInternal];
            }
            [gContexts removeAllObjects];
        });
        void (^closeWindowsBlock)(void) = ^{
            for (LcsIosCaptureContext *ctx in all) {
                @synchronized(ctx.recordLock) {
                    ctx.mirrorOpen = NO;
                    ctx.suppressMirrorCloseNotify = YES;
                }
                if (ctx.mirrorWindow) {
                    [ctx.mirrorWindow close];
                }
            }
        };
        if ([NSThread isMainThread]) {
            closeWindowsBlock();
        } else {
            dispatch_sync(dispatch_get_main_queue(), closeWindowsBlock);
        }
        // 在主线程关窗后统一回到 gStateQueue 停止 AVCaptureSession，避免与并发截屏/关窗回调竞态
        dispatch_sync(gStateQueue, ^{
            for (LcsIosCaptureContext *ctx in all) {
                [ctx stopSessionIfIdle];
            }
        });
    }
}

void lcs_ios_capture_prewarm(void) {
    @autoreleasepool {
        lcs_enable_screen_capture_devices();
    }
}

int lcs_ios_is_camera_authorized(void) {
    @autoreleasepool {
        return [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeVideo] == AVAuthorizationStatusAuthorized ? 1 : 0;
    }
}

void lcs_ios_free_buffer(uint8_t *buf) {
    if (buf) {
        free(buf);
    }
}

int lcs_ios_capture_screenshot_png(
    const char *udid_c,
    int only_if_authorized,
    uint8_t **out_buf,
    size_t *out_len,
    char *err_buf,
    size_t err_buf_len
) {
    @autoreleasepool {
        if (!out_buf || !out_len) {
            lcs_write_err(err_buf, err_buf_len, @"Invalid screenshot output buffer");
            return -1;
        }
        *out_buf = NULL;
        *out_len = 0;
        lcs_init_globals();
        if (!udid_c || udid_c[0] == '\0') {
            lcs_write_err(err_buf, err_buf_len, @"Invalid iOS UDID");
            return -1;
        }
        if (only_if_authorized) {
            if ([AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeVideo] != AVAuthorizationStatusAuthorized) {
                lcs_write_err(err_buf, err_buf_len, @"ERR_CODE:IOS_MACOS_CAMERA_PERMISSION");
                return -2;
            }
        } else if (!lcs_ensure_camera_permission(err_buf, err_buf_len)) {
            return -2;
        }

        NSString *udid = [NSString stringWithUTF8String:udid_c];
        NSString *norm = lcs_normalize_udid(udid);
        lcs_enable_screen_capture_devices();

        dispatch_semaphore_t sem = dispatch_semaphore_create(0);
        int (^prepareShotLocked)(LcsIosCaptureContext *, BOOL) = ^int(LcsIosCaptureContext *target, BOOL insertIfMissing) {
            if (![target ensureSessionStarted:err_buf errBufLen:err_buf_len]) {
                return -4;
            }
            if (insertIfMissing) {
                gContexts[norm] = target;
            }
            @synchronized(target.recordLock) {
                if (target.screenshotInFlight) {
                    lcs_write_err(err_buf, err_buf_len, @"Another iOS screenshot capture is already in progress");
                    return -5;
                }
                target.screenshotInFlight = YES;
                target.screenshotPending = YES;
                target.screenshotSem = sem;
                target.screenshotPngData = nil;
                target.screenshotError = nil;
            }
            AVCaptureVideoDataOutput *existingVOut = nil;
            @synchronized(target.recordLock) {
                existingVOut = target.videoOutput;
            }
            if (!existingVOut) {
                AVCaptureVideoDataOutput *vOut = [[AVCaptureVideoDataOutput alloc] init];
                vOut.alwaysDiscardsLateVideoFrames = YES;
                vOut.videoSettings = @{
                    (id)kCVPixelBufferPixelFormatTypeKey: @(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange)
                };
                [vOut setSampleBufferDelegate:target queue:target.sampleQueue];
                [target.session beginConfiguration];
                if ([target.session canAddOutput:vOut]) {
                    [target.session addOutput:vOut];
                    @synchronized(target.recordLock) {
                        target.videoOutput = vOut;
                    }
                } else {
                    [target.session commitConfiguration];
                    @synchronized(target.recordLock) {
                        target.screenshotInFlight = NO;
                        target.screenshotPending = NO;
                        target.screenshotSem = nil;
                    }
                    lcs_write_err(err_buf, err_buf_len, @"Unable to attach video output for iOS screenshot");
                    lcs_remove_context_if_idle(target);
                    return -6;
                }
                [target.session commitConfiguration];
            }
            return 0;
        };

        __block LcsIosCaptureContext *ctx = nil;
        __block BOOL handledExisting = NO;
        __block int prepRc = 0;
        dispatch_sync(gStateQueue, ^{
            ctx = gContexts[norm];
            if (ctx) {
                handledExisting = YES;
                prepRc = prepareShotLocked(ctx, NO);
            }
        });
        if (!handledExisting) {
            AVCaptureDevice *dev = lcs_wait_for_ios_capture_device(norm);
            if (!dev) {
                lcs_write_err(err_buf, err_buf_len, @"ERR_CODE:IOS_CAPTURE_DEVICE_NOT_FOUND");
                return -3;
            }
            ctx = [[LcsIosCaptureContext alloc] initWithDevice:dev udid:udid normUdid:norm];
            dispatch_sync(gStateQueue, ^{
                LcsIosCaptureContext *existing = gContexts[norm];
                if (existing) {
                    ctx = existing;
                    prepRc = prepareShotLocked(ctx, NO);
                } else {
                    prepRc = prepareShotLocked(ctx, YES);
                }
            });
        }
        if (prepRc != 0) {
            return prepRc;
        }

        dispatch_time_t timeout = dispatch_time(DISPATCH_TIME_NOW, (int64_t)(4 * NSEC_PER_SEC));
        long waited = dispatch_semaphore_wait(sem, timeout);

        __block NSData *pngData = nil;
        __block NSString *shotErr = nil;
        dispatch_sync(gStateQueue, ^{
            AVCaptureVideoDataOutput *vOutToRemove = nil;
            @synchronized(ctx.recordLock) {
                ctx.screenshotPending = NO;
                ctx.screenshotInFlight = NO;
                ctx.screenshotSem = nil;
                pngData = ctx.screenshotPngData;
                shotErr = ctx.screenshotError;
                ctx.screenshotPngData = nil;
                ctx.screenshotError = nil;
                // 只要录屏与截屏均已结束，无论该 output 最初由谁挂载都应拆除，防止录屏先行结束时泄漏 videoOutput
                if (!ctx.recording && ctx.videoOutput) {
                    vOutToRemove = ctx.videoOutput;
                    ctx.videoOutput = nil;
                }
            }
            if (vOutToRemove && ctx.session) {
                [ctx.session beginConfiguration];
                [ctx.session removeOutput:vOutToRemove];
                [vOutToRemove setSampleBufferDelegate:nil queue:nil];
                [ctx.session commitConfiguration];
                dispatch_sync(ctx.sampleQueue, ^{});
            }
            lcs_remove_context_if_idle(ctx);
        });

        if (waited != 0) {
            lcs_write_err(err_buf, err_buf_len, @"ERR_CODE:IOS_OPERATION_TIMEOUT|screenshot");
            return -7;
        }
        if (shotErr || !pngData || pngData.length == 0) {
            lcs_write_err(err_buf, err_buf_len, shotErr ?: @"ERR_CODE:IOS_SCREENSHOT_INVALID");
            return -8;
        }
        uint8_t *copy = (uint8_t *)malloc(pngData.length);
        if (!copy) {
            lcs_write_err(err_buf, err_buf_len, @"Out of memory allocating screenshot buffer");
            return -9;
        }
        memcpy(copy, pngData.bytes, pngData.length);
        *out_buf = copy;
        *out_len = pngData.length;
        return 0;
    }
}

/// 使用 macOS CoreImage 解码原始图片字节（含 HEIC/HEIF/AVIF）并按 EXIF 校正方向后输出 PNG。
/// 返回 0 表示成功；-1 参数错误；-2 尺寸/像素超限；-3 解码或编码失败；-4 内存不足。
int lcs_decode_image_to_png(
    const uint8_t *in_buf,
    size_t in_len,
    uint32_t max_dim,
    uint64_t max_pixels,
    uint8_t **out_buf,
    size_t *out_len
) {
    @autoreleasepool {
        if (!in_buf || in_len == 0 || !out_buf || !out_len) {
            return -1;
        }
        *out_buf = NULL;
        *out_len = 0;

        NSData *data = [NSData dataWithBytesNoCopy:(void *)in_buf length:in_len freeWhenDone:NO];
        if (!data) {
            return -3;
        }
        CIImage *ciImage = [CIImage imageWithData:data
                                          options:@{ kCIImageApplyOrientationProperty: @YES }];
        if (!ciImage) {
            return -3;
        }
        CGRect extent = ciImage.extent;
        if (CGRectIsEmpty(extent) || CGRectIsInfinite(extent)
            || !isfinite(extent.size.width) || !isfinite(extent.size.height)
            || extent.size.width <= 0 || extent.size.height <= 0) {
            return -3;
        }
        uint64_t w = (uint64_t)ceil(extent.size.width);
        uint64_t h = (uint64_t)ceil(extent.size.height);
        if (w == 0 || h == 0) {
            return -3;
        }
        if (w > (uint64_t)max_dim || h > (uint64_t)max_dim || (w * h) > max_pixels) {
            return -2;
        }

        CGColorSpaceRef cs = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
        if (!cs) {
            return -3;
        }
        CIContext *ctx = [CIContext contextWithOptions:@{ kCIContextUseSoftwareRenderer: @YES }];
        NSData *pngData = [ctx PNGRepresentationOfImage:ciImage
                                                 format:kCIFormatRGBA8
                                             colorSpace:cs
                                                options:@{}];
        CGColorSpaceRelease(cs);
        if (!pngData || pngData.length == 0) {
            return -3;
        }
        uint8_t *copy = (uint8_t *)malloc(pngData.length);
        if (!copy) {
            return -4;
        }
        memcpy(copy, pngData.bytes, pngData.length);
        *out_buf = copy;
        *out_len = pngData.length;
        return 0;
    }
}
