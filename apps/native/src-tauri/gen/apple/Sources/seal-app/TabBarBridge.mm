#import "TabBarBridge.h"
#import <UIKit/UIKit.h>
#import <objc/runtime.h>

// SEAL has one web view and one router. UIKit owns tab layout, selection,
// accessibility and the system material. Only the selected index crosses back.
@interface SEALTabBarBridge : NSObject <UITabBarDelegate, WKScriptMessageHandlerWithReply>
@property(nonatomic, weak) WKWebView *page;
@property(nonatomic, strong) UITabBar *bar;
@end

@implementation SEALTabBarBridge

- (instancetype)initWithPage:(WKWebView *)page {
    if (!(self = [super init])) return nil;
    _page = page;
    _bar = [[UITabBar alloc] initWithFrame:CGRectZero];
    _bar.hidden = YES;
    _bar.delegate = self;
    _bar.translatesAutoresizingMaskIntoConstraints = NO;
    [page addSubview:_bar];
    [NSLayoutConstraint activateConstraints:@[
        [_bar.leadingAnchor constraintEqualToAnchor:page.leadingAnchor],
        [_bar.trailingAnchor constraintEqualToAnchor:page.trailingAnchor],
        [_bar.bottomAnchor constraintEqualToAnchor:page.bottomAnchor]
    ]];
    return self;
}

- (void)tabBar:(UITabBar *)bar didSelectItem:(UITabBarItem *)item {
    [self.page callAsyncJavaScript:@"window.dispatchEvent(new CustomEvent('seal-tab', {detail: index}))"
                         arguments:@{@"index": @(item.tag)}
                           inFrame:nil inContentWorld:WKContentWorld.pageWorld completionHandler:nil];
}

- (BOOL)applyState:(NSDictionary *)state {
    NSArray *symbols = @[@"house", @"arrow.up.arrow.down", @"clock.arrow.circlepath", @"ellipsis"];
    NSArray *tabs = state[@"tabs"];
    NSNumber *selected = state[@"selected"];
    if (![tabs isKindOfClass:NSArray.class] || tabs.count != symbols.count ||
        ![selected isKindOfClass:NSNumber.class] || selected.unsignedIntegerValue >= tabs.count)
        return NO;
    for (id title in tabs) {
        if (![title isKindOfClass:NSString.class] || [title length] > 128) return NO;
    }

    UITabBar *bar = self.bar;
    bar.overrideUserInterfaceStyle = [state[@"dark"] isEqual:@YES] ? UIUserInterfaceStyleDark : UIUserInterfaceStyleLight;
    if (!bar.items.count) {
        NSMutableArray *items = [NSMutableArray arrayWithCapacity:symbols.count];
        UIImageSymbolConfiguration *small = [UIImageSymbolConfiguration configurationWithScale:UIImageSymbolScaleSmall];
        for (NSUInteger i = 0; i < symbols.count; i++) {
            UIImage *icon = [UIImage systemImageNamed:symbols[i] withConfiguration:small];
            UITabBarItem *item = [[UITabBarItem alloc] initWithTitle:tabs[i] image:icon tag:(NSInteger)i];
            [items addObject:item];
        }
        bar.items = items;
    }
    for (UITabBarItem *item in bar.items) {
        item.enabled = ![state[@"locked"] isEqual:@YES];
        if (![item.title isEqualToString:tabs[item.tag]]) item.title = tabs[item.tag];
    }
    UITabBarItem *transfers = bar.items[1];
    NSString *badge = state[@"badge"];
    NSString *count = state[@"count"];
    transfers.badgeValue = [badge isKindOfClass:NSString.class] ? badge : nil;
    transfers.accessibilityValue = [count isKindOfClass:NSString.class] ? count : nil;
    UITabBarItem *target = bar.items[selected.unsignedIntegerValue];
    if (bar.selectedItem != target) bar.selectedItem = target;
    return YES;
}

- (void)userContentController:(WKUserContentController *)controller
      didReceiveScriptMessage:(WKScriptMessage *)message
                 replyHandler:(void (^)(id, NSString *))reply {
    if (!message.frameInfo.isMainFrame || message.webView != self.page ||
        ![message.body isKindOfClass:NSDictionary.class]) {
        reply(@0, nil);
        return;
    }
    self.bar.hidden = ![self applyState:message.body];
    if (!self.bar.hidden) {
        [self.page layoutIfNeeded];
        if (CGRectIsEmpty(self.bar.bounds)) self.bar.hidden = YES;
    }
    reply(self.bar.hidden ? @0 : @(CGRectGetHeight(self.bar.bounds)), nil);
}
@end

void installTabBar(WKWebView *page) {
    static char installed;
    if (objc_getAssociatedObject(page, &installed)) return;
    objc_setAssociatedObject(page, &installed, @YES, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    SEALTabBarBridge *bridge = [[SEALTabBarBridge alloc] initWithPage:page];
    [page.configuration.userContentController addScriptMessageHandlerWithReply:bridge
        contentWorld:WKContentWorld.pageWorld name:@"sealTabs"];
    [page evaluateJavaScript:@"window.dispatchEvent(new Event('seal-tabs-ready'))" completionHandler:nil];
}
