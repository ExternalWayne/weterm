#import <AVFoundation/AVFoundation.h>
#import <UIKit/UIKit.h>

typedef void (*WetermCodeCallback)(void *, const char *, const char *);

// All ownership of the Rust callback stays on the main queue. The serial
// capture queue only starts and stops the camera, which can block for a while.
@interface WetermCodeScanner : UIViewController <AVCaptureMetadataOutputObjectsDelegate>
@property (nonatomic, assign) void *context;
@property (nonatomic, assign) WetermCodeCallback callback;
@property (nonatomic, strong) AVCaptureSession *capture;
@property (nonatomic, strong) AVCaptureVideoPreviewLayer *preview;
@property (nonatomic, strong) dispatch_queue_t cameraQueue;
@property (nonatomic, strong) UILabel *hint;
@end

static WetermCodeScanner *activeScanner;

@implementation WetermCodeScanner

- (void)finish:(NSString *)code error:(NSString *)error {
    WetermCodeCallback callback = self.callback;
    if (!callback) return;
    void *context = self.context;
    self.callback = NULL;
    self.context = NULL;
    AVCaptureSession *capture = self.capture;
    if (capture) dispatch_async(self.cameraQueue, ^{ [capture stopRunning]; });
    void (^done)(void) = ^{
        activeScanner = nil;
        callback(context, code.UTF8String, error.UTF8String);
    };
    if (self.presentingViewController && !self.isBeingDismissed) {
        [self dismissViewControllerAnimated:YES completion:done];
    } else {
        done();
    }
}

- (void)cancel {
    [self finish:nil error:nil];
}

- (void)viewDidLoad {
    [super viewDidLoad];
    self.view.backgroundColor = UIColor.blackColor;
    self.cameraQueue = dispatch_queue_create("com.weterm.ios.scan", DISPATCH_QUEUE_SERIAL);
    self.capture = [AVCaptureSession new];
    self.preview = [AVCaptureVideoPreviewLayer layerWithSession:self.capture];
    self.preview.videoGravity = AVLayerVideoGravityResizeAspectFill;
    [self.view.layer addSublayer:self.preview];

    UIButton *cancel = [UIButton buttonWithType:UIButtonTypeSystem];
    cancel.configuration = [UIButtonConfiguration filledButtonConfiguration];
    [cancel setTitle:@"取消" forState:UIControlStateNormal];
    [cancel addTarget:self action:@selector(cancel) forControlEvents:UIControlEventTouchUpInside];
    cancel.translatesAutoresizingMaskIntoConstraints = NO;
    [self.view addSubview:cancel];

    self.hint = [UILabel new];
    self.hint.translatesAutoresizingMaskIntoConstraints = NO;
    self.hint.text = @"请扫描 Mac 设置中的 WeTerm 配对码";
    self.hint.textColor = UIColor.whiteColor;
    self.hint.textAlignment = NSTextAlignmentCenter;
    self.hint.numberOfLines = 0;
    self.hint.backgroundColor = [UIColor.blackColor colorWithAlphaComponent:0.7];
    self.hint.layer.cornerRadius = 12;
    self.hint.clipsToBounds = YES;
    [self.view addSubview:self.hint];
    UILayoutGuide *safe = self.view.safeAreaLayoutGuide;
    [NSLayoutConstraint activateConstraints:@[
        [cancel.leadingAnchor constraintEqualToAnchor:safe.leadingAnchor constant:16],
        [cancel.topAnchor constraintEqualToAnchor:safe.topAnchor constant:12],
        [cancel.heightAnchor constraintGreaterThanOrEqualToConstant:44],
        [self.hint.leadingAnchor constraintEqualToAnchor:safe.leadingAnchor constant:20],
        [self.hint.trailingAnchor constraintEqualToAnchor:safe.trailingAnchor constant:-20],
        [self.hint.bottomAnchor constraintEqualToAnchor:safe.bottomAnchor constant:-30],
        [self.hint.heightAnchor constraintGreaterThanOrEqualToConstant:56],
    ]];
}

