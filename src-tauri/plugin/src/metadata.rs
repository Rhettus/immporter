//! Capture date and camera identity, read from the first few MB of a file.
//!
//! Order of preference for the capture date: EXIF DateTimeOriginal (via
//! rawler for RAW files, kamadak-exif for JPEG/HEIC/TIFF), then the file's
//! creation time, then its modification time.

use std::io::Cursor;
use std::time::SystemTime;

use chrono::{DateTime, Local, NaiveDateTime};
use serde::{Deserialize, Serialize};

pub const RAW_EXTS: &[&str] = &[
    "orf", "ori", "arw", "srf", "sr2", "cr2", "cr3", "crw", "nef", "nrw", "raf", "rw2", "rwl", "dng",
    "pef", "srw", "3fr", "fff", "iiq", "erf", "mef", "mos", "mrw", "x3f", "kdc", "dcr",
];
pub const JPEG_EXTS: &[&str] = &["jpg", "jpeg"];
pub const OTHER_PHOTO_EXTS: &[&str] = &["heic", "heif", "hif", "tif", "tiff", "png", "avif"];
pub const VIDEO_EXTS: &[&str] = &["mov", "mp4", "m4v", "mts", "m2ts", "avi"];
/// Files that travel with a video of the same name (Canon/GoPro thumbnails).
pub const VIDEO_SIDECAR_EXTS: &[&str] = &["thm"];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Raw,
    Jpeg,
    Other,
    Video,
    /// Imported alongside a video of the same name, never on its own.
    Sidecar,
}

impl Kind {
    pub fn is_video_group(self) -> bool {
        matches!(self, Kind::Video | Kind::Sidecar)
    }
}

