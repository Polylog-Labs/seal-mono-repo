#include "bindings/bindings.h"
#import "GlassTabs.h"
#import <UIKit/UIKit.h>
#import <WebKit/WebKit.h>

// Only the wallet web view owns the page indicator. Leave UIKit sheets,
// scrolling, bounce and gesture recognizers alone.
static void hidePageIndicators(UIView *view) {
    if ([view isKindOfClass:WKWebView.class]) {
        installGlassTabs((WKWebView *)view);
        UIScrollView *page = ((WKWebView *)view).scrollView;
        page.showsVerticalScrollIndicator = NO;
        page.showsHorizontalScrollIndicator = NO;
        return;
    }
    for (UIView *child in view.subviews)
        hidePageIndicators(child);
}

// A UIKit cover is committed synchronously, before the app switcher takes its
// snapshot. This also works over a busy or suspended WebKit process. Tao owns
// the scene delegate and the window, so observe the public scene notifications.
@interface SEALPrivacyCover : UIView
@end

@implementation SEALPrivacyCover
- (instancetype)initWithFrame:(CGRect)frame {
    if ((self = [super initWithFrame:frame])) {
        self.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
        self.backgroundColor = [UIColor colorNamed:@"LaunchBackground"] ?: UIColor.systemBackgroundColor;
        self.accessibilityViewIsModal = YES;
        UIImageView *mark = [[UIImageView alloc] initWithImage:[UIImage imageNamed:@"LaunchLogo"]];
        mark.contentMode = UIViewContentModeScaleAspectFit;
        mark.frame = CGRectMake(0, 0, 90, 90);
        mark.center = CGPointMake(CGRectGetMidX(self.bounds), CGRectGetMidY(self.bounds));
        mark.autoresizingMask = UIViewAutoresizingFlexibleLeftMargin | UIViewAutoresizingFlexibleRightMargin |
                                UIViewAutoresizingFlexibleTopMargin | UIViewAutoresizingFlexibleBottomMargin;
        [self addSubview:mark];
    }
    return self;
}
@end

// Keep the storyboard artwork in place while WebKit starts. A launch cover
// is never the privacy cover. A late first frame must not expose a scene
// while Face ID is up or iOS is taking the app switcher snapshot.
static const NSInteger launchTag = 0x5345414C; // "SEAL", see first_frame in lib.rs

static void observeWalletScenes(void) {
    NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
    [center addObserverForName:UIWindowDidBecomeVisibleNotification
                        object:nil
                         queue:nil
                    usingBlock:^(NSNotification *note) {
                      UIWindow *window = note.object;
                      if (window.windowLevel != UIWindowLevelNormal || !window.rootViewController)
                          return;
                      hidePageIndicators(window.rootViewController.viewIfLoaded);
                      static dispatch_once_t once;
                      dispatch_once(&once, ^{
                        SEALPrivacyCover *launch = [[SEALPrivacyCover alloc] initWithFrame:window.bounds];
                        launch.tag = launchTag;
                        [window addSubview:launch];
                        // A bridge failure must not obscure WebKit's error or reload controls.
                        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 7 * NSEC_PER_SEC),
                                       dispatch_get_main_queue(), ^{
                                         [launch removeFromSuperview];
                                       });
                      });
                    }];
    for (NSNotificationName name in @[
             UISceneWillDeactivateNotification, UISceneDidEnterBackgroundNotification,
             UISceneDidActivateNotification
         ]) {
        [center addObserverForName:name
                            object:nil
                             queue:nil
                        usingBlock:^(NSNotification *note) {
                          if (![note.object isKindOfClass:UIWindowScene.class])
                              return;
                          UIWindowScene *scene = note.object;
                          BOOL active = [note.name isEqualToString:UISceneDidActivateNotification];
                          for (UIWindow *window in scene.windows) {
                              if (window.windowLevel != UIWindowLevelNormal || !window.rootViewController)
                                  continue;
                              SEALPrivacyCover *cover = nil;
                              for (UIView *view in window.subviews) {
                                  if ([view isKindOfClass:SEALPrivacyCover.class] && view.tag != launchTag) {
                                      cover = (SEALPrivacyCover *)view;
                                      break;
                                  }
                              }
                              if (active) {
                                  hidePageIndicators(window.rootViewController.viewIfLoaded);
                                  [cover removeFromSuperview];
                              } else if (cover) {
                                  [window bringSubviewToFront:cover];
                              } else {
                                  [window addSubview:[[SEALPrivacyCover alloc] initWithFrame:window.bounds]];
                              }
                          }
                        }];
    }
}

int main(int argc, char *argv[]) {
    @autoreleasepool {
        observeWalletScenes();
    }
    ffi::start_app();
    return 0;
}