- (void)viewDidLayoutSubviews {
    [super viewDidLayoutSubviews];
    self.preview.frame = self.view.bounds;
    UIInterfaceOrientation orientation = self.view.window.windowScene.interfaceOrientation;
    CGFloat angle = 90;
    if (orientation == UIInterfaceOrientationLandscapeLeft) angle = 0;
    if (orientation == UIInterfaceOrientationLandscapeRight) angle = 180;
    if (orientation == UIInterfaceOrientationPortraitUpsideDown) angle = 270;
    AVCaptureConnection *connection = self.preview.connection;
    if (@available(iOS 17.0, *)) {
        if ([connection isVideoRotationAngleSupported:angle]) connection.videoRotationAngle = angle;
    } else if (connection.isVideoOrientationSupported && orientation != UIInterfaceOrientationUnknown) {
        connection.videoOrientation = (AVCaptureVideoOrientation)orientation;
    }
}

- (void)viewDidAppear:(BOOL)animated {
    [super viewDidAppear:animated];
    if (!self.callback || self.capture.inputs.count) return;
    AVCaptureDevice *device = [AVCaptureDevice defaultDeviceWithMediaType:AVMediaTypeVideo];
    AVCaptureDeviceInput *input = device ? [AVCaptureDeviceInput deviceInputWithDevice:device error:nil] : nil;
    AVCaptureMetadataOutput *output = [AVCaptureMetadataOutput new];
    if (!input || ![self.capture canAddInput:input]) {
        [self finish:nil error:@"相机不可用，请粘贴配对码。"];
        return;
    }
    [self.capture addInput:input];
    if (![self.capture canAddOutput:output]) {
        [self finish:nil error:@"无法启动扫码，请粘贴配对码。"];
        return;
    }
    [self.capture addOutput:output];
    if (![output.availableMetadataObjectTypes containsObject:AVMetadataObjectTypeQRCode]) {
        [self finish:nil error:@"相机不支持扫码，请粘贴配对码。"];
        return;
    }
    output.metadataObjectTypes = @[AVMetadataObjectTypeQRCode];
    [output setMetadataObjectsDelegate:self queue:dispatch_get_main_queue()];
    AVCaptureSession *capture = self.capture;
    dispatch_async(self.cameraQueue, ^{ [capture startRunning]; });
}

- (void)viewDidDisappear:(BOOL)animated {
    [super viewDidDisappear:animated];
    if (self.isBeingDismissed || !self.presentingViewController) [self cancel];
}

- (void)captureOutput:(AVCaptureOutput *)output
  didOutputMetadataObjects:(NSArray<__kindof AVMetadataObject *> *)objects
  fromConnection:(AVCaptureConnection *)connection {
    for (AVMetadataMachineReadableCodeObject *object in objects) {
        NSString *code = object.stringValue;
        if (([code hasPrefix:@"WT1."] || [code hasPrefix:@"WT2."]) && code.length <= 1024) {
            [self finish:code error:nil];
            return;
        }
        self.hint.text = @"未识别，请对准 WeTerm 配对码";
    }
}

- (void)presentScanner {
    UIViewController *presenter = nil;
    for (UIScene *scene in UIApplication.sharedApplication.connectedScenes) {
        if (![scene isKindOfClass:UIWindowScene.class] ||
            scene.activationState != UISceneActivationStateForegroundActive) continue;
        presenter = ((UIWindowScene *)scene).keyWindow.rootViewController;
        if (presenter) break;
    }
    while (presenter.presentedViewController) presenter = presenter.presentedViewController;
    if (!presenter.view.window || presenter.isBeingDismissed) {
        [self finish:nil error:@"未找到可用窗口，请重试。"];
        return;
    }
    self.modalPresentationStyle = UIModalPresentationFullScreen;
    [presenter presentViewController:self animated:YES completion:nil];
}

@end

void weterm_scan_desktop_code(void *context, WetermCodeCallback callback) {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (activeScanner) {
            callback(context, NULL, "扫码窗口已经打开。");
            return;
        }
        activeScanner = [WetermCodeScanner new];
        activeScanner.context = context;
        activeScanner.callback = callback;
        [AVCaptureDevice requestAccessForMediaType:AVMediaTypeVideo completionHandler:^(BOOL granted) {
            dispatch_async(dispatch_get_main_queue(), ^{
                if (granted) [activeScanner presentScanner];
                else [activeScanner finish:nil error:@"未获相机权限，请在系统设置中允许访问相机，或粘贴配对码。"];
            });
        }];
    });
}