pub fn kind_for_ext(ext: &str) -> Option<Kind> {
    let e = ext.to_ascii_lowercase();
    if RAW_EXTS.contains(&e.as_str()) {
        Some(Kind::Raw)
    } else if JPEG_EXTS.contains(&e.as_str()) {
        Some(Kind::Jpeg)
    } else if OTHER_PHOTO_EXTS.contains(&e.as_str()) {
        Some(Kind::Other)
    } else if VIDEO_EXTS.contains(&e.as_str()) {
        Some(Kind::Video)
    } else if VIDEO_SIDECAR_EXTS.contains(&e.as_str()) {
        Some(Kind::Sidecar)
    } else {
        None
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum DateSource {
    Exif,
    Created,
    Modified,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct PhotoMeta {
    pub capture: Option<NaiveDateTime>,
    pub make: Option<String>,
    pub model: Option<String>,
    pub serial: Option<String>,
    pub image_number: Option<u32>,
    pub orientation: Option<u16>,
    pub lens: Option<String>,
    pub focal_length: Option<String>,
    pub aperture: Option<String>,
    pub shutter_speed: Option<String>,
    /// Videos only.
    pub duration_secs: Option<f64>,
    pub width: Option<u32>,
    pub height: Option<u32>,
}

impl PhotoMeta {
    /// Same shot according to EXIF: identical capture time and, where both
    /// sides know them, identical camera serial and image number.
    pub fn same_shot(&self, other: &PhotoMeta) -> bool {
        fn compatible<T: PartialEq>(a: &Option<T>, b: &Option<T>) -> bool {
            match (a, b) {
                (Some(a), Some(b)) => a == b,
                _ => true,
            }
        }
        self.capture.is_some()
            && self.capture == other.capture
            && compatible(&self.serial, &other.serial)
            && compatible(&self.image_number, &other.image_number)
    }
}

pub fn parse_exif_datetime(s: &str) -> Option<NaiveDateTime> {
    let s = s.trim().trim_end_matches('\0');
    NaiveDateTime::parse_from_str(s, "%Y:%m:%d %H:%M:%S")
        .or_else(|_| NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M:%S"))
        .or_else(|_| NaiveDateTime::parse_from_str(s, "%Y:%m:%d %H:%M:%S%.f"))
        .ok()
        // Cameras with unset clocks write all zeros, which fails to parse above.
        .filter(|d| d.and_utc().timestamp() > 0)
}

fn non_empty(s: &str) -> Option<String> {
    let t = s.trim().trim_end_matches('\0').trim();
    (!t.is_empty()).then(|| t.to_string())
}

/// Format focal length as filename-safe string (e.g. `50mm`, `24.5mm`).
pub fn format_focal_length(mm: f64) -> Option<String> {
    if !(mm > 0.0 && mm.is_finite()) {
        return None;
    }
    if (mm - mm.round()).abs() < 0.05 {
        Some(format!("{:.0}mm", mm.round()))
    } else {
        Some(format!("{mm:.1}mm"))
    }
}

/// Format aperture as filename-safe string (e.g. `f8`, `f2.8`).
pub fn format_aperture(fnum: f64) -> Option<String> {
    if !(fnum > 0.0 && fnum.is_finite()) {
        return None;
    }
    let s = format!("{fnum:.1}");
    let s = s.strip_suffix(".0").unwrap_or(&s);
    Some(format!("f{s}"))
}

/// Format shutter speed as filename-safe string (e.g. `1-250s`, `2s`, `1.5s`).
pub fn format_shutter_speed(num: u32, den: u32) -> Option<String> {
    if num == 0 || den == 0 {
        return None;
    }
    if num < den {
        let denom = (den as f64 / num as f64).round().max(1.0) as u32;
        Some(format!("1-{denom}s"))
    } else {
        let secs = num as f64 / den as f64;
        if (secs - secs.round()).abs() < 0.05 {
            Some(format!("{}s", secs.round() as u32))
        } else {
            let s = format!("{secs:.1}");
            let s = s.strip_suffix(".0").unwrap_or(&s);
            Some(format!("{s}s"))
        }
    }
}

/// Read metadata from a buffer holding (a prefix of) the file.
pub fn read_meta(buf: &[u8], kind: Kind) -> PhotoMeta {
    let mut meta = PhotoMeta::default();
    if kind == Kind::Raw {
        if let Some(m) = read_rawler(buf) {
            meta = m;
        }
    }
    if meta.capture.is_none()
        || meta.lens.is_none()
        || meta.focal_length.is_none()
        || meta.aperture.is_none()
        || meta.shutter_speed.is_none()
    {
        if let Some(m) = read_kamadak(buf) {
            // Keep any fields rawler already found.
            meta.capture = meta.capture.or(m.capture);
            meta.make = meta.make.or(m.make);
            meta.model = meta.model.or(m.model);
            meta.serial = meta.serial.or(m.serial);
            meta.image_number = meta.image_number.or(m.image_number);
            meta.orientation = meta.orientation.or(m.orientation);
            meta.lens = meta.lens.or(m.lens);
            meta.focal_length = meta.focal_length.or(m.focal_length);
            meta.aperture = meta.aperture.or(m.aperture);
            meta.shutter_speed = meta.shutter_speed.or(m.shutter_speed);
        }
    }
    meta
}

fn read_rawler(buf: &[u8]) -> Option<PhotoMeta> {
    use rawler::decoders::RawDecodeParams;
    use rawler::rawsource::RawSource;
    let src = RawSource::new_from_slice(buf);
    // rawler can panic on truncated/unknown data; never let that take a worker down.
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let decoder = rawler::get_decoder(&src).ok()?;
        let md = decoder.raw_metadata(&src, &RawDecodeParams::default()).ok()?;
        let e = &md.exif;
        Some(PhotoMeta {
            capture: e
                .date_time_original
                .as_deref()
                .or(e.create_date.as_deref())
                .and_then(parse_exif_datetime),
            make: non_empty(&md.make),
            model: non_empty(&md.model),
            serial: e.serial_number.as_deref().and_then(non_empty),
            image_number: e.image_number,
            orientation: e.orientation,
            lens: e.lens_model.as_deref().and_then(non_empty),
            focal_length: e
                .focal_length
                .filter(|r| r.d > 0)
                .and_then(|r| format_focal_length(r.n as f64 / r.d as f64)),
            aperture: e
                .fnumber
                .filter(|r| r.d > 0)
                .and_then(|r| format_aperture(r.n as f64 / r.d as f64)),
            shutter_speed: e
                .exposure_time
                .and_then(|r| format_shutter_speed(r.n, r.d)),
            ..Default::default()
        })
    }))
    .ok()
    .flatten()
}

fn read_kamadak(buf: &[u8]) -> Option<PhotoMeta> {
    use exif::{In, Tag, Value};
    let reader = exif::Reader::new();
    let ex = reader
        .read_from_container(&mut Cursor::new(buf))
        .or_else(|_| reader.read_raw(buf.to_vec()))
        .ok()?;
    let string = |tag: Tag| -> Option<String> {
        let f = ex.get_field(tag, In::PRIMARY)?;
        match &f.value {
            Value::Ascii(v) => v.first().and_then(|b| non_empty(&String::from_utf8_lossy(b))),
            _ => non_empty(&f.display_value().to_string()),
        }
    };
    let uint = |tag: Tag| ex.get_field(tag, In::PRIMARY).and_then(|f| f.value.get_uint(0));
    let rational = |tag: Tag| -> Option<(u32, u32)> {
        match &ex.get_field(tag, In::PRIMARY)?.value {
            Value::Rational(v) => v.first().map(|r| (r.num, r.denom)),
            _ => None,
        }
    };
    Some(PhotoMeta {
        capture: string(Tag::DateTimeOriginal)
            .or_else(|| string(Tag::DateTimeDigitized))
            .or_else(|| string(Tag::DateTime))
            .and_then(|s| parse_exif_datetime(&s)),
        make: string(Tag::Make),
        model: string(Tag::Model),
        serial: string(Tag::BodySerialNumber),
        image_number: ex.get_field(Tag(exif::Context::Tiff, 0x9211), In::PRIMARY).and_then(|f| f.value.get_uint(0)),
        orientation: uint(Tag::Orientation).map(|v| v as u16),
        lens: string(Tag::LensModel),
        focal_length: rational(Tag::FocalLength)
            .filter(|&(_, d)| d > 0)
            .and_then(|(n, d)| format_focal_length(n as f64 / d as f64)),
        aperture: rational(Tag::FNumber)
            .filter(|&(_, d)| d > 0)
            .and_then(|(n, d)| format_aperture(n as f64 / d as f64)),
        shutter_speed: rational(Tag::ExposureTime).and_then(|(n, d)| format_shutter_speed(n, d)),
        ..Default::default()
    })
}

/// Resolve the date used for folder/file naming.
pub fn capture_or_file_time(
    meta: &PhotoMeta,
    created: Option<SystemTime>,
    modified: Option<SystemTime>,
) -> Option<(NaiveDateTime, DateSource)> {
    let local = |t: SystemTime| DateTime::<Local>::from(t).naive_local();
    meta.capture
        .map(|c| (c, DateSource::Exif))
        .or_else(|| created.map(|t| (local(t), DateSource::Created)))
        .or_else(|| modified.map(|t| (local(t), DateSource::Modified)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_exif_dates() {
        assert_eq!(
            parse_exif_datetime("2026:08:20 07:37:10").unwrap().to_string(),
            "2026-08-20 07:37:10"
        );
        assert!(parse_exif_datetime("0000:00:00 00:00:00").is_none());
        assert!(parse_exif_datetime("").is_none());
    }

    #[test]
    fn same_shot_requires_matching_identity() {
        let a = PhotoMeta {
            capture: parse_exif_datetime("2026:08:20 07:37:10"),
            serial: Some("X".into()),
            image_number: Some(5),
            ..Default::default()
        };
        let mut b = a.clone();
        assert!(a.same_shot(&b));
        b.serial = None;
        assert!(a.same_shot(&b));
        b.image_number = Some(6);
        assert!(!a.same_shot(&b));
        assert!(!PhotoMeta::default().same_shot(&PhotoMeta::default()));
    }

    #[test]
    fn kinds() {
        assert_eq!(kind_for_ext("ORF"), Some(Kind::Raw));
        assert_eq!(kind_for_ext("ori"), Some(Kind::Raw));
        assert_eq!(kind_for_ext("JPG"), Some(Kind::Jpeg));
        assert_eq!(kind_for_ext("heic"), Some(Kind::Other));
        assert_eq!(kind_for_ext("MOV"), Some(Kind::Video));
        assert_eq!(kind_for_ext("thm"), Some(Kind::Sidecar));
        assert_eq!(kind_for_ext("xmp"), None);
    }

    #[test]
    fn formats_exif_fields() {
        assert_eq!(format_focal_length(50.0).as_deref(), Some("50mm"));
        assert_eq!(format_focal_length(50.02).as_deref(), Some("50mm"));
        assert_eq!(format_focal_length(24.5).as_deref(), Some("24.5mm"));
        assert_eq!(format_focal_length(0.0), None);
        assert_eq!(format_focal_length(-10.0), None);
        assert_eq!(format_focal_length(f64::NAN), None);

        assert_eq!(format_aperture(8.0).as_deref(), Some("f8"));
        assert_eq!(format_aperture(2.8).as_deref(), Some("f2.8"));
        assert_eq!(format_aperture(1.4).as_deref(), Some("f1.4"));
        assert_eq!(format_aperture(0.0), None);
        assert_eq!(format_aperture(f64::INFINITY), None);

        assert_eq!(format_shutter_speed(1, 250).as_deref(), Some("1-250s"));
        assert_eq!(format_shutter_speed(10, 2500).as_deref(), Some("1-250s"));
        assert_eq!(format_shutter_speed(2, 1).as_deref(), Some("2s"));
        assert_eq!(format_shutter_speed(1, 1).as_deref(), Some("1s"));
        assert_eq!(format_shutter_speed(5, 2).as_deref(), Some("2.5s"));
        assert_eq!(format_shutter_speed(20, 10).as_deref(), Some("2s"));
        assert_eq!(format_shutter_speed(0, 250), None);
        assert_eq!(format_shutter_speed(1, 0), None);
    }
}
