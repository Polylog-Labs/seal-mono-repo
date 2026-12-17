#import "GlassTabs.h"
#import <UIKit/UIKit.h>
#import <objc/runtime.h>

// The page owns routing, localization and badges. This view only draws the
// controls and forwards a bounded tab index to the existing button handler.
@interface SEALGlassTabs : UIVisualEffectView <WKScriptMessageHandlerWithReply>
@property(nonatomic, weak) WKWebView *page;
@property(nonatomic) UIStackView *stack;
@property(nonatomic) UIView *selection;
@property(nonatomic) NSInteger current;
@property(nonatomic) UILabel *badge;
@end

@implementation SEALGlassTabs

- (instancetype)initWithPage:(WKWebView *)page {
    UIVisualEffect *effect = [UIBlurEffect effectWithStyle:UIBlurEffectStyleSystemMaterial];
#if __IPHONE_OS_VERSION_MAX_ALLOWED >= 260000
    if (@available(iOS 26.0, *)) {
        effect = [UIGlassEffect effectWithStyle:UIGlassEffectStyleRegular];
    }
#endif
    if (!(self = [super initWithEffect:effect])) return nil;
    _page = page;
    _current = NSNotFound;
    self.hidden = YES;
#if __IPHONE_OS_VERSION_MAX_ALLOWED >= 260000
    if (@available(iOS 26.0, *)) {
        self.cornerConfiguration = UICornerConfiguration.capsuleConfiguration;
    } else
#endif
    {
        self.clipsToBounds = YES;
        self.layer.cornerRadius = 32;
    }
    _selection = [[UIView alloc] init];
    _selection.backgroundColor = [UIColor.labelColor colorWithAlphaComponent:0.07];
    _selection.userInteractionEnabled = NO;
    [self.contentView addSubview:_selection];
    _stack = [[UIStackView alloc] init];
    _stack.distribution = UIStackViewDistributionFillEqually;
    [self.contentView addSubview:_stack];
    for (NSString *symbol in @[@"house", @"arrow.up.arrow.down", @"clock.arrow.circlepath", @"ellipsis"]) {
        UIButtonConfiguration *config = [UIButtonConfiguration plainButtonConfiguration];
        config.image = [UIImage systemImageNamed:symbol];
        config.preferredSymbolConfigurationForImage = [UIImageSymbolConfiguration
            configurationWithPointSize:17 weight:UIImageSymbolWeightRegular];
        config.imagePlacement = NSDirectionalRectEdgeTop;
        config.imagePadding = 3;
        config.contentInsets = NSDirectionalEdgeInsetsMake(2, 1, 2, 1);
        config.titleLineBreakMode = NSLineBreakByClipping;
        UIButton *button = [UIButton buttonWithConfiguration:config primaryAction:nil];
        button.titleLabel.adjustsFontSizeToFitWidth = YES;
        button.titleLabel.minimumScaleFactor = 0.76;
        button.tag = _stack.arrangedSubviews.count;
        button.accessibilityIdentifier = [NSString stringWithFormat:@"seal-tab-%ld", (long)button.tag];
        [button addTarget:self action:@selector(tapped:) forControlEvents:UIControlEventTouchUpInside];
        [_stack addArrangedSubview:button];
    }
    _badge = [[UILabel alloc] init];
    _badge.font = [UIFont systemFontOfSize:10 weight:UIFontWeightBold];
    _badge.textColor = UIColor.whiteColor;
    _badge.backgroundColor = UIColor.systemBlueColor;
    _badge.textAlignment = NSTextAlignmentCenter;
    _badge.layer.cornerRadius = 8;
    _badge.clipsToBounds = YES;
    _badge.isAccessibilityElement = NO;
    [self.contentView addSubview:_badge];
    return self;
}

- (void)tapped:(UIButton *)sender {
    [self.page callAsyncJavaScript:@"window.dispatchEvent(new CustomEvent('seal-tab', {detail: index}))"
                        arguments:@{@"index": @(sender.tag)}
                          inFrame:nil inContentWorld:WKContentWorld.pageWorld completionHandler:nil];
}

