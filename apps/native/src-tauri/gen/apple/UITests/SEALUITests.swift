import UIKit
import XCTest

/// A fresh simulator with no saved accounts. No credentials, permissions or
/// funds are needed. The benchmark exports synthetic proof data.
final class SEALUITests: XCTestCase {
  @MainActor
  private func capture(_ name: String) {
    let image = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
    image.name = name
    image.lifetime = .keepAlways
    add(image)
  }

  @MainActor
  private func checkTarget(_ element: XCUIElement, _ name: String) {
    XCTAssertTrue(element.waitForExistence(timeout: 5), name)
    XCTAssertTrue(element.wait(for: \.isHittable, toEqual: true, timeout: 5), name)
    let frame = element.frame
    XCTAssertGreaterThanOrEqual(frame.height, 44, name)
    XCTAssertGreaterThanOrEqual(frame.width, 44, name)
  }

  @MainActor
  private func reveal(_ element: XCUIElement, in page: XCUIElement) {
    XCTAssertTrue(element.waitForExistence(timeout: 10))
    // Larger Text can add several screens between settings sections on an SE.
    for _ in 0..<28 {
      if element.isHittable && element.frame.midY < page.frame.maxY - 96 {
        return
      }
      let from = page.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.73))
      let to = page.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.32))
      from.press(forDuration: 0.05, thenDragTo: to, withVelocity: .slow, thenHoldForDuration: 0.2)
    }
    XCTAssertTrue(element.isHittable)
  }

  @MainActor
  private func launchAtWelcome() -> (XCUIApplication, XCUIElement, XCUIElement) {
    continueAfterFailure = false
    XCUIDevice.shared.orientation = .portrait
    let app = XCUIApplication()
    app.launchArguments = ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
    app.launch()
    let page = app.webViews.firstMatch
    XCTAssertTrue(page.waitForExistence(timeout: 20))
    let start = page.buttons["Get started"].firstMatch
    XCTAssertTrue(start.waitForExistence(timeout: 20))
    // WKWebView can publish the accessibility label one frame before
    // the control has an actionable frame.
    XCTAssertTrue(start.wait(for: \.isHittable, toEqual: true, timeout: 5))
    return (app, page, start)
  }

  // Opt in on a disposable simulator. This flow saves a throwaway account.
  #if SEAL_PIN_TEST && targetEnvironment(simulator)
    @MainActor
    func testPinRoundTrip() throws {
      let (app, page, start) = launchAtWelcome()
      defer { app.terminate() }
      start.tap()
      func enter(_ text: String) {
        for digit in text {
          let key = page.buttons[String(digit)].firstMatch
          XCTAssertTrue(key.wait(for: \.isHittable, toEqual: true, timeout: 8))
          key.tap()
        }
      }
      let pin = "017294"
      enter(pin)
      enter(pin)
      let later = page.buttons["Do this later"].firstMatch
      XCTAssertTrue(later.waitForExistence(timeout: 30))
      later.tap()
      XCTAssertTrue(later.waitForNonExistence(timeout: 8))
      app.terminate()
      app.launch()
      let forgot = page.buttons["Forgot PIN? Restore account"].firstMatch
      XCTAssertTrue(forgot.waitForExistence(timeout: 30))
      enter("987654")
      XCTAssertTrue(
        page.staticTexts["Incorrect PIN. Try again."].firstMatch.waitForExistence(timeout: 15))
      enter(pin)
      XCTAssertTrue(forgot.waitForNonExistence(timeout: 20))
    }
  #endif

  @MainActor
  func testPinSetupAndMismatch() throws {
    #if targetEnvironment(simulator)
      let (app, page, start) = launchAtWelcome()
      defer { app.terminate() }
      start.tap()
      let zero = page.buttons["0"].firstMatch
      checkTarget(zero, "0")
      capture("Choose a PIN")
      zero.tap()
      let delete = page.buttons["Delete digit"].firstMatch
      checkTarget(delete, "Delete digit")
      delete.tap()
      for digit in "012345" {
        page.buttons[String(digit)].firstMatch.tap()
      }
      XCTAssertTrue(page.staticTexts["Confirm your PIN"].firstMatch.waitForExistence(timeout: 5))
      for digit in "012346" {
        page.buttons[String(digit)].firstMatch.tap()
      }
      XCTAssertTrue(
        page.staticTexts["The PINs didn’t match. Try again."].firstMatch.waitForExistence(
          timeout: 5))
      XCTAssertFalse(app.keyboards.firstMatch.exists)
    #else
      throw XCTSkip("Use an empty iPhone simulator.")
    #endif
  }

  @MainActor
  func testWelcomeAndNavigation() throws {
    #if targetEnvironment(simulator)
      let device = XCUIDevice.shared
      defer { device.orientation = .portrait }

      let (app, page, start) = launchAtWelcome()
      XCTAssertTrue(page.buttons["Quick settings"].firstMatch.isHittable)
      // WKWebView can give a link the accessibility frame of just its text.
      for name in ["SEAL home", "Privacy policy", "Terms of service"] {
        checkTarget(page.links[name].firstMatch, name)
      }
      let tabs = app.tabBars.firstMatch
      XCTAssertTrue(tabs.waitForExistence(timeout: 10))
      XCTAssertEqual(tabs.buttons.count, 4)
      for name in ["Overview", "Transfers", "Activity", "More"] {
        let tab = tabs.buttons[name].firstMatch
        checkTarget(tab, name)
        XCTAssertEqual(tab.isSelected, name == "Overview", name)
      }
      capture("Welcome")

      // WKWebView must expose dialog openers as buttons to assistive technology.
      let swap = page.buttons["Swap"].firstMatch
      XCTAssertTrue(swap.wait(for: \.isHittable, toEqual: true, timeout: 5))
      swap.tap()
      for name in ["Swap settings", "Swap from", "Swap to"] {
        XCTAssertTrue(page.buttons[name].firstMatch.waitForExistence(timeout: 10), name)
      }
      capture("Swap")
      tabs.buttons["Overview"].firstMatch.tap()
      XCTAssertTrue(start.wait(for: \.isHittable, toEqual: true, timeout: 5))

      // WKWebView uses a tauri://localhost origin. Only bundled networks
      // belong here. No developer links, credentials or funding are needed.
      let controls = page.descendants(matching: .any)
      let network = page.buttons["Network: Sepolia"].firstMatch
      XCTAssertTrue(network.waitForExistence(timeout: 5))
      network.tap()
      let sandbox = controls.matching(NSPredicate(format: "label CONTAINS 'Demo funds'")).firstMatch
      XCTAssertTrue(sandbox.waitForExistence(timeout: 5))
      XCTAssertFalse(
        controls.matching(NSPredicate(format: "label CONTAINS 'Devnet fork'")).firstMatch.exists)
      sandbox.tap()
      let demo = page.buttons["Network: Sandbox"].firstMatch
      XCTAssertTrue(demo.waitForExistence(timeout: 10))
      // WebKit exposes an aria-pressed toggle to iOS as a switch.
      let hide = page.switches["Hide balance"].firstMatch
      // The rolling wheels expose a single dollar amount to VoiceOver.
      let amount = controls.matching(
        NSPredicate(format: "label BEGINSWITH 'Your example balance $31,'")
      ).firstMatch
      XCTAssertTrue(hide.wait(for: \.isHittable, toEqual: true, timeout: 5))
      XCTAssertTrue(amount.waitForExistence(timeout: 5))
      capture("Demo")
      hide.tap()
      XCTAssertTrue(amount.waitForNonExistence(timeout: 5))
      let show = page.switches["Show balance"].firstMatch
      XCTAssertTrue(show.waitForExistence(timeout: 5))
      show.tap()
      XCTAssertTrue(amount.waitForExistence(timeout: 5))
      // The privacy cover must leave the wallet usable after returning.
      device.press(.home)
      XCTAssertTrue(
        app.wait(for: .runningBackground, timeout: 5) || app.state == .runningBackgroundSuspended)
      app.activate()
      XCTAssertTrue(hide.wait(for: \.isHittable, toEqual: true, timeout: 10))
      XCTAssertTrue(amount.waitForExistence(timeout: 5))
      demo.tap()
      let testnet = controls.matching(NSPredicate(format: "label CONTAINS 'Test funds'")).firstMatch
      XCTAssertTrue(testnet.waitForExistence(timeout: 5))
      testnet.tap()
      XCTAssertTrue(start.wait(for: \.isHittable, toEqual: true, timeout: 10))

      start.tap()
      let goBack = page.buttons["Back"].firstMatch
      XCTAssertTrue(goBack.waitForExistence(timeout: 5))
      XCTAssertTrue(goBack.wait(for: \.isHittable, toEqual: true, timeout: 5))
      capture("Create")
      let ownWords = "Advanced: use my own recovery words"
      let disclosure = page.buttons[ownWords].firstMatch
      reveal(disclosure, in: page)
      checkTarget(disclosure, ownWords)
      disclosure.tap()
      let words = controls.matching(
        NSPredicate(format: "label == '24 recovery words (BIP39), in order'")
      ).firstMatch
      XCTAssertTrue(words.waitForExistence(timeout: 5))
      if !goBack.isHittable { page.swipeDown() }
      XCTAssertTrue(goBack.wait(for: \.isHittable, toEqual: true, timeout: 5))
      goBack.tap()
      XCTAssertTrue(start.waitForExistence(timeout: 5))
      device.orientation = .landscapeLeft
      XCTAssertTrue(start.wait(for: \.isHittable, toEqual: true, timeout: 5))
      XCTAssertGreaterThan(page.frame.width, page.frame.height)
      capture("Landscape")
      device.orientation = .portrait
      let more = tabs.buttons["More"].firstMatch
      XCTAssertTrue(more.wait(for: \.isHittable, toEqual: true, timeout: 5))
      XCTAssertGreaterThan(more.frame.midY, page.frame.midY)
      more.tap()
      XCTAssertTrue(page.buttons["Proof of funds"].firstMatch.waitForExistence(timeout: 5))
      let settings = page.buttons["Settings"].firstMatch
      XCTAssertTrue(settings.wait(for: \.isHittable, toEqual: true, timeout: 5))
      capture("More")
      settings.tap()
      XCTAssertTrue(page.staticTexts["Appearance"].firstMatch.waitForExistence(timeout: 5))
      // Settings also offers a round trip without any wallet or real transaction.
      let tryDemo = page.buttons["Try sandbox"].firstMatch
      reveal(tryDemo, in: page)
      checkTarget(tryDemo, "Try sandbox")
      tryDemo.tap()
      XCTAssertTrue(demo.waitForExistence(timeout: 10))
      XCTAssertTrue(amount.waitForExistence(timeout: 5))
      let send = page.buttons["Send"].firstMatch
      reveal(send, in: page)
      checkTarget(send, "Send")
      send.tap()
      XCTAssertTrue(page.buttons["Review transfer"].firstMatch.waitForExistence(timeout: 10))
      // The Send shortcut changes the route without a tap on the bar.
      let transfers = tabs.buttons["Transfers"].firstMatch
      XCTAssertTrue(transfers.wait(for: \.isSelected, toEqual: true, timeout: 5))
      capture("DemoSend")
      more.tap()
      XCTAssertTrue(settings.wait(for: \.isHittable, toEqual: true, timeout: 5))
      settings.tap()
      let back = page.buttons["Switch to Sepolia"].firstMatch
      reveal(back, in: page)
      checkTarget(back, "Switch to Sepolia")
      back.tap()
      XCTAssertTrue(start.wait(for: \.isHittable, toEqual: true, timeout: 10))
      XCTAssertFalse(amount.exists)
      more.tap()
      XCTAssertTrue(settings.wait(for: \.isHittable, toEqual: true, timeout: 5))
      settings.tap()
      let help = page.links["Learn more"].firstMatch
      reveal(help, in: page)
      checkTarget(help, "Learn more")
      let advanced = page.descendants(matching: .any).matching(
        NSPredicate(format: "label == 'Advanced'")
      ).firstMatch
      reveal(advanced, in: page)
      advanced.tap()
      let run = page.buttons["Run proof benchmark"].firstMatch
      reveal(run, in: page)
      run.tap()
      let stop = page.buttons["Stop after current proof"].firstMatch
      if stop.waitForExistence(timeout: 4) {
        stop.tap()
      }
      let export = page.buttons["Export proofs and timings"].firstMatch
      XCTAssertTrue(export.waitForExistence(timeout: 50))
      reveal(export, in: page)
      export.tap()
      let files = app.cells["Save to Files"].firstMatch
      XCTAssertTrue(files.waitForExistence(timeout: 10))
      XCTAssertTrue(files.wait(for: \.isHittable, toEqual: true, timeout: 5))
      capture("Share")
      // With Larger Text the share sheet can fill the entire display.
      let dismiss = app.buttons["Close"].firstMatch
      if dismiss.isHittable {
        dismiss.tap()
      } else {
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.17)).tap()
      }
      XCTAssertTrue(files.waitForNonExistence(timeout: 5))
      XCTAssertTrue(export.wait(for: \.isHittable, toEqual: true, timeout: 5))
      tabs.buttons["Overview"].firstMatch.tap()
      XCTAssertTrue(start.waitForExistence(timeout: 5))
    #else
      throw XCTSkip("Use an empty iPhone simulator.")
    #endif
  }
}
