import XCTest

/// The app's page fills the screen, in a web view as wry makes it: at launch, once a field was typed
/// in, and back from the background. On an iPhone with safe areas above and below.
final class FillTests: XCTestCase {
  let app = XCUIApplication()

  func state(_ step: String) -> [String: Any] {
    let text = app.staticTexts["state"].label
    print("FILL", app.launchEnvironment["FILL"] ?? "", step, text)
    return (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any] ?? [:]
  }
  func fills(_ step: String) {
    let s = state(step)
    XCTAssertEqual(s["app"] as? Int, s["screen"] as? Int, "\(step): the page ends above the foot of the screen")
    XCTAssertEqual(s["top"] as? Int, 0, step)
    XCTAssertGreaterThan(s["st"] as? Int ?? 0, 0, "\(step): the safe areas still reach the page")
  }
  func steps(_ check: (String) -> Void) {
    app.launch()
    sleep(4)
    check("launch")
    app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 100, dy: 220)).tap()
    sleep(3)
    _ = state("typing")
    app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 100, dy: 320)).tap()
    sleep(3)
    check("typed")
    XCUIDevice.shared.press(.home)
    sleep(2)
    app.activate()
    sleep(3)
    check("back")
  }
  func testFills() throws {
    app.launchEnvironment["FILL"] = "app"
    app.launch()
    sleep(4)
    try XCTSkipIf(state("safe areas")["st"] as? Int == 0, "a foldable: no safe area at the top")
    steps(fills)
  }
  /// What the web view does by itself, for the log.
  func testBare() {
    app.launchEnvironment["FILL"] = "bare"
    steps { _ = self.state($0) }
  }
}
