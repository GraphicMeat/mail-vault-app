import ObjectiveC
import UIKit
import WebKit

/// Tells the page that the phone was shaken, as `mv-shake` (src/preview/shake.js). A shake the page
/// leaves alone goes on to the system, which offers to undo what was typed. Caught at the window:
/// it hears a shake whether or not anything has the focus.
enum Shake {
  private weak static var webview: WKWebView?

  static func watch(_ webview: WKWebView) {
    let first = self.webview == nil
    self.webview = webview
    let selector = #selector(UIResponder.motionEnded(_:with:))
    guard first, let method = class_getInstanceMethod(UIWindow.self, selector) else { return }
    typealias Ended = @convention(c) (UIWindow, Selector, UIEvent.EventSubtype, UIEvent?) -> Void
    let system = unsafeBitCast(method_getImplementation(method), to: Ended.self)
    let ended: @convention(block) (UIWindow, UIEvent.EventSubtype, UIEvent?) -> Void = { window, motion, event in
      // Not with Shake to Undo off in Accessibility, nor under a sheet or a previewer.
      guard motion == .motionShake, UIAccessibility.isShakeToUndoEnabled, let page = Shake.webview,
        page.window === window, window.rootViewController?.presentedViewController == nil
      else { return system(window, selector, motion, event) }
      page.evaluateJavaScript("!window.dispatchEvent(new Event('mv-shake',{cancelable:true}))") { taken, _ in
        if taken as? Bool != true { system(window, selector, motion, event) }
      }
    }
    class_replaceMethod(UIWindow.self, selector, imp_implementationWithBlock(ended), method_getTypeEncoding(method))
  }
}
