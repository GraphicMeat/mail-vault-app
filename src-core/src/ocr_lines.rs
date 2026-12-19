//! OCR of one image into text lines with their boxes, for the attachment
//! preview's selectable-text overlay: the daemon's `ocr_recognize_lines` and the
//! phone engine's `mobile.ocrRecognizeLines`. Apple Vision on macOS and iOS,
//! Windows OCR on Windows. Not the search index's OCR (the daemon's
//! `attachment_extract`): a person waits on this one, so it runs at normal QoS
//! on the caller's blocking thread and never queues behind the index.

use serde::Serialize;

/// One recognised line. The box is normalised to 0..1 of the image, origin at
/// the TOP-LEFT corner (x, y = the line's top-left).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct OcrLine {
    pub text: String,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

/// The RPC's reply: `supported: false` with a `reason` when this computer
/// cannot OCR (`unsupported-platform`, or `no-language` on Windows without an
/// OCR language), else the lines in the engine's reading order.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct OcrLines {
    pub supported: bool,
    pub reason: Option<&'static str>,
    pub lines: Vec<OcrLine>,
}

impl OcrLines {
    #[allow(dead_code)]
    fn unsupported(reason: &'static str) -> Self {
        OcrLines { supported: false, reason: Some(reason), lines: Vec::new() }
    }
}

/// Lines of text in `bytes` (PNG, JPEG or any format the platform decodes).
/// `Err` for bytes the platform cannot decode as an image.
pub fn recognize_lines(bytes: &[u8]) -> Result<OcrLines, String> {
    #[cfg(any(target_os = "macos", target_os = "ios", windows))]
    return platform::recognize(bytes);
    #[cfg(not(any(target_os = "macos", target_os = "ios", windows)))]
    {
        let _ = bytes;
        Ok(OcrLines::unsupported("unsupported-platform"))
    }
}

/// A normalised top-left box clamped into the image: engines can hand back a
/// box a hair outside it.
#[allow(dead_code)]
fn clamp_box(x: f64, y: f64, w: f64, h: f64) -> (f64, f64, f64, f64) {
    let (x0, y0) = (x.clamp(0.0, 1.0), y.clamp(0.0, 1.0));
    let (x1, y1) = ((x + w).clamp(0.0, 1.0), (y + h).clamp(0.0, 1.0));
    (x0, y0, (x1 - x0).max(0.0), (y1 - y0).max(0.0))
}

