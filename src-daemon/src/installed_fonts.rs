//! The font families installed on this computer, by name: what the app font
//! picker offers beside the bundled and the downloaded ones. Names only: the
//! webview draws an installed family by its CSS name, so no font file is read
//! here or sent to the app.

/// Every family a person would pick, sorted by name. Blocks (the OS may still
/// be building its font list): call it off the async workers.
pub(crate) fn families() -> Vec<String> {
    pickable(system_families())
}

/// Drops the families the OS keeps to itself (`.SF NS` on macOS, `@`-prefixed
/// vertical twins on Windows) and repeats, and sorts ignoring case.
fn pickable(names: Vec<String>) -> Vec<String> {
    let mut out: Vec<String> = names
        .into_iter()
        .map(|name| name.trim().to_owned())
        .filter(|name| !name.is_empty() && !name.starts_with(['.', '@']))
        .collect();
    out.sort_by_cached_key(|name| (name.to_lowercase(), name.clone()));
    out.dedup_by_key(|name| name.to_lowercase());
    out
}

/// CoreText's own list, which has the families a font manager activated too.
/// Not fontique: on macOS that opens and parses every font file.
#[cfg(target_os = "macos")]
fn system_families() -> Vec<String> {
    use objc2_core_foundation::{CFRetained, CFArray, CFString};
    objc2::rc::autoreleasepool(|_| {
        // SAFETY: takes no arguments; documented to return an array of CFStrings.
        let names: CFRetained<CFArray<CFString>> =
            unsafe { CFRetained::cast_unchecked(objc2_core_text::CTFontManagerCopyAvailableFontFamilyNames()) };
        names.iter().map(|name| name.to_string()).collect()
    })
}

/// DirectWrite on Windows, fontconfig on Linux. By id, since `family_names`
/// also lists every alias and translation of a name.
#[cfg(not(target_os = "macos"))]
fn system_families() -> Vec<String> {
    use fontique::{Collection, CollectionOptions};
    let mut fonts = Collection::new(CollectionOptions { shared: false, system_fonts: true });
    let ids: Vec<_> = fonts.family_ids().collect();
    ids.into_iter().filter_map(|id| fonts.family_name(id).map(str::to_owned)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_the_families_a_person_would_pick_once_each_in_order() {
        let names = ["Verdana", ".SF NS", "arial", "@MS Gothic", "Arial", " Futura ", "", "Avenir Next"];
        assert_eq!(pickable(names.map(String::from).to_vec()), ["Arial", "Avenir Next", "Futura", "Verdana"]);
    }

    /// The real list. A Linux CI container may have no fonts at all.
    #[test]
    #[cfg(any(target_os = "macos", windows))]
    fn lists_a_family_every_installation_has() {
        let families = families();
        assert!(families.iter().any(|f| f == "Arial"), "{families:?}");
    }
}
