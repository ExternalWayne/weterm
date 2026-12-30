#import <Foundation/Foundation.h>
#import <UIKit/UIKit.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>

typedef void (*WetermFolderPickedCallback)(void *context, const char *path, const char *error);

@interface WetermFolderPickerDelegate : NSObject <UIDocumentPickerDelegate>
@property (nonatomic, assign) void *context;
@property (nonatomic, assign) WetermFolderPickedCallback callback;
- (void)finishWithPath:(NSString *)path error:(NSString *)error;
@end

static WetermFolderPickerDelegate *gWetermActiveFolderPicker = nil;

@implementation WetermFolderPickerDelegate

- (void)finishWithPath:(NSString *)path error:(NSString *)error {
  void *context = self.context;
  WetermFolderPickedCallback callback = self.callback;
  self.context = NULL;
  self.callback = NULL;
  gWetermActiveFolderPicker = nil;
  if (callback != NULL) {
    callback(context, path.length > 0 ? path.UTF8String : NULL,
             error.length > 0 ? error.UTF8String : NULL);
  }
}

- (void)documentPicker:(UIDocumentPickerViewController *)controller
didPickDocumentsAtURLs:(NSArray<NSURL *> *)urls {
  NSURL *folderURL = urls.firstObject;
  if (folderURL == nil) {
    [self finishWithPath:nil error:nil];
    return;
  }

  NSString *folderName = folderURL.lastPathComponent;
  if (folderName.length == 0) {
    folderName = @"Upload";
  }
  BOOL accessing = [folderURL startAccessingSecurityScopedResource];

  // Keep the security-scoped access alive until our private staging copy is
  // complete, then hand only the staging path to Rust.
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
    NSFileManager *fileManager = [NSFileManager defaultManager];
    NSString *stagingRoot = [NSTemporaryDirectory() stringByAppendingPathComponent:@"weterm-ios-upload"];
    NSString *container = [stagingRoot stringByAppendingPathComponent:[NSUUID UUID].UUIDString];
    NSString *destination = [container stringByAppendingPathComponent:folderName];
    NSError *copyError = nil;
    BOOL copied = [fileManager createDirectoryAtPath:container
                         withIntermediateDirectories:YES
                                          attributes:nil
                                               error:&copyError];
    if (copied) {
      copied = [fileManager copyItemAtURL:folderURL
                                    toURL:[NSURL fileURLWithPath:destination]
                                    error:&copyError];
    }
    if (!copied) {
      [fileManager removeItemAtPath:container error:nil];
    }
    if (accessing) {
      [folderURL stopAccessingSecurityScopedResource];
    }
    NSString *errorMessage = copied ? nil
        : (copyError.localizedDescription ?: @"Could not copy the selected folder");
    dispatch_async(dispatch_get_main_queue(), ^{
      if (copied) {
        [self finishWithPath:destination error:nil];
      } else {
        [self finishWithPath:nil error:errorMessage];
      }
    });
  });
}

- (void)documentPickerWasCancelled:(UIDocumentPickerViewController *)controller {
  [self finishWithPath:nil error:nil];
}

@end

void weterm_pick_upload_folder(void *context, WetermFolderPickedCallback callback) {
  dispatch_async(dispatch_get_main_queue(), ^{
    if (gWetermActiveFolderPicker != nil) {
      if (callback != NULL) {
        callback(context, NULL, "A folder picker is already open");
      }
      return;
    }

    UIWindow *keyWindow = nil;
    UIWindow *fallbackWindow = nil;
    for (UIScene *scene in UIApplication.sharedApplication.connectedScenes) {
      if (![scene isKindOfClass:[UIWindowScene class]]) {
        continue;
      }
      UIWindowScene *windowScene = (UIWindowScene *)scene;
      for (UIWindow *window in windowScene.windows) {
        if (fallbackWindow == nil) {
          fallbackWindow = window;
        }
        if (window.isKeyWindow) {
          keyWindow = window;
          break;
        }
      }
      if (keyWindow != nil) {
        break;
      }
    }
    if (keyWindow == nil) {
      keyWindow = fallbackWindow;
    }
    UIViewController *presenter = keyWindow.rootViewController;
    while (presenter.presentedViewController != nil) {
      presenter = presenter.presentedViewController;
    }
    if (presenter == nil) {
      if (callback != NULL) {
        callback(context, NULL, "No active window to present the folder picker");
      }
      return;
    }

    WetermFolderPickerDelegate *delegate = [[WetermFolderPickerDelegate alloc] init];
    delegate.context = context;
    delegate.callback = callback;
    gWetermActiveFolderPicker = delegate;

    // Folder import is not supported with asCopy:YES (UIKit raises an
    // exception). Open the folder in place, then copy it while its
    // security-scoped access is active.
    UIDocumentPickerViewController *picker =
        [[UIDocumentPickerViewController alloc] initForOpeningContentTypes:@[UTTypeFolder]];
    picker.delegate = delegate;
    picker.allowsMultipleSelection = NO;
    picker.modalPresentationStyle = UIModalPresentationFullScreen;
    [presenter presentViewController:picker animated:YES completion:nil];
  });
}
