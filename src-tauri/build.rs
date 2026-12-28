#[path = "src/reply_budgets.rs"]
mod reply_budgets;

/// The Mac App Store build's StoreKit code: the phone's Store.swift and its Mac bridge, as a static
/// library. macOS 13 is that build's minimum (`tauri.appstore.conf.json`), the first with
/// StoreKit's AppTransaction.
fn build_store() {
    use std::process::Command;
    let store = "../src-tauri-mobile/native/ios/Sources/Store.swift";
    let header = "../src-tauri-mobile/native/ios/ShellC/include/mv_shell.h";
    let bridge = "macos/StoreBridge.swift";
    for f in [store, header, bridge] {
        println!("cargo:rerun-if-changed={f}");
    }
    let env = |k: &str| std::env::var(k).unwrap_or_else(|_| panic!("{k} is not set"));
    let out = env("OUT_DIR");
    let arch = if env("CARGO_CFG_TARGET_ARCH") == "aarch64" { "arm64" } else { "x86_64" };
    let ok = Command::new("xcrun")
        .args(["--sdk", "macosx", "swiftc", "-emit-library", "-static", "-parse-as-library", "-O", "-module-name", "MvStore"])
        .args(["-target", &format!("{arch}-apple-macosx13.0"), "-import-objc-header", header])
        .args([store, bridge, "-o", &format!("{out}/libmvstore.a")])
        .status()
        .is_ok_and(|s| s.success());
    assert!(ok, "swiftc could not build the App Store code");
    let swiftc = Command::new("xcrun").args(["-f", "swiftc"]).output().expect("xcrun -f swiftc");
    let swiftc = String::from_utf8_lossy(&swiftc.stdout).trim().to_string();
    let toolchain = std::path::Path::new(&swiftc).parent().and_then(|p| p.parent()).expect("a toolchain folder").join("lib/swift/macosx");
    println!("cargo:rustc-link-search=native={out}");
    println!("cargo:rustc-link-search=native={}", toolchain.display());
    println!("cargo:rustc-link-search=native=/usr/lib/swift");
    println!("cargo:rustc-link-lib=static=mvstore");
    println!("cargo:rustc-link-lib=framework=StoreKit");
    println!("cargo:rustc-link-arg=-Wl,-rpath,/usr/lib/swift");
}

fn main() {
    if cfg!(feature = "appstore") && std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        build_store();
    }
    // The shell reads every method's reply budget from the daemon's method
    // table at compile time (`include_str!`); a row it cannot read fails the
    // build here instead of the first RPC at run time.
    let methods = "../src-daemon/methods.json";
    println!("cargo:rerun-if-changed={methods}");
    let text = std::fs::read_to_string(methods).unwrap_or_else(|e| panic!("{methods}: {e}"));
    if let Err(e) = reply_budgets::parse_reply_budgets(&text) {
        panic!("{methods}: {e} (every row is {{\"name\", \"replySecs\": whole seconds or null}})");
    }
    // Review binaries and the App Store build have no updater, so its permissions do not exist there.
    if cfg!(any(feature = "aria-preview", feature = "appstore")) {
        println!("cargo:rerun-if-changed=capabilities");
        tauri_build::try_build(tauri_build::Attributes::new()
            .capabilities_path_pattern("capabilities/[cd]*.json")).expect("permissions without the updater");
    } else {
        tauri_build::build()
    }
}
