import XCTest

/// phoneViewport.js and FieldPan.swift in a web view: a tap on a field low on the screen brings the
/// keyboard, and WebKit does not pan the page on the way.
final class FocusTests: XCTestCase {
  let app = XCUIApplication()

  func tapped(_ mode: String) -> [String: Any] {
    app.launchEnvironment["FOCUS"] = mode
    app.launch()
    sleep(3)
    app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 120, dy: 70 + 540)).tap()
    sleep(3)
    app.typeText("x")
    sleep(1)
    let text = app.staticTexts["state"].label
    print("FOCUS", mode, text)
    return (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any] ?? [:]
  }

  func testStays() throws { try stays("stays") }
  func testSheetStays() throws { try stays("sheet") }
  func stays(_ mode: String) throws {
    let s = tapped(mode)
    try XCTSkipIf((s["keyboard"] as? Int ?? 0) < 100, "no screen keyboard here")
    XCTAssertEqual(s["far"] as? Int, 0, "the page moved")
    XCTAssertEqual(s["seen"] as? Bool, true, "the field is under the keyboard")
    XCTAssertEqual((s["value"] as? String)?.count, 6)
  }
  /// What it prevents, and what a field in no such frame keeps: WebKit pans.
  func testPansOutside() throws {
    let s = tapped("outside")
    try XCTSkipIf((s["keyboard"] as? Int ?? 0) < 100, "no screen keyboard here")
    XCTAssertGreaterThan(s["far"] as? Int ?? 0, 0)
  }
}
