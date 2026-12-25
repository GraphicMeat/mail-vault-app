import XCTest

final class SelectionTests: XCTestCase {
  let app = XCUIApplication()
  let webTop: CGFloat = 70

  func state() -> [String: Any] {
    let text = app.staticTexts["state"].label
    return (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any] ?? [:]
  }
  func point(_ x: CGFloat, _ y: CGFloat) -> XCUICoordinate {
    app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: x, dy: webTop + y))
  }
  func num(_ v: Any?) -> CGFloat { CGFloat((v as? NSNumber)?.doubleValue ?? -1) }
  func line(_ v: Any?) -> String {
    guard let v, let d = try? JSONSerialization.data(withJSONObject: v, options: [.sortedKeys, .fragmentsAllowed]) else { return "none" }
    return String(decoding: d, as: UTF8.self)
  }
  func shot(_ name: String) { let a = XCTAttachment(screenshot: XCUIScreen.main.screenshot()); a.name = name; a.lifetime = .keepAlways; add(a) }

  func run(_ name: String, up: Bool, watch: Bool, off: CGFloat = 5) -> (before: CGFloat, held: CGFloat, after: CGFloat) {
    if !watch { app.launchEnvironment["NO_WATCH"] = "1" }
    app.launch()
    sleep(3)
    if up { point(150, 500).press(forDuration: 0.05, thenDragTo: point(150, 100)); sleep(3) }
    point(100, 300).press(forDuration: 1.0)
    sleep(2)
    var s = state()
    print("SEL \(name) selected", line(s["sel"]), "h", line(s["h"]), "off", off)
    let before = num(s["top"])
    guard let sel = s["sel"] as? [String: Any], let e = sel[up ? "a" : "b"] as? [Any] else { XCTFail("nothing selected"); return (0, 0, 0) }
    let h = num(s["h"])
    // The knob: under the end, over the start.
    let from = up ? point(num(e[0]), num(e[1]) - off) : point(num(e[0]), num(e[2]) + off)
    let to = up ? point(200, 12) : point(200, h - 12)
    from.press(forDuration: 0.1, thenDragTo: to, withVelocity: 400, thenHoldForDuration: 5)
    sleep(1)
    s = state()
    let held = num(s["top"])
    print("SEL \(name) after", line(s))
    shot(name)
    sleep(2)
    let after = num(state()["top"])
    print("SEL \(name) tops", before, held, after)
    return (before, held, after)
  }

  func check(_ off: CGFloat, up: Bool) {
    let r = run("\(up ? "up" : "down")\(Int(off))", up: up, watch: true, off: off)
    XCTAssertEqual(r.after, r.held, "scrolls after the lift")
    // The upward run starts about 540 down: it must reach the top.
    let end = ((state()["sel"] as? [String: Any])?[up ? "a" : "b"] as? [Any]) ?? []
    XCTAssertLessThanOrEqual(num(end.last), num(state()["h"]), "the moved line is cut off")
    if up { XCTAssertLessThan(r.held, 20) } else { XCTAssertGreaterThan(r.held, r.before + 1000) }
  }
  func testDownInside() { check(-8, up: false) }
  func testDownAt() { check(0, up: false) }
  func testDownUnder() { check(5, up: false) }
  func testDownFarUnder() { check(16, up: false) }
  func testUp() { check(5, up: true) }
  func testUpFar() { check(14, up: true) }
  /// A scroll with text selected: the finger ends at the edge and must not start one of ours.
  func testPanWithSelection() {
    app.launch(); sleep(3)
    point(100, 300).press(forDuration: 1.0); sleep(2)
    point(150, 200).press(forDuration: 0.05, thenDragTo: point(150, 596), withVelocity: 400, thenHoldForDuration: 3)
    sleep(1)
    let s = state(); print("SEL pan after", line(s))
    XCTAssertEqual(num(s["top"]), 0)
  }
  func testDownUnwatched() { _ = run("down-unwatched", up: false, watch: false) }
}
