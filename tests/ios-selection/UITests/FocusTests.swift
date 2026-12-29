import XCTest

/// phoneViewport.js in a web view: a tap on a field low on the screen brings the keyboard, and
/// WebKit does not pan the page on the way.
final class FocusTests: XCTestCase {
  let app = XCUIApplication()

  func tapped(_ name: String, pans: Bool) -> [String: Any] {
    app.launchEnvironment["FOCUS"] = pans ? "pans" : "1"
    app.launch()
    sleep(3)
    app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 120, dy: 70 + 540)).tap()
    sleep(3)
    app.typeText("x")
    sleep(1)
    let text = app.staticTexts["state"].label
    print("FOCUS", name, text)
    return (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any] ?? [:]
  }

  func testStays() throws {
    let s = tapped("stays", pans: false)
    try XCTSkipIf((s["keyboard"] as? Int ?? 0) < 100, "no screen keyboard here")
    XCTAssertEqual(s["far"] as? Int, 0, "the page moved")
    XCTAssertEqual(s["seen"] as? Bool, true, "the field is under the keyboard")
    XCTAssertEqual((s["value"] as? String)?.count, 6)
  }
  /// What the watch prevents: without its second focus WebKit pans.
  func testPansUnasked() throws {
    let s = tapped("pans", pans: true)
    try XCTSkipIf((s["keyboard"] as? Int ?? 0) < 100, "no screen keyboard here")
    XCTAssertGreaterThan(s["far"] as? Int ?? 0, 0)
  }
}