- (void)layoutSubviews {
    [super layoutSubviews];
    self.stack.frame = CGRectInset(self.bounds, 4, 4);
    [self.stack layoutIfNeeded];
    UIView *transfers = self.stack.arrangedSubviews[1];
    self.badge.frame = CGRectMake(CGRectGetMidX(transfers.frame) + 11, 6,
                                  MAX(16, self.badge.intrinsicContentSize.width + 6), 16);
    if (self.current == NSNotFound) return;
    UIView *target = self.stack.arrangedSubviews[self.current];
    self.selection.frame = [target convertRect:target.bounds toView:self.contentView];
    self.selection.layer.cornerRadius = self.selection.bounds.size.height / 2;
}

- (void)userContentController:(WKUserContentController *)controller
      didReceiveScriptMessage:(WKScriptMessage *)message
                 replyHandler:(void (^)(id, NSString *))reply {
    if (!message.frameInfo.isMainFrame || message.webView != self.page ||
        ![message.body isKindOfClass:NSDictionary.class]) {
        reply(@NO, nil);
        return;
    }
    NSDictionary *state = message.body;
    NSArray *tabs = state[@"tabs"];
    NSNumber *selected = state[@"selected"];
    if (![tabs isKindOfClass:NSArray.class] || tabs.count != self.stack.arrangedSubviews.count ||
        ![selected isKindOfClass:NSNumber.class] || selected.unsignedIntegerValue >= tabs.count) {
        self.hidden = YES;
        reply(@NO, nil);
        return;
    }
    for (id title in tabs) {
        if (![title isKindOfClass:NSString.class] || [title length] > 128) {
            self.hidden = YES;
            reply(@NO, nil);
            return;
        }
    }
    BOOL dark = [state[@"dark"] isEqual:@YES];
    self.overrideUserInterfaceStyle = dark ? UIUserInterfaceStyleDark : UIUserInterfaceStyleLight;
    CGFloat width = MIN(500, self.page.bounds.size.width - 32);
    CGFloat bottom = MAX(12, self.page.safeAreaInsets.bottom - 10);
    self.frame = CGRectMake((self.page.bounds.size.width - width) / 2,
                            self.page.bounds.size.height - bottom - 64, width, 64);
    BOOL animate = !self.hidden && self.current != selected.integerValue && !UIAccessibilityIsReduceMotionEnabled();
    self.current = selected.integerValue;
    for (UIButton *button in self.stack.arrangedSubviews) {
        BOOL active = button.tag == self.current;
        NSString *title = tabs[button.tag];
        UIButtonConfiguration *config = button.configuration;
        config.baseForegroundColor = active ? UIColor.systemBlueColor : [UIColor.labelColor colorWithAlphaComponent:0.8];
        config.attributedTitle = [[NSAttributedString alloc] initWithString:title attributes:@{
            NSFontAttributeName: [UIFont systemFontOfSize:11 weight:UIFontWeightSemibold]
        }];
        button.configuration = config;
        button.accessibilityLabel = title;
        button.accessibilityTraits = UIAccessibilityTraitButton | (active ? UIAccessibilityTraitSelected : 0);
    }
    UIButton *transfers = (UIButton *)self.stack.arrangedSubviews[1];
    NSString *badge = state[@"badge"];
    self.badge.text = [badge isKindOfClass:NSString.class] ? badge : nil;
    self.badge.hidden = !self.badge.text.length;
    NSString *count = state[@"count"];
    transfers.accessibilityValue = [count isKindOfClass:NSString.class] ? count : nil;
    [self setNeedsLayout];
    if (animate) {
        [UIView animateWithDuration:0.28 delay:0 usingSpringWithDamping:0.88 initialSpringVelocity:0
                            options:UIViewAnimationOptionBeginFromCurrentState | UIViewAnimationOptionAllowUserInteraction
                         animations:^{ [self layoutIfNeeded]; } completion:nil];
    }
    self.hidden = NO;
    reply(@YES, nil);
}
@end

void installGlassTabs(WKWebView *page) {
    static char installed;
    if (objc_getAssociatedObject(page, &installed)) return;
    objc_setAssociatedObject(page, &installed, @YES, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    SEALGlassTabs *tabs = [[SEALGlassTabs alloc] initWithPage:page];
    [page addSubview:tabs];
    [page.configuration.userContentController addScriptMessageHandlerWithReply:tabs
        contentWorld:WKContentWorld.pageWorld name:@"sealTabs"];
    [page evaluateJavaScript:@"window.dispatchEvent(new Event('seal-tabs-ready'))" completionHandler:nil];
}
