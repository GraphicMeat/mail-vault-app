import XCTest

/// Shake.swift in a web view: the page's while nothing is typed, else the system's Undo Typing.
final class ShakeTests: XCTestCase {
  let app = XCUIApplication()

  override func setUp() {
    app.launchEnvironment["SHAKE"] = "1"
    app.launch()
    sleep(3)
  }
  func state() -> [String: Any] {
    let text = app.staticTexts["state"].label
    print("SHAKE", name, text, "alerts", app.alerts.count)
    return (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any] ?? [:]
  }
  func tap(_ y: CGFloat) {
    app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 100, dy: 70 + y)).tap()
    sleep(2)
  }
  /// The simulator's Device > Shake.
  func shake() {
    CFNotificationCenterPostNotification(
      CFNotificationCenterGetDarwinNotifyCenter(),
      CFNotificationName("com.apple.UIKit.SimulatorShake" as CFString), nil, nil, true)
    sleep(3)
  }

  func testNothingTouchedYet() {
    shake()
    XCTAssertEqual(state()["shakes"] as? Int, 1)
    XCTAssertEqual(app.alerts.count, 0)
  }
  func testTypingIsTheSystems() {
    tap(40)
    app.typeText("hello")
    shake()
    let s = state()
    XCTAssertEqual(s["value"] as? String, "hello")
    XCTAssertEqual(s["asked"] as? Int, 1)
    XCTAssertEqual(s["shakes"] as? Int, 0)
    XCTAssertEqual(app.alerts.count, 1, "no Undo Typing")
  }
  func testAFieldLongLeftIsNotAskedAbout() {
    tap(40)
    app.typeText("hello")
    tap(120)
    shake()
    XCTAssertEqual(state()["shakes"] as? Int, 1)
    XCTAssertEqual(app.alerts.count, 0)
  }
}
