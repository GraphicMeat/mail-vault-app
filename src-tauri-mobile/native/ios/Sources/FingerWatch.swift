import UIKit
import UIKit.UIGestureRecognizerSubclass
import WebKit

/// Tells the page where the finger is, as `mv-finger` (src/utils/selectionAutoscroll.js): `{x, y}`,
/// null once it lifts. While the system drags a text selection handle the page gets no touches, so
/// it cannot know that the finger rests at the edge. Watches only: never recognizes, holds nothing up.
final class FingerWatch: UIGestureRecognizer {
  private var finger: UITouch?
  /// The page has text selected: it gets every move. Else one now and then, to ask.
  private var wanted = false
  private var told: TimeInterval = 0
  private static let ask: TimeInterval = 0.25

  static func watch(_ webview: WKWebView) {
    let watch = FingerWatch(target: nil, action: nil)
    watch.cancelsTouchesInView = false
    watch.delaysTouchesEnded = false
    webview.addGestureRecognizer(watch)
  }

  private func tell() {
    var detail = "null"
    if let at = finger?.location(in: view) { detail = "{x:\(at.x),y:\(at.y)}" }
    told = ProcessInfo.processInfo.systemUptime
    (view as? WKWebView)?.evaluateJavaScript(
      "!window.dispatchEvent(new CustomEvent('mv-finger',{cancelable:true,detail:\(detail)}))"
    ) { [weak self] wanted, _ in self?.wanted = wanted as? Bool ?? false }
  }

  private func lift() {
    guard finger != nil else { return }
    finger = nil
    wanted = false
    tell()
  }

  override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
    guard finger == nil else { return }
    finger = touches.first
    tell()
  }
  override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
    guard let finger = finger, touches.contains(finger) else { return }
    if wanted || ProcessInfo.processInfo.systemUptime - told > FingerWatch.ask { tell() }
  }
  override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) { over(touches, event) }
  override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) { over(touches, event) }
  private func over(_ touches: Set<UITouch>, _ event: UIEvent) {
    if let finger = finger, touches.contains(finger) { lift() }
    // Failed only once all are up: a recognizer that has failed gets no more touches.
    let down = event.touches(for: self)?.contains { $0.phase != .ended && $0.phase != .cancelled } ?? false
    if !down, state == .possible { state = .failed }
  }
  override func reset() { lift() }
  // Another gesture starting (the pane's scroll, the handle's drag) would otherwise end this one.
  override func canBePrevented(by other: UIGestureRecognizer) -> Bool { false }
  override func canPrevent(_ other: UIGestureRecognizer) -> Bool { false }
}
