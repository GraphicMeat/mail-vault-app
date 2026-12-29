import WebKit

/// Keeps WebKit from panning the page to a field the page brings over the keyboard by itself.
/// WebKit pans while the keyboard comes and tells the page of the whole pan at once: the screen
/// jumped away and back at every tap on a field. A focus that asks for no scroll does not stop it
/// (iPhone Duo, iOS 27.2). The page says at each focus whether the field is such a one
/// (`mvFieldPan`, src/preview/phoneViewport.js); another keeps WebKit's pan.
final class FieldPan: NSObject, WKScriptMessageHandler {
  private static var shared: FieldPan?
  private var pan: NSKeyValueObservation?
  private var holds = false

  static func watch(_ webview: WKWebView) {
    let own = FieldPan()
    shared = own
    webview.configuration.userContentController.removeScriptMessageHandler(forName: "mvFieldPan")
    webview.configuration.userContentController.add(own, name: "mvFieldPan")
    own.pan = webview.scrollView.observe(\.contentOffset, options: .new) { [weak own] view, _ in
      let top = -view.adjustedContentInset.top
      guard own?.holds == true, view.zoomScale <= view.minimumZoomScale, view.contentOffset.y > top else { return }
      view.contentOffset.y = top
    }
  }

  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
    holds = message.body as? Bool == true
  }
}