/// A box normalised with a BOTTOM-LEFT origin (Vision's) as the top-left one
/// the reply carries, clamped into the image.
#[allow(dead_code)]
fn flip_to_top_left(x: f64, y: f64, w: f64, h: f64) -> (f64, f64, f64, f64) {
    clamp_box(x, 1.0 - (y + h), w, h)
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
mod platform {
    use super::{flip_to_top_left, OcrLine, OcrLines};
    use objc2::AllocAnyThread;
    use objc2_foundation::{NSArray, NSData, NSDictionary};
    use objc2_vision::{VNImageRequestHandler, VNRecognizeTextRequest, VNRequest, VNRequestTextRecognitionLevel};

    /// Vision, accurate level with language correction. No `background_qos`:
    /// a person is waiting on this.
    pub(super) fn recognize(bytes: &[u8]) -> Result<OcrLines, String> {
        // Every Vision temporary is autoreleased, and a blocking-pool thread
        // has no run loop to drain it: without this pool each call leaks its
        // reader output and the IOSurface behind it (see `attachment_extract`).
        objc2::rc::autoreleasepool(|_| {
            let data = NSData::with_bytes(bytes);
            let handler = VNImageRequestHandler::initWithData_options(VNImageRequestHandler::alloc(), &data, &NSDictionary::new());
            let request = VNRecognizeTextRequest::new();
            request.setRecognitionLevel(VNRequestTextRecognitionLevel::Accurate);
            request.setUsesLanguageCorrection(true);
            let request_ref: &VNRequest = &request;
            let requests = NSArray::from_slice(&[request_ref]);
            // Bytes that are not an image fail here.
            if handler.performRequests_error(&requests).is_err() {
                return Err("ocr: the image could not be read".to_owned());
            }
            let results = request.results().ok_or_else(|| "ocr: vision returned no results".to_owned())?;
            let mut lines = Vec::new();
            for obs in results.iter() {
                let Some(candidate) = obs.topCandidates(1).iter().next() else { continue };
                let text = candidate.string().to_string();
                if text.trim().is_empty() {
                    continue;
                }
                // Normalised, origin at the image's BOTTOM-left.
                let bb = unsafe { obs.boundingBox() };
                let (x, y, w, h) = flip_to_top_left(bb.origin.x, bb.origin.y, bb.size.width, bb.size.height);
                lines.push(OcrLine { text, x, y, w, h });
            }
            Ok(OcrLines { supported: true, reason: None, lines })
        })
    }
}

#[cfg(windows)]
mod platform {
    use super::{clamp_box, OcrLine, OcrLines};
    use windows::Graphics::Imaging::{
        BitmapAlphaMode, BitmapDecoder, BitmapInterpolationMode, BitmapPixelFormat, BitmapTransform, ColorManagementMode, ExifOrientationMode,
    };
    use windows::Media::Ocr::OcrEngine;
    use windows::Storage::Streams::{DataWriter, InMemoryRandomAccessStream};
    use windows::Win32::System::WinRT::{RoInitialize, RO_INIT_MULTITHREADED};

    fn err(what: &'static str) -> impl Fn(windows::core::Error) -> String {
        move |e| format!("ocr: {what}: {e}")
    }

    /// Windows.Media.Ocr in the user's profile languages. Its async calls are
    /// joined in place: this runs on a blocking thread.
    pub(super) fn recognize(bytes: &[u8]) -> Result<OcrLines, String> {
        // A blocking-pool thread is reused: already in the MTA answers S_FALSE
        // (Ok), already in an STA RPC_E_CHANGED_MODE, which WinRT still serves.
        let _ = unsafe { RoInitialize(RO_INIT_MULTITHREADED) };
        // `Err` when none of the user's languages has an OCR recogniser.
        let Ok(engine) = OcrEngine::TryCreateFromUserProfileLanguages() else {
            return Ok(OcrLines::unsupported("no-language"));
        };

        let stream = InMemoryRandomAccessStream::new().map_err(err("stream"))?;
        let writer = DataWriter::CreateDataWriter(&stream).map_err(err("stream"))?;
        writer.WriteBytes(bytes).map_err(err("stream"))?;
        writer.StoreAsync().and_then(|op| op.join()).map_err(err("stream"))?;
        writer.FlushAsync().and_then(|op| op.join()).map_err(err("stream"))?;
        writer.DetachStream().map_err(err("stream"))?;
        stream.Seek(0).map_err(err("stream"))?;

        // Bytes that are not an image fail here.
        let decoder = BitmapDecoder::CreateAsync(&stream).and_then(|op| op.join()).map_err(err("the image could not be read"))?;
        let (pw, ph) = (decoder.PixelWidth().map_err(err("decode"))?, decoder.PixelHeight().map_err(err("decode"))?);
        let transform = BitmapTransform::new().map_err(err("decode"))?;
        // The engine refuses an image past its limit: scale it down, evenly,
        // and measure the boxes against what it was actually given.
        let max = OcrEngine::MaxImageDimension().map_err(err("engine"))?;
        let longest = pw.max(ph);
        if longest > max {
            let scale = max as f64 / longest as f64;
            transform.SetScaledWidth(((pw as f64 * scale).floor() as u32).clamp(1, max)).map_err(err("decode"))?;
            transform.SetScaledHeight(((ph as f64 * scale).floor() as u32).clamp(1, max)).map_err(err("decode"))?;
            transform.SetInterpolationMode(BitmapInterpolationMode::Fant).map_err(err("decode"))?;
        }
        let bitmap = decoder
            .GetSoftwareBitmapTransformedAsync(
                BitmapPixelFormat::Bgra8,
                BitmapAlphaMode::Premultiplied,
                &transform,
                ExifOrientationMode::RespectExifOrientation,
                ColorManagementMode::DoNotColorManage,
            )
            .and_then(|op| op.join())
            .map_err(err("the image could not be read"))?;
        let bw = bitmap.PixelWidth().map_err(err("decode"))? as f64;
        let bh = bitmap.PixelHeight().map_err(err("decode"))? as f64;
        if bw <= 0.0 || bh <= 0.0 {
            return Ok(OcrLines { supported: true, reason: None, lines: Vec::new() });
        }

        let result = engine.RecognizeAsync(&bitmap).and_then(|op| op.join()).map_err(err("recognize"))?;
        let found = result.Lines().map_err(err("recognize"))?;
        let mut lines = Vec::new();
        for i in 0..found.Size().map_err(err("recognize"))? {
            let line = found.GetAt(i).map_err(err("recognize"))?;
            let text = line.Text().map_err(err("recognize"))?.to_string_lossy();
            if text.trim().is_empty() {
                continue;
            }
            // The line's box is the union of its words' (pixels, top-left origin).
            let words = line.Words().map_err(err("recognize"))?;
            let (mut x0, mut y0, mut x1, mut y1) = (f64::MAX, f64::MAX, f64::MIN, f64::MIN);
            for j in 0..words.Size().map_err(err("recognize"))? {
                let r = words.GetAt(j).and_then(|w| w.BoundingRect()).map_err(err("recognize"))?;
                x0 = x0.min(r.X as f64);
                y0 = y0.min(r.Y as f64);
                x1 = x1.max((r.X + r.Width) as f64);
                y1 = y1.max((r.Y + r.Height) as f64);
            }
            if x1 < x0 || y1 < y0 {
                continue;
            }
            let (x, y, w, h) = clamp_box(x0 / bw, y0 / bh, (x1 - x0) / bw, (y1 - y0) / bh);
            lines.push(OcrLine { text, x, y, w, h });
        }
        Ok(OcrLines { supported: true, reason: None, lines })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ocr_flip_moves_a_bottom_left_box_to_top_left_and_clamps() {
        // A line 0.1 high whose bottom edge sits 0.8 above the image's bottom:
        // its top is 0.1 below the image's top.
        let (x, y, w, h) = flip_to_top_left(0.2, 0.8, 0.5, 0.1);
        assert!((x - 0.2).abs() < 1e-9 && (w - 0.5).abs() < 1e-9 && (h - 0.1).abs() < 1e-9);
        assert!((y - 0.1).abs() < 1e-9, "y_top = 1 - (y + h), got {y}");
        // Vision can hand back a box a hair outside the image.
        let (x, y, w, h) = flip_to_top_left(-0.01, -0.02, 1.05, 0.5);
        assert!(x >= 0.0 && y >= 0.0 && x + w <= 1.0 + 1e-9 && y + h <= 1.0 + 1e-9, "clamped: {x} {y} {w} {h}");
    }

    /// `hello_top.png`: "hello" in rows 48..224 of 620, near the TOP. Without
    /// the bottom-left flip its box would start near 0.64.
    #[cfg(any(target_os = "macos", target_os = "ios", windows))]
    #[test]
    fn ocr_recognize_lines_finds_hello_near_the_top() {
        let bytes = std::fs::read(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/hello_top.png")).unwrap();
        let out = recognize_lines(&bytes).expect("ocr");
        assert!(out.supported, "OCR unsupported here: {:?}", out.reason);
        let line = out.lines.iter().find(|l| l.text.to_lowercase().contains("hello")).unwrap_or_else(|| panic!("no hello line: {:?}", out.lines));
        assert!(line.x >= 0.0 && line.w > 0.0 && line.x + line.w <= 1.0 + 1e-9, "x/w in 0..1: {line:?}");
        assert!(line.h > 0.0 && line.y + line.h <= 1.0 + 1e-9, "y/h in 0..1: {line:?}");
        assert!(line.y > 0.0 && line.y < 0.3, "top-left origin: the text sits near the top, got {line:?}");
        assert!(line.y + line.h < 0.5, "line ends in the upper half: {line:?}");
    }

    #[cfg(not(any(target_os = "macos", target_os = "ios", windows)))]
    #[test]
    fn ocr_recognize_lines_is_unsupported_on_this_platform() {
        let out = recognize_lines(b"anything").expect("no error on an unsupported platform");
        assert_eq!(out, OcrLines::unsupported("unsupported-platform"));
    }
}
