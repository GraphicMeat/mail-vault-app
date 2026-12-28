// The Mac App Store build's side of Store.swift (src-tauri-mobile/native/ios/Sources), which both
// apps compile: what the Tauri plugin gives it on iOS, given here, and the C calls mac_store.rs makes.

import Foundation
import StoreKit

typealias StoreDone = @convention(c) (UnsafeMutableRawPointer?, UnsafePointer<CChar>?) -> Void

/// One call from Rust, answered once with `{ok}` or `{code, message}`.
final class Invoke: @unchecked Sendable {
  private let context: UnsafeMutableRawPointer?
  private let done: StoreDone

  init(_ context: UnsafeMutableRawPointer?, _ done: @escaping StoreDone) {
    self.context = context
    self.done = done
  }

  private func answer(_ reply: [String: Any]) {
    let data = try? JSONSerialization.data(withJSONObject: reply)
    let text = data.flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
    text.withCString { done(context, $0) }
  }

  func resolve(_ value: [String: Any]) { answer(["ok": value]) }
  func reject(_ message: String, code: String) { answer(["code": code, "message": message]) }
}

@_cdecl("mv_mac_store_start")
public func mvMacStoreStart() {
  MvStore.start()
}

@_cdecl("mv_mac_store_call")
public func mvMacStoreCall(
  _ what: UnsafePointer<CChar>, _ product: UnsafePointer<CChar>,
  _ context: UnsafeMutableRawPointer?, _ done: @escaping @convention(c) (UnsafeMutableRawPointer?, UnsafePointer<CChar>?) -> Void
) {
  let invoke = Invoke(context, done)
  let (what, product) = (String(cString: what), String(cString: product))
  Task {
    switch what {
    case "products": await MvStore.products(invoke)
    case "purchase": await MvStore.purchase(product, invoke)
    case "restore": await MvStore.restore(invoke)
    default: invoke.resolve(["items": await MvStore.entitlements(restore: false, proof: nil)])
    }
  }
}
