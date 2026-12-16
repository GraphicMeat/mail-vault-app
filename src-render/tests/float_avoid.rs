//! A box that establishes its own formatting context (a table) next to floats in a
//! centred cell (`<td align="center">`). The reader's base sheet makes every table
//! `width: auto !important`, so a mail's `<table align="left" width="100%">` rows
//! become shrink-to-fit floats that share a line. A table placed after them was
//! centred against the whole cell on top of the float's offset, landing past the
//! right edge, and fitted beside the floats by the room's width instead of its own:
//! the Netflix "temporary access code" card and its Get Code button were laid out
//! off-screen and left a blank gap.
use mailvault_render::dark::DarkTheme;
use mailvault_render::inspect::{InspectRect, InspectedElement};
use mailvault_render::{RenderDoc, RenderOptions};

fn theme() -> DarkTheme {
    DarkTheme { bg: "#181a1b".into(), fg: "#e8e6e3".into(), brightness: 100.0, contrast: 100.0, sepia: 0.0, top_level: false }
}

/// The document the reader sends the worker for a mail (`buildEmailIframeHtml`,
/// src/utils/emailIframeTemplate.js, `tableMode: 'preserve'`): its base sheet around
/// the mail. The CSP meta and the `:where(code, pre)` rules are left out; nothing
/// in these mails reads them.
fn reader_document(body: &str) -> String {
    format!(
        r#"<!DOCTYPE html>
<html data-mv-theme="light">
  <head>
    <meta charset="UTF-8">
    <base target="_blank">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta name="color-scheme" content="light">
    <style>
      :root {{ color-scheme: light; }}
      * {{ box-sizing: border-box; }}
      html, body {{ margin: 0; padding: 0; background: #ffffff; color: #333333; }}
      body {{
        padding: 24px;
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
        font-size: 14px; line-height: 1.6; word-wrap: break-word; overflow-wrap: break-word;
        overflow-x: hidden; max-width: 100%;
      }}
      @media (max-width: 480px) {{ body {{ padding: 16px; }} }}
      img {{ max-width: 100%; height: auto; }}
      * {{ overflow-wrap: break-word; word-wrap: break-word; }}
      table {{ max-width: 100% !important; width: auto !important; }}
      pre, code {{ white-space: pre-wrap; overflow-x: auto; max-width: 100%; overflow-wrap: break-word; }}
      blockquote {{ margin-left: 0; padding-left: 1em; border-left: 3px solid #ddd; overflow: hidden; }}
    </style>
  </head>
  <body>{body}</body>
</html>"#
    )
}

fn netflix() -> String {
    let mail = std::fs::read_to_string(format!("{}/tests/fixtures/netflix-temporary-access.html", env!("CARGO_MANIFEST_DIR"))).unwrap();
    let mail = mail
        .replace(r#"class="inner-wrapper drop-shadow-true""#, r#"data-mv-id="card" class="inner-wrapper drop-shadow-true""#)
        .replace(r#"class="profile-info""#, r#"data-mv-id="info" class="profile-info""#)
        .replace(r#"class="inner-button border-true""#, r#"data-mv-id="button" class="inner-button border-true""#);
    reader_document(&mail)
}

fn get<'a>(els: &'a [InspectedElement], id: &str) -> InspectRect {
    els.iter().find(|e| e.mv_id == id).unwrap_or_else(|| panic!("no {id}")).rect.clone().unwrap_or_else(|| panic!("{id} has no box"))
}

fn rgb(png: &[u8]) -> (u32, u32, Vec<u8>) {
    let mut r = png::Decoder::new(std::io::Cursor::new(png)).read_info().unwrap();
    let mut buf = vec![0; r.output_buffer_size()];
    let info = r.next_frame(&mut buf).unwrap();
    (info.width, info.height, buf)
}

/// The pixels of `rect` (CSS px, scale 1) in the whole-document image.
fn pixels_in(img: &(u32, u32, Vec<u8>), r: &InspectRect) -> Vec<[u8; 3]> {
    let (w, h, buf) = img;
    let mut out = Vec::new();
    let (x0, x1) = (r.x.max(0.0) as u32, ((r.x + r.w) as u32).min(*w));
    let (y0, y1) = (r.y.max(0.0) as u32, ((r.y + r.h) as u32).min(*h));
    for y in y0..y1 {
        for x in x0..x1 {
            let i = ((y * w + x) * 3) as usize;
            out.push([buf[i], buf[i + 1], buf[i + 2]]);
        }
    }
    out
}

fn assert_card_paints(dark: bool) {
    let width = 700;
    let opts = RenderOptions { dark: dark.then(theme), ..RenderOptions::new(width, 1.0) };
    let mut doc = RenderDoc::open(&netflix(), opts, None).unwrap();
    let css_width = doc.meta().css_width as f64;
    let els = doc.inspect();
    // The base sheet's `width: auto !important` makes the button shrink to "Get Code"; the
    // card holds the request line and is wide.
    for (id, min_width) in [("card", 200.0), ("info", 200.0), ("button", 60.0)] {
        let r = get(&els, id);
        assert!(r.x >= 0.0 && r.x + r.w <= width as f64 + 0.5, "dark={dark}: {id} is laid out off the page: {r:?} (page {width} wide, document {css_width})");
        assert!(r.w >= min_width, "dark={dark}: {id} squeezed to {r:?}");
    }
    let (card, button) = (get(&els, "card"), get(&els, "button"));
    assert!(
        button.x >= card.x && button.x + button.w <= card.x + card.w && button.y >= card.y && button.y + button.h <= card.y + card.h,
        "dark={dark}: the button {button:?} is not on the card {card:?}"
    );
    let img = rgb(&doc.image_png().unwrap());
    let button = pixels_in(&img, &get(&els, "button"));
    let red = button.iter().filter(|[r, g, b]| *r > 150 && *g < 90 && *b < 90).count();
    assert!(red * 2 > button.len(), "dark={dark}: the Get Code button is not painted red ({red} of {} pixels)", button.len());
    // The request line is text on the card: plenty of its pixels stand off the card's colour.
    let info = pixels_in(&img, &get(&els, "info"));
    let bg = info[0];
    let ink = info.iter().filter(|p| (0..3).any(|c| p[c].abs_diff(bg[c]) > 80)).count();
    assert!(ink > 100, "dark={dark}: no text painted on the card ({ink} pixels off its background)");
}

#[test]
fn the_netflix_access_code_card_and_button_paint_on_the_page_light() {
    assert_card_paints(false);
}

#[test]
fn the_netflix_access_code_card_and_button_paint_on_the_page_dark() {
    assert_card_paints(true);
}

fn overlaps(a: &InspectRect, b: &InspectRect) -> bool {
    a.x < b.x + b.w - 0.5 && b.x < a.x + a.w - 0.5 && a.y < b.y + b.h - 0.5 && b.y < a.y + a.h - 0.5
}

fn layout(body: &str) -> Vec<InspectedElement> {
    let html = format!(r#"<body style="margin:0"><table cellpadding="0" cellspacing="0" style="width:400px"><tr><td align="center" style="width:400px">{body}</td></tr></table></body>"#);
    RenderDoc::open(&html, RenderOptions::new(600, 1.0), None).unwrap().inspect()
}

/// A table too wide for the room beside a float moves below it, and is centred in
/// the cell, not pushed past its right edge.
#[test]
fn a_table_too_wide_for_the_room_beside_a_float_moves_below_it() {
    let els = layout(
        r#"<table align="left" data-mv-id="float" cellpadding="0" cellspacing="0"><tr><td><div style="width:300px;height:50px"></div></td></tr></table>
        <table data-mv-id="box" cellpadding="0" cellspacing="0"><tr><td><div style="width:200px;height:30px"></div></td></tr></table>"#,
    );
    let (float, b) = (get(&els, "float"), get(&els, "box"));
    assert!(!overlaps(&float, &b), "the table overlaps the float: {b:?} over {float:?}");
    assert!(b.x >= 0.0 && b.x + b.w <= 400.5, "the table left the cell: {b:?}");
    assert_eq!((b.x, b.y, b.w), (100.0, 50.0, 200.0), "below the float, centred in the cell");
}

/// A table that fits beside a float is centred in the room the float leaves.
#[test]
fn a_table_beside_a_float_is_centred_in_the_room_it_leaves() {
    let els = layout(
        r#"<table align="left" data-mv-id="float" cellpadding="0" cellspacing="0"><tr><td><div style="width:200px;height:50px"></div></td></tr></table>
        <table data-mv-id="box" cellpadding="0" cellspacing="0"><tr><td><div style="width:100px;height:30px"></div></td></tr></table>"#,
    );
    let b = get(&els, "box");
    assert_eq!((b.x, b.y, b.w), (250.0, 0.0, 100.0), "centred in the 200px beside the float");
}

/// The room beside the floats must hold the table over its whole height, not only
/// at its top: a wider float further down pushes it below that one too.
#[test]
fn a_table_beside_a_float_clears_a_wider_float_further_down() {
    let els = layout(
        r#"<table align="left" data-mv-id="a" cellpadding="0" cellspacing="0"><tr><td><div style="width:250px;height:20px"></div></td></tr></table>
        <table align="left" data-mv-id="b" cellpadding="0" cellspacing="0"><tr><td><div style="width:400px;height:50px"></div></td></tr></table>
        <table data-mv-id="box" cellpadding="0" cellspacing="0"><tr><td><div style="width:120px;height:40px"></div></td></tr></table>"#,
    );
    let (a, b, bx) = (get(&els, "a"), get(&els, "b"), get(&els, "box"));
    assert!(!overlaps(&a, &bx) && !overlaps(&b, &bx), "the table overlaps a float: {bx:?} over {a:?} / {b:?}");
    assert!(bx.x >= 0.0 && bx.x + bx.w <= 400.5, "the table left the cell: {bx:?}");
    assert_eq!(bx.y, 70.0, "below both floats");
}
