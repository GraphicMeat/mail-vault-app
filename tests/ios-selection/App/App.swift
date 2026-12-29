import UIKit
import WebKit

@main final class AppDelegate: UIResponder, UIApplicationDelegate {
  func application(_ a: UIApplication, configurationForConnecting s: UISceneSession, options: UIScene.ConnectionOptions) -> UISceneConfiguration {
    let c = UISceneConfiguration(name: nil, sessionRole: s.role)
    c.delegateClass = SceneDelegate.self
    return c
  }
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
  var window: UIWindow?
  func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
    window = UIWindow(windowScene: scene as! UIWindowScene)
    window!.rootViewController = Page()
    window!.makeKeyAndVisible()
  }
}

final class Page: UIViewController {
  let web = WKWebView()
  let label = UILabel()
  override func viewDidLoad() {
    view.backgroundColor = .white
    view.addSubview(web); view.addSubview(label)
    label.accessibilityIdentifier = "state"
    label.font = .systemFont(ofSize: 6)
    let fill = ProcessInfo.processInfo.environment["FILL"]
    // The app's own web view is as wry makes it.
    if fill == nil { web.scrollView.contentInsetAdjustmentBehavior = .never }
    web.scrollView.isScrollEnabled = fill != nil
    if ProcessInfo.processInfo.environment["NO_WATCH"] == nil { FingerWatch.watch(web) }
    if let fill {
      loadPage("fill", js: bundled("viewport"))
      // The shell's plugin comes once the page is loading.
      if fill == "app" { DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { FieldPan.watch(self.web) } }
    } else if ProcessInfo.processInfo.environment["SHAKE"] != nil {
      Shake.watch(web)
      loadPage("shake", js: "")
    } else if let focus = ProcessInfo.processInfo.environment["FOCUS"] {
      web.scrollView.isScrollEnabled = true
      FieldPan.watch(web)
      loadPage("focus", js: bundled("viewport"), mode: focus)
    } else {
      loadPage("page", js: bundled("bundle"))
    }
    Timer.scheduledTimer(withTimeInterval: 0.2, repeats: true) { _ in
      self.web.evaluateJavaScript("window.report ? report() : ''") { r, _ in self.label.text = r as? String ?? "" }
    }
  }
  func bundled(_ name: String) -> String {
    try! String(contentsOf: Bundle.main.url(forResource: name, withExtension: "js")!)
  }
  func loadPage(_ name: String, js: String, mode: String = "") {
    let html = try! String(contentsOf: Bundle.main.url(forResource: name, withExtension: "html")!)
    web.loadHTMLString(html.replacingOccurrences(of: "/*BUNDLE*/", with: js)
      .replacingOccurrences(of: "/*MODE*/", with: mode), baseURL: nil)
  }
  override func viewDidLayoutSubviews() {
    let top: CGFloat = ProcessInfo.processInfo.environment["FILL"] == nil ? 70 : 0
    label.frame = CGRect(x: 0, y: 50, width: view.bounds.width, height: 20)
    web.frame = CGRect(x: 0, y: top, width: view.bounds.width, height: view.bounds.height - top)
  }
}
