#[path = "src/reply_budgets.rs"]
mod reply_budgets;

fn main() {
    // The shell reads every method's reply budget from the daemon's method
    // table at compile time (`include_str!`); a row it cannot read fails the
    // build here instead of the first RPC at run time.
    let methods = "../src-daemon/methods.json";
    println!("cargo:rerun-if-changed={methods}");
    let text = std::fs::read_to_string(methods).unwrap_or_else(|e| panic!("{methods}: {e}"));
    if let Err(e) = reply_budgets::parse_reply_budgets(&text) {
        panic!("{methods}: {e} (every row is {{\"name\", \"replySecs\": whole seconds or null}})");
    }
    // Review binaries do not include the production updater or its permissions.
    if cfg!(feature = "aria-preview") {
        println!("cargo:rerun-if-changed=capabilities");
        tauri_build::try_build(tauri_build::Attributes::new()
            .capabilities_path_pattern("capabilities/[cd]*.json")).expect("preview permissions");
    } else {
        tauri_build::build()
    }
}
