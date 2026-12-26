//! Fast previews: find the largest JPEG embedded in (a prefix of) a file,
//! downscale it and cache the result in the app cache directory.
//!
//! Almost every RAW format stores its preview JPEG before the sensor data, so
//! reading a few MB is enough. A generic JPEG marker walk works across formats
//! (ORF, ARW, NEF, CR2, CR3, RAF, DNG, …) without format-specific parsers.

use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};

use image::{DynamicImage, ImageFormat};

use crate::metadata::{self, Kind};
use crate::readonly;
use crate::scan::Session;

pub const THUMB_MAX: u32 = 480;
/// First read size; most previews sit well inside this.
pub const PREFIX_SMALL: usize = 3 * 1024 * 1024;
/// Second read size when a preview starts in the prefix but is truncated.
pub const PREFIX_LARGE: usize = 16 * 1024 * 1024;
/// Maximum standalone/paired JPEG size served directly to the lightbox.
const MAX_DIRECT_JPEG: u64 = 64 * 1024 * 1024;
/// Minimum long edge we consider a full-size preview before extending to `PREFIX_LARGE`.
const FULL_PREVIEW_EDGE: u16 = 1200;

#[derive(Debug, PartialEq)]
pub struct PreviewResponse {
    pub status: u16,
    pub headers: Vec<(&'static str, String)>,
    pub body: Vec<u8>,
}

fn preview_not_found() -> PreviewResponse {
    PreviewResponse { status: 404, headers: vec![], body: vec![] }
}

/// EXIF orientation (1..=8) stored inside a JPEG's own APP1 Exif header, or 1 when absent.
pub fn jpeg_exif_orientation(jpeg: &[u8]) -> u16 {
    let find = || -> Option<u16> {
        if jpeg.get(0..2)? != [0xFF, 0xD8] {
            return None;
        }
        let mut at = 2usize;
        while at + 4 <= jpeg.len() && jpeg[at] == 0xFF {
            let m = jpeg[at + 1];
            if m == 0xDA || m == 0xD9 {
                return None;
            }
            if m == 0xFF {
                at += 1;
                continue;
            }
            let len = u16::from_be_bytes([jpeg[at + 2], jpeg[at + 3]]) as usize;
            if len < 2 || at + 2 + len > jpeg.len() {
                return None;
            }
            if m == 0xE1 && jpeg.get(at + 4..at + 10) == Some(b"Exif\0\0") {
                let t = at + 10;
                let le = match jpeg.get(t..t + 2)? {
                    b"II" => true,
                    b"MM" => false,
                    _ => return None,
                };
                let r16 = |o: usize| -> Option<u16> {
                    let s = jpeg.get(t + o..t + o + 2)?;
                    Some(if le { u16::from_le_bytes([s[0], s[1]]) } else { u16::from_be_bytes([s[0], s[1]]) })
                };
                let r32 = |o: usize| -> Option<usize> {
                    let s = jpeg.get(t + o..t + o + 4)?;
                    Some(if le { u32::from_le_bytes([s[0], s[1], s[2], s[3]]) } else { u32::from_be_bytes([s[0], s[1], s[2], s[3]]) } as usize)
                };
                let ifd = r32(4)?;
                for n in 0..usize::from(r16(ifd)?).min(64) {
                    let e = ifd + 2 + n * 12;
                    if r16(e)? == 0x0112 {
                        return r16(e + 8).filter(|o| (1..=8).contains(o));
                    }
                }
                return None;
            }
            at += 2 + len;
        }
        None
    };
    find().unwrap_or(1)
}

/// Splice a minimal 36-byte EXIF APP1 Orientation segment right after SOI (`FF D8`)
/// so browsers (`<img src="preview://...">`) apply the RAW container's orientation
/// natively without decoding or re-encoding the JPEG.
pub fn inject_exif_orientation(jpeg: &[u8], orient: u16) -> Vec<u8> {
    if !(2..=8).contains(&orient) || jpeg.len() < 2 || jpeg[0..2] != [0xFF, 0xD8] {
        return jpeg.to_vec();
    }
    let app1: [u8; 36] = [
        0xFF, 0xE1, // APP1
        0x00, 0x22, // length = 34 bytes (2 len + 6 Exif\0\0 + 8 TIFF hdr + 2 count + 12 entry + 4 next)
        b'E', b'x', b'i', b'f', 0x00, 0x00,
        b'I', b'I', 0x2A, 0x00, 0x08, 0x00, 0x00, 0x00, // little-endian TIFF header, IFD0 @ 8
        0x01, 0x00, // 1 IFD0 entry
        0x12, 0x01, // Tag 0x0112 = Orientation
        0x03, 0x00, // Type 3 = SHORT
        0x01, 0x00, 0x00, 0x00, // Count = 1
        orient as u8, 0x00, 0x00, 0x00, // Value = orient
        0x00, 0x00, 0x00, 0x00, // Next IFD = 0
    ];
    let mut out = Vec::with_capacity(jpeg.len() + app1.len());
    out.extend_from_slice(&jpeg[..2]);
    out.extend_from_slice(&app1);
    out.extend_from_slice(&jpeg[2..]);
    out
}

/// Serve `preview://<gen>/<item>` directly from the source file without re-encoding:
/// - Paired or standalone JPEG: streams the JPEG bytes directly (`X-Orientation: 1`,
///   letting the browser apply the JPEG's own EXIF orientation).
/// - RAW: extracts the largest embedded JPEG from the file prefix and reports any
///   container EXIF orientation via `X-Orientation` when the embedded JPEG lacks its own.
pub fn serve_full(session: Option<&Session>, path: &str) -> PreviewResponse {
    let parts: Vec<&str> = path.trim_matches('/').split('/').collect();
    let [gen, item] = parts.as_slice() else { return preview_not_found() };
    let (Ok(gen), Ok(item_idx)) = (gen.parse::<u64>(), item.parse::<usize>()) else {
        return preview_not_found();
    };
    let Some(s) = session.filter(|s| s.gen == gen) else { return preview_not_found() };
    let Some(it) = s.items.get(item_idx) else { return preview_not_found() };
    let Some(primary) = it.files.first() else { return preview_not_found() };
    if primary.kind.is_video_group() {
        return preview_not_found();
    }

    // Prefer a standalone or paired JPEG directly when present and reasonably sized.
    if let Some(jpeg_file) = it.files.iter().find(|f| f.kind == Kind::Jpeg && f.size > 0 && f.size <= MAX_DIRECT_JPEG) {
        if let Ok(fh) = readonly::open_read(&jpeg_file.path, false) {
            let mut body = Vec::with_capacity(jpeg_file.size as usize);
            if fh.take(MAX_DIRECT_JPEG).read_to_end(&mut body).is_ok() && !body.is_empty() {
                return PreviewResponse {
                    status: 200,
                    headers: vec![
                        ("Content-Type", "image/jpeg".into()),
                        ("Cache-Control", "private, max-age=300".into()),
                        ("Access-Control-Allow-Origin", "*".into()),
                        ("X-Orientation", "1".into()),
                        ("Access-Control-Expose-Headers", "X-Orientation".into()),
                    ],
                    body,
                };
            }
        }
    }

    // RAW (or other non-JPEG): extract the largest embedded JPEG from the file prefix.
    let Ok(mut fh) = readonly::open_read(&primary.path, false) else { return preview_not_found() };
    let small_limit = primary.size.min(PREFIX_SMALL as u64) as usize;
    let mut buf = Vec::with_capacity(small_limit);
    if fh.by_ref().take(small_limit as u64).read_to_end(&mut buf).is_err() {
        return preview_not_found();
    }
    let mut scan = find_largest_jpeg(&buf, false);
    let need_more = scan.truncated
        || scan.best.as_ref().is_none_or(|h| h.width.max(h.height) < FULL_PREVIEW_EDGE);
    let large_limit = primary.size.min(PREFIX_LARGE as u64) as usize;
    if need_more && buf.len() < large_limit {
        let extra = (large_limit - buf.len()) as u64;
        if fh.take(extra).read_to_end(&mut buf).is_ok() {
            scan = find_largest_jpeg(&buf, false);
        }
    }
    let Some(hit) = scan.best else { return preview_not_found() };
    let jpeg = &buf[hit.start..hit.end];

    // If the embedded JPEG carries its own EXIF orientation, the browser handles it natively.
    // Otherwise splice a minimal EXIF Orientation APP1 segment so `new Image()` rotates it
    // natively without decoding or re-encoding the JPEG.
    let extra_orient = if jpeg_exif_orientation(jpeg) != 1 {
        1
    } else {
        metadata::read_meta(&buf, primary.kind)
            .orientation
            .filter(|o| (1..=8).contains(o))
            .unwrap_or(1)
    };
    let body = if extra_orient != 1 {
        inject_exif_orientation(jpeg, extra_orient)
    } else {
        jpeg.to_vec()
    };

    PreviewResponse {
        status: 200,
        headers: vec![
            ("Content-Type", "image/jpeg".into()),
            ("Cache-Control", "private, max-age=300".into()),
            ("Access-Control-Allow-Origin", "*".into()),
            ("X-Orientation", extra_orient.to_string()),
            ("Access-Control-Expose-Headers", "X-Orientation".into()),
        ],
        body,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JpegHit {
    pub start: usize,
    pub end: usize,
    pub width: u16,
    pub height: u16,
}

#[derive(Debug, Default)]
pub struct JpegScan {
    pub best: Option<JpegHit>,
    /// A plausible JPEG started but ran past the end of the buffer.
    pub truncated: bool,
}

enum Walk {
    Complete(JpegHit),
    Truncated,
    Invalid,
}

/// Walk JPEG markers from an SOI at `start`. Returns the full extent of the
/// JPEG and its dimensions.
fn walk_jpeg(buf: &[u8], start: usize) -> Walk {
    let mut i = start + 2;
    let (mut w, mut h) = (0u16, 0u16);
    loop {
        if i + 4 > buf.len() {
            return Walk::Truncated;
        }
        if buf[i] != 0xFF {
            return Walk::Invalid;
        }
        let marker = buf[i + 1];
        match marker {
            0xFF => {
                i += 1; // fill byte
                continue;
            }
            0xD8 | 0x00 => return Walk::Invalid,
            0xD9 => return Walk::Invalid, // EOI before SOS
            0x01 | 0xD0..=0xD7 => {
                i += 2;
                continue;
            }
            _ => {}
        }
        let len = u16::from_be_bytes([buf[i + 2], buf[i + 3]]) as usize;
        if len < 2 {
            return Walk::Invalid;
        }
        // Only accept browser-decodable DCT JPEG frames (SOF0 Baseline, SOF1 Extended,
        // SOF2 Progressive). Reject SOF3 (Lossless JPEG, used by Canon CR2 / DNG RAW
        // sensor data) and other non-DCT SOF markers so RAW slices never beat previews.
        if matches!(marker, 0xC0..=0xC2) {
            if i + 9 > buf.len() {
                return Walk::Truncated;
            }
            h = u16::from_be_bytes([buf[i + 5], buf[i + 6]]);
            w = u16::from_be_bytes([buf[i + 7], buf[i + 8]]);
        } else if matches!(marker, 0xC3..=0xCF) && !matches!(marker, 0xC4 | 0xC8 | 0xCC) {
            return Walk::Invalid;
        }
        if marker == 0xDA {
            if w == 0 || h == 0 {
                return Walk::Invalid;
            }
            // Entropy-coded data: scan for a marker that isn't stuffing or RST.
            let mut j = i + 2 + len;
            loop {
                if j + 1 >= buf.len() {
                    return Walk::Truncated;
                }
                if buf[j] == 0xFF {
                    let m = buf[j + 1];
                    if m == 0x00 || (0xD0..=0xD7).contains(&m) || m == 0xFF {
                        j += if m == 0xFF { 1 } else { 2 };
                        continue;
                    }
                    if m == 0xD9 {
                        return Walk::Complete(JpegHit { start, end: j + 2, width: w, height: h });
                    }
                    // Another segment (progressive JPEGs have several scans).
                    i = j;
                    break;
                }
                j += 1;
            }
            continue;
        }
        i += 2 + len;
    }
}

fn area(h: &JpegHit) -> u64 {
    h.width as u64 * h.height as u64
}

/// Find the cheapest JPEG to build a thumbnail from inside `buf`: the smallest
/// complete one whose long edge reaches `THUMB_MAX` (decoding a 24 MP preview
/// for a 480 px tile is wasted work), else the largest complete one.
pub fn find_thumb_jpeg(buf: &[u8], skip_offset_zero: bool) -> JpegScan {
    let big = |h: &JpegHit| h.width.max(h.height) as u32 >= THUMB_MAX;
    scan_jpegs(buf, skip_offset_zero, |hit, best| match (big(hit), big(best)) {
        (true, true) => area(hit) < area(best),
        (false, false) => area(hit) > area(best),
        (is_big, _) => is_big,
    })
}

/// Find the largest complete JPEG inside `buf`, for the full-screen lightbox.
pub fn find_largest_jpeg(buf: &[u8], skip_offset_zero: bool) -> JpegScan {
    scan_jpegs(buf, skip_offset_zero, |hit, best| area(hit) > area(best))
}

/// Walk every JPEG inside `buf` and keep the one `better` prefers. Ignores any
/// that start at `skip_offset_zero` (used for plain JPEG files, where offset 0
/// is the full-size image itself).
fn scan_jpegs(buf: &[u8], skip_offset_zero: bool, better: impl Fn(&JpegHit, &JpegHit) -> bool) -> JpegScan {
    let mut scan = JpegScan::default();
    let mut i = 0usize;
    while i + 3 < buf.len() {
        let Some(pos) = memchr3(&buf[i..]) else { break };
        let start = i + pos;
        if skip_offset_zero && start == 0 {
            i = start + 3;
            continue;
        }
        match walk_jpeg(buf, start) {
            Walk::Complete(hit) => {
                if scan.best.as_ref().map_or(true, |b| better(&hit, b)) {
                    scan.best = Some(hit.clone());
                }
                // Skip past this JPEG; nested EXIF thumbnails are smaller anyway.
                i = hit.end;
            }
            Walk::Truncated => {
                scan.truncated = true;
                i = start + 3;
            }
            Walk::Invalid => i = start + 3,
        }
    }
    scan
}

/// Locate the byte sequence FF D8 FF.
fn memchr3(hay: &[u8]) -> Option<usize> {
    hay.windows(3).position(|w| w == [0xFF, 0xD8, 0xFF])
}

/// Decode, orient and downscale a JPEG to a cached thumbnail (JPEG bytes).
pub fn make_thumb(jpeg: &[u8], orientation: Option<u16>) -> Result<Vec<u8>, String> {
    let img = image::load_from_memory_with_format(jpeg, ImageFormat::Jpeg).map_err(|e| e.to_string())?;
    let img = img.thumbnail(THUMB_MAX, THUMB_MAX);
    let img = apply_orientation(img, orientation);
    let mut out = Vec::with_capacity(64 * 1024);
    let rgb = DynamicImage::ImageRgb8(img.to_rgb8());
    let mut enc = image::codecs::jpeg::JpegEncoder::new_with_quality(Cursor::new(&mut out), 82);
    enc.encode_image(&rgb).map_err(|e| e.to_string())?;
    Ok(out)
}

fn apply_orientation(img: DynamicImage, orientation: Option<u16>) -> DynamicImage {
    match orientation.unwrap_or(1) {
        2 => img.fliph(),
        3 => img.rotate180(),
        4 => img.flipv(),
        5 => img.rotate90().fliph(),
        6 => img.rotate90(),
        7 => img.rotate270().fliph(),
        8 => img.rotate270(),
        _ => img,
    }
}

/// Thumbnail cache on local disk (never on the source volume).
pub struct ThumbCache {
    dir: PathBuf,
}

impl ThumbCache {
    pub fn new(dir: PathBuf) -> std::io::Result<Self> {
        std::fs::create_dir_all(&dir)?;
        Ok(Self { dir })
    }

    pub fn key(volume_id: &str, path: &Path, size: u64, mtime: i64) -> String {
        let mut h = blake3::Hasher::new();
        h.update(volume_id.as_bytes());
        h.update(path.to_string_lossy().as_bytes());
        h.update(&size.to_le_bytes());
        h.update(&mtime.to_le_bytes());
        h.finalize().to_hex()[..32].to_string()
    }

    pub fn path_for(&self, key: &str) -> Option<PathBuf> {
        // Keys are hex we generated; reject anything else (protocol handler input).
        if key.len() != 32 || !key.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        Some(self.dir.join(&key[..2]).join(format!("{key}.jpg")))
    }

    pub fn exists(&self, key: &str) -> bool {
        self.path_for(key).is_some_and(|p| p.exists())
    }

    pub fn get(&self, key: &str) -> Option<Vec<u8>> {
        std::fs::read(self.path_for(key)?).ok()
    }

    pub fn get_meta(&self, key: &str) -> Option<crate::metadata::PhotoMeta> {
        let p = self.path_for(key)?.with_extension("json");
        serde_json::from_slice(&std::fs::read(p).ok()?).ok()
    }

    pub fn put_meta(&self, key: &str, meta: &crate::metadata::PhotoMeta) -> std::io::Result<()> {
        let p = self.path_for(key).ok_or_else(|| std::io::Error::other("bad key"))?.with_extension("json");
        self.write_atomic(&p, &serde_json::to_vec(meta)?)
    }

    pub fn put(&self, key: &str, data: &[u8]) -> std::io::Result<()> {
        let p = self.path_for(key).ok_or_else(|| std::io::Error::other("bad key"))?;
        self.write_atomic(&p, data)
    }

    fn write_atomic(&self, p: &Path, data: &[u8]) -> std::io::Result<()> {
        std::fs::create_dir_all(p.parent().unwrap())?;
        let mut tmp = p.as_os_str().to_owned();
        tmp.push(".tmp");
        std::fs::write(&tmp, data)?;
        std::fs::rename(tmp, p)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tiny_jpeg(w: u32, h: u32) -> Vec<u8> {
        let img = image::RgbImage::from_pixel(w, h, image::Rgb([200, 100, 50]));
        let mut out = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(Cursor::new(&mut out), 80)
            .encode_image(&img)
            .unwrap();
        out
    }

    #[test]
    fn finds_smallest_big_enough_jpeg() {
        let small = tiny_jpeg(32, 24);
        let big = tiny_jpeg(640, 480);
        let mut buf = vec![0x49, 0x49, 0x2A, 0x00];
        buf.extend(std::iter::repeat(7u8).take(1000));
        buf.extend(&small);
        buf.extend(std::iter::repeat(0xFFu8).take(10));
        let big_start = buf.len();
        buf.extend(&big);
        buf.extend(std::iter::repeat(3u8).take(5000));
        let scan = find_thumb_jpeg(&buf, false);
        let best = scan.best.unwrap();
        assert_eq!((best.width, best.height), (640, 480));
        assert_eq!(best.start, big_start);
        assert_eq!(&buf[best.start..best.end], &big[..]);
        assert!(!scan.truncated);
        let thumb = make_thumb(&buf[best.start..best.end], Some(6)).unwrap();
        let t = image::load_from_memory(&thumb).unwrap();
        assert_eq!((t.width(), t.height()), (360, 480)); // rotated, max 480
    }

    #[test]
    fn prefers_smallest_jpeg_that_is_big_enough() {
        let mut buf = vec![0u8; 16];
        let mut starts = Vec::new();
        for (w, h) in [(160, 120), (1600, 1200), (6000, 4000)] {
            starts.push(buf.len());
            buf.extend(tiny_jpeg(w, h));
            buf.extend([9u8; 8]);
        }
        let scan = find_thumb_jpeg(&buf, false);
        let best = scan.best.unwrap();
        assert_eq!((best.width, best.height), (1600, 1200));
        assert_eq!(best.start, starts[1]);
        assert!(!scan.truncated);
        // The lightbox wants the full-size one from the same file.
        let best = find_largest_jpeg(&buf, false).best.unwrap();
        assert_eq!((best.width, best.height), (6000, 4000));
        assert_eq!(best.start, starts[2]);
    }

    #[test]
    fn reports_truncation_beside_small_jpeg() {
        let mut buf = tiny_jpeg(160, 120);
        buf.extend([9u8; 8]);
        let big = tiny_jpeg(6000, 4000);
        buf.extend(&big[..big.len() / 2]);
        let scan = find_thumb_jpeg(&buf, false);
        assert_eq!(scan.best.unwrap().width, 160);
        assert!(scan.truncated);
    }

    #[test]
    fn only_small_jpegs_picks_the_largest() {
        let mut buf = tiny_jpeg(160, 120);
        buf.extend([9u8; 8]);
        buf.extend(tiny_jpeg(320, 240));
        buf.extend([9u8; 8]);
        buf.extend(tiny_jpeg(64, 48));
        let best = find_thumb_jpeg(&buf, false).best.unwrap();
        assert_eq!((best.width, best.height), (320, 240));
    }

    #[test]
    fn reports_truncation() {
        let big = tiny_jpeg(640, 480);
        let mut buf = vec![0u8; 100];
        buf.extend(&big[..big.len() / 2]);
        let scan = find_thumb_jpeg(&buf, false);
        assert!(scan.best.is_none());
        assert!(scan.truncated);
    }

    #[test]
    fn cache_rejects_bad_keys() {
        let dir = tempfile::tempdir().unwrap();
        let c = ThumbCache::new(dir.path().into()).unwrap();
        assert!(c.path_for("../../etc/passwd").is_none());
        let k = ThumbCache::key("v", Path::new("/a/b.orf"), 1, 2);
        c.put(&k, b"x").unwrap();
        assert_eq!(c.get(&k).unwrap(), b"x");
    }

    #[test]
    fn serve_full_extracts_embedded_jpeg_and_guards_session() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path().join("DCIM/100");
        std::fs::create_dir_all(&dir).unwrap();
        let big = tiny_jpeg(1600, 1200);
        let mut raw = vec![0x49, 0x49, 0x2A, 0x00, 0x08, 0x00, 0x00, 0x00];
        raw.extend(std::iter::repeat(0u8).take(128));
        raw.extend(&big);
        raw.extend(std::iter::repeat(5u8).take(256));
        std::fs::write(dir.join("P1.ORF"), &raw).unwrap();
        std::fs::write(dir.join("CLIP.MOV"), b"not-a-jpeg").unwrap();
        let root = crate::scan::source_root(d.path());
        let s = Session::new(
            "v".into(),
            root.clone(),
            crate::scan::pair(crate::scan::walk(&root, "v")),
            std::sync::Arc::new(|_, _| {}),
        );
        let raw_idx = s.items.iter().position(|i| i.files[0].name == "P1.ORF").unwrap();
        let vid_idx = s.items.iter().position(|i| i.files[0].name == "CLIP.MOV").unwrap();

        let r = serve_full(Some(&s), &format!("/{}/{raw_idx}", s.gen));
        assert_eq!(r.status, 200);
        assert_eq!(r.body, big);
        assert!(r.headers.contains(&("Content-Type", "image/jpeg".into())));
        assert!(r.headers.contains(&("Access-Control-Allow-Origin", "*".into())));
        assert!(r.headers.contains(&("X-Orientation", "1".into())));

        // Videos, wrong generation, out-of-range id, and traversal all 404.
        assert_eq!(serve_full(Some(&s), &format!("/{}/{vid_idx}", s.gen)).status, 404);
        assert_eq!(serve_full(Some(&s), &format!("/{}/{raw_idx}", s.gen + 1)).status, 404);
        assert_eq!(serve_full(Some(&s), &format!("/{}/999", s.gen)).status, 404);
        assert_eq!(serve_full(Some(&s), "/../../etc/passwd").status, 404);
        assert_eq!(serve_full(None, &format!("/{}/{raw_idx}", s.gen)).status, 404);
    }

    #[test]
    fn inject_exif_orientation_produces_valid_jpeg() {
        let base = tiny_jpeg(64, 48);
        assert_eq!(jpeg_exif_orientation(&base), 1);
        let oriented = inject_exif_orientation(&base, 6);
        assert_eq!(jpeg_exif_orientation(&oriented), 6);
        let decoded = image::load_from_memory(&oriented).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (64, 48));
    }

    #[test]
    fn ignores_lossless_sof3_raw_stream() {
        let preview = tiny_jpeg(640, 480);
        // Fake larger SOF3 (0xC3) lossless stream like Canon CR2 sensor data.
        let sof3: Vec<u8> = vec![
            0xFF, 0xD8,
            0xFF, 0xC3, 0x00, 0x0B, 0x0E, 0x0A, 0xE0, 0x07, 0x50, 0x01, 0x00, // 1872x2784
            0xFF, 0xDA, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00,
            0x12, 0x34, 0xFF, 0xD9,
        ];
        let mut buf = vec![0x49, 0x49, 0x2A, 0x00];
        buf.extend(&preview);
        buf.extend(&sof3);
        let scan = find_largest_jpeg(&buf, false);
        let best = scan.best.unwrap();
        assert_eq!((best.width, best.height), (640, 480));
        assert!(!scan.truncated);
    }

    /// Run against real files: `SAMPLE_DIR=~/Pictures/2026/August cargo test -- --ignored samples`
    #[test]
    #[ignore]
    fn samples() {
        let dir = std::env::var("SAMPLE_DIR").expect("SAMPLE_DIR");
        for e in std::fs::read_dir(dir).unwrap().flatten().take(20) {
            let p = e.path();
            let ext = p.extension().map(|e| e.to_string_lossy().to_string()).unwrap_or_default();
            let Some(kind) = crate::metadata::kind_for_ext(&ext) else { continue };
            let t = std::time::Instant::now();
            let buf = crate::readonly::read_prefix(&p, PREFIX_SMALL).unwrap();
            let meta = crate::metadata::read_meta(&buf, kind);
            let scan = find_thumb_jpeg(&buf, kind == crate::metadata::Kind::Jpeg);
            println!("{:?} {:?} {:?} truncated={} {:?}", p.file_name().unwrap(), meta, scan.best, scan.truncated, t.elapsed());
        }
    }
}
