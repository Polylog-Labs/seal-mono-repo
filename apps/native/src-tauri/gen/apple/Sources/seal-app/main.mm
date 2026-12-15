#include "bindings/bindings.h"
#import <UIKit/UIKit.h>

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

static void observeWalletScenes(void) {
    NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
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
                                  if ([view isKindOfClass:SEALPrivacyCover.class]) {
                                      cover = (SEALPrivacyCover *)view;
                                      break;
                                  }
                              }
                              if (active) {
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
