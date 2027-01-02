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
      // Settings keeps its scroll position when returning from the share sheet.
      // Leave room for both the fixed header and the floating tab bar.
      let y = element.frame.midY
      let above = y < page.frame.minY + 96
      if !above && y < page.frame.maxY - 96 && element.isHittable {
        return
      }
      let from = page.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: above ? 0.32 : 0.73))
      let to = page.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: above ? 0.73 : 0.32))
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
    let start = page.buttons["Create account"].firstMatch
    XCTAssertTrue(start.waitForExistence(timeout: 20))
    // WKWebView can publish the accessibility label one frame before
    // the control has an actionable frame.
    XCTAssertTrue(start.wait(for: \.isHittable, toEqual: true, timeout: 5))
    return (app, page, start)
  }

  #if SEAL_NETWORK_TEST && targetEnvironment(simulator)
    @MainActor
    func testNetworkSwitch() {
      func switchTo(_ next: String, from current: String, on page: XCUIElement) {
        let picker = page.buttons["Network: " + current].firstMatch
        checkTarget(picker, current)
        picker.tap()
        let options = page.descendants(matching: .any)
        let item = options.matching(NSPredicate(format: "label BEGINSWITH %@", next)).firstMatch
        XCTAssertTrue(item.waitForExistence(timeout: 10), next)
        XCTAssertTrue(item.wait(for: \.isHittable, toEqual: true, timeout: 5), next)
        capture("Choose " + next)
        item.tap()
        checkTarget(page.buttons["Network: " + next].firstMatch, next)
      }
      let (app, page, _) = launchAtWelcome()
      switchTo("Ethereum", from: "Sepolia", on: page)
      switchTo("Base", from: "Ethereum", on: page)
      app.terminate()
      // Wait for the new WebView and the welcome screen before checking
      // the saved selection, just as on the first launch.
      let (reopened, restored, _) = launchAtWelcome()
      defer { reopened.terminate() }
      capture("Base after relaunch")

      // Check both the current network and a different network without creating an account.
      for network in ["Base", "Ethereum"] {
        let visit = restored.buttons["View pool activity on " + network].firstMatch
        checkTarget(visit, network)
        visit.tap()
        checkTarget(restored.buttons["Network: " + network].firstMatch, network)
        let activity = restored.switches["Pool activity"].firstMatch
        XCTAssertTrue(activity.waitForExistence(timeout: 10))
        XCTAssertEqual(activity.value as? String, "1")
        let overview = reopened.tabBars.firstMatch.buttons["Overview"].firstMatch
        XCTAssertTrue(overview.wait(for: \.isHittable, toEqual: true, timeout: 10))
        overview.tap()
        XCTAssertTrue(restored.buttons["Create account"].firstMatch.waitForExistence(timeout: 10))
      }
      switchTo("Sepolia", from: "Ethereum", on: restored)
    }
  #endif

  // Capture only the built-in sandbox, with no account or recovery data.
  #if SEAL_STORE_SCREENSHOTS && targetEnvironment(simulator)
    @MainActor
    func testStoreScreenshots() {
      let (app, page, _) = launchAtWelcome()
      defer { app.terminate() }
      let tabs = app.tabBars.firstMatch
      let controls = page.descendants(matching: .any)
      func snapshot(_ name: String, after element: XCUIElement) {
        XCTAssertTrue(element.waitForExistence(timeout: 40), name)
        // Allow the balance animation and page transition to settle.
        RunLoop.current.run(until: Date(timeIntervalSinceNow: 1))
        capture(name)
      }
      func navigate(_ name: String, sidebar: String? = nil) {
        let button = tabs.exists ? tabs.buttons[name] : page.buttons[sidebar ?? name]
        XCTAssertTrue(button.firstMatch.wait(for: \.isHittable, toEqual: true, timeout: 10))
        button.firstMatch.tap()
      }
      page.buttons["Try sandbox mode"].firstMatch.tap()
      let balance = controls.matching(
        NSPredicate(format: "label BEGINSWITH 'Your example balance $31,'")
      ).firstMatch
      XCTAssertTrue(balance.waitForExistence(timeout: 20))
      let syncing = controls.matching(
        NSPredicate(format: "label IN %@", ["Syncing balance", "Syncing"])
      ).firstMatch
      XCTAssertTrue(syncing.waitForNonExistence(timeout: 20))
      snapshot("01-Overview", after: balance)
      navigate("Transfers", sidebar: "Shielded transfers")
      snapshot("03-Transfers", after: page.buttons["Review transfer"].firstMatch)
      navigate("Activity")
      snapshot(
        "04-Activity", after: controls.matching(NSPredicate(format: "label == 'Swaps'")).firstMatch)

      // Type last so keyboard focus indicators don't carry over to other pages.
      navigate("Overview")
      let swap = page.buttons["Swap"].firstMatch
      XCTAssertTrue(swap.wait(for: \.isHittable, toEqual: true, timeout: 10))
      swap.tap()
      let amount = page.textFields["Swap amount"].firstMatch
      XCTAssertTrue(amount.wait(for: \.isHittable, toEqual: true, timeout: 10))
      amount.tap()
      amount.typeText("100")
      page.staticTexts["Sell"].firstMatch.tap()
      XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 5))
      let rate = controls.matching(NSPredicate(format: "label BEGINSWITH '1 USDT ='")).firstMatch
      snapshot("02-Swap", after: rate)
    }
  #endif

  // Opt in on a disposable simulator. This flow saves a throwaway account.
  #if SEAL_PIN_TEST && targetEnvironment(simulator)
    @MainActor
    func testPinRoundTrip() throws {
      let (app, page, start) = launchAtWelcome()
      defer { app.terminate() }
      start.tap()
      // Wait for the web view to expose the PIN pad before testing the first key.
      checkTarget(page.buttons["0"].firstMatch, "0")
      func enter(_ text: String) {
        for digit in text {
          let key = page.buttons[String(digit)].firstMatch
          XCTAssertTrue(key.wait(for: \.isEnabled, toEqual: true, timeout: 8))
          XCTAssertTrue(key.wait(for: \.isHittable, toEqual: true, timeout: 8))
          key.tap()
        }
      }
      let pin = "017294"
      enter(pin)
      XCTAssertTrue(page.staticTexts["Confirm your PIN"].firstMatch.waitForExistence(timeout: 8))
      enter(pin)
      let later = page.buttons["Do this later"].firstMatch
      XCTAssertTrue(later.waitForExistence(timeout: 30))
      // Both backups are choices. Leave the words hidden on this simulator.
      for method in ["Show my recovery words", "Save recovery file (PDF)"] {
        let choice = page.buttons.matching(
          NSPredicate(format: "label BEGINSWITH %@", method)
        ).firstMatch
        checkTarget(choice, method)
      }
      later.tap()
      XCTAssertTrue(later.waitForNonExistence(timeout: 8))
      app.terminate()
      app.launch()
      let restore = page.buttons["Restore account"].firstMatch
      let back = page.buttons["Back"].firstMatch
      let tabs = app.tabBars.firstMatch
      func checkLock() {
        XCTAssertTrue(page.staticTexts["Enter your PIN"].firstMatch.waitForExistence(timeout: 30))
        checkTarget(page.buttons["0"].firstMatch, "0")
        checkTarget(restore, "Restore account")
        XCTAssertFalse(start.exists)
        XCTAssertFalse(page.buttons["Create a new account"].firstMatch.exists)
        XCTAssertFalse(page.staticTexts["Balance locked"].firstMatch.exists)
        XCTAssertFalse(back.exists)
        XCTAssertTrue(tabs.waitForNonExistence(timeout: 5))
      }
      checkLock()
      capture("Locked")
      restore.tap()
      checkTarget(back, "Back")
      back.tap()
      checkLock()
      enter("987654")
      XCTAssertTrue(
        page.staticTexts["Incorrect PIN. Try again."].firstMatch.waitForExistence(timeout: 15))
      enter(pin)
      XCTAssertTrue(tabs.waitForExistence(timeout: 20))
      tabs.buttons["More"].firstMatch.tap()
      let settings = page.buttons["Settings"].firstMatch
      checkTarget(settings, "Settings")
      settings.tap()
      let lock = page.buttons["Lock"].firstMatch
      reveal(lock, in: page)
      lock.tap()
      checkLock()
      enter(pin)
      XCTAssertTrue(tabs.waitForExistence(timeout: 20))
    }
  #endif

  @MainActor
  func testAutomaticLanguage() throws {
    #if targetEnvironment(simulator)
      continueAfterFailure = false
      let app = XCUIApplication()
      defer { app.terminate() }
      app.launchArguments = ["-AppleLanguages", "(es)", "-AppleLocale", "es_ES"]
      app.launch()
      let page = app.webViews.firstMatch
      let create = page.buttons["Crear cuenta"].firstMatch
      XCTAssertTrue(create.wait(for: \.isHittable, toEqual: true, timeout: 25))
      XCTAssertFalse(page.buttons["Create account"].firstMatch.exists)
      capture("Spanish welcome")
    #else
      throw XCTSkip("Use an empty iPhone simulator.")
    #endif
  }

  @MainActor
  func testPinSetupAndMismatch() throws {
    #if targetEnvironment(simulator)
      let (app, page, start) = launchAtWelcome()
      defer { app.terminate() }
      start.tap()
      XCTAssertFalse(app.tabBars.firstMatch.exists)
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
      checkTarget(start, "Create account")
      let restore = page.buttons["Restore account"].firstMatch
      checkTarget(restore, "Restore account")
      let tryDemo = page.buttons["Try sandbox mode"].firstMatch
      checkTarget(tryDemo, "Try sandbox mode")
      for name in ["Privacy policy", "Terms of service"] {
        checkTarget(page.links[name].firstMatch, name)
      }
      let tabs = app.tabBars.firstMatch
      XCTAssertFalse(tabs.exists)
      XCTAssertFalse(page.buttons["Quick settings"].firstMatch.exists)
      XCTAssertFalse(page.buttons["Settings"].firstMatch.exists)
      XCTAssertFalse(page.buttons["More"].firstMatch.exists)
      capture("Welcome")
      restore.tap()
      let goBack = page.buttons["Back"].firstMatch
      checkTarget(goBack, "Back")
      let typeWords = page.buttons["Type the words instead"].firstMatch
      checkTarget(typeWords, "Type the words instead")
      capture("Restore")
      typeWords.tap()
      XCTAssertTrue(page.textViews.firstMatch.waitForExistence(timeout: 5))
      goBack.tap()
      checkTarget(tryDemo, "Try sandbox mode")
      tryDemo.tap()
      let controls = page.descendants(matching: .any)
      let demo = page.buttons["Network: Sandbox"].firstMatch
      XCTAssertTrue(demo.waitForExistence(timeout: 10))
      let gear = page.buttons["Settings"].firstMatch
      checkTarget(gear, "Settings")
      checkTarget(page.links["SEAL home"].firstMatch, "SEAL home")
      XCTAssertTrue(tabs.waitForExistence(timeout: 10))
      XCTAssertEqual(tabs.buttons.count, 4)
      for name in ["Overview", "Transfers", "Activity", "More"] {
        let tab = tabs.buttons[name].firstMatch
        checkTarget(tab, name)
        XCTAssertEqual(tab.isSelected, name == "Overview", name)
      }

      gear.tap()
      checkTarget(goBack, "Settings back")
      XCTAssertTrue(controls["Language"].firstMatch.waitForExistence(timeout: 5))
      capture("Settings picker")
      goBack.tap()
      XCTAssertTrue(gear.wait(for: \.isHittable, toEqual: true, timeout: 5))
      XCTAssertTrue(tabs.buttons["Overview"].firstMatch.isSelected)
      demo.tap()
      checkTarget(goBack, "Network back")
      capture("Network")
      goBack.tap()
      XCTAssertTrue(demo.wait(for: \.isHittable, toEqual: true, timeout: 5))
      XCTAssertTrue(tabs.buttons["Overview"].firstMatch.isSelected)

      // WKWebView must expose dialog openers as buttons to assistive technology.
      let swap = page.buttons["Swap"].firstMatch
      XCTAssertTrue(swap.wait(for: \.isHittable, toEqual: true, timeout: 5))
      swap.tap()
      for name in ["Swap settings", "Swap from", "Swap to"] {
        XCTAssertTrue(page.buttons[name].firstMatch.waitForExistence(timeout: 10), name)
      }
      let liquidity = page.buttons["Market price · Public liquidity"].firstMatch
      checkTarget(liquidity, "Market price · Public liquidity")
      let privacyText = controls.matching(
        NSPredicate(format: "label BEGINSWITH 'Your order fills without revealing who placed it.'")
      ).firstMatch
      liquidity.tap()
      XCTAssertTrue(privacyText.waitForExistence(timeout: 5))
      liquidity.tap()
      XCTAssertTrue(privacyText.waitForNonExistence(timeout: 5))
      capture("Swap")
      tabs.buttons["Overview"].firstMatch.tap()
      XCTAssertTrue(demo.waitForExistence(timeout: 5))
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
      XCTAssertFalse(
        controls.matching(NSPredicate(format: "label CONTAINS 'Devnet fork'")).firstMatch.exists)
      let testnet = controls.matching(NSPredicate(format: "label CONTAINS 'Test funds'")).firstMatch
      XCTAssertTrue(testnet.waitForExistence(timeout: 5))
      testnet.tap()
      XCTAssertTrue(start.wait(for: \.isHittable, toEqual: true, timeout: 10))

      start.tap()
      XCTAssertTrue(goBack.waitForExistence(timeout: 5))
      XCTAssertTrue(goBack.wait(for: \.isHittable, toEqual: true, timeout: 5))
      capture("Create")
      let ownWords = "Use my own recovery words"
      let disclosure = page.buttons[ownWords].firstMatch
      reveal(disclosure, in: page)
      checkTarget(disclosure, ownWords)
      disclosure.tap()
      let words = controls.matching(
        NSPredicate(format: "label == '24 recovery words (BIP39), in order'")
      ).firstMatch
      XCTAssertTrue(words.waitForExistence(timeout: 5))
      XCTAssertTrue(page.buttons["0"].firstMatch.waitForNonExistence(timeout: 5))
      capture("Custom recovery words")
      goBack.tap()
      XCTAssertTrue(disclosure.waitForExistence(timeout: 5))
      if !goBack.isHittable { page.swipeDown() }
      XCTAssertTrue(goBack.wait(for: \.isHittable, toEqual: true, timeout: 5))
      goBack.tap()
      XCTAssertTrue(start.waitForExistence(timeout: 5))
      device.orientation = .landscapeLeft
      XCTAssertTrue(start.wait(for: \.isHittable, toEqual: true, timeout: 5))
      XCTAssertGreaterThan(page.frame.width, page.frame.height)
      capture("Landscape")
      device.orientation = .portrait
      checkTarget(tryDemo, "Try sandbox mode")
      tryDemo.tap()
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
      tabs.buttons["Overview"].firstMatch.tap()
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
        // The second row of actions can sit behind the floating tab bar.
        reveal(stop, in: page)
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
      let back = page.buttons["Switch to Sepolia"].firstMatch
      reveal(back, in: page)
      checkTarget(back, "Switch to Sepolia")
      back.tap()
      XCTAssertTrue(start.wait(for: \.isHittable, toEqual: true, timeout: 10))
      XCTAssertFalse(amount.exists)
      XCTAssertTrue(tabs.waitForNonExistence(timeout: 5))
    #else
      throw XCTSkip("Use an empty iPhone simulator.")
    #endif
  }
}
