//! Folder and file-name templates, e.g. `{YYYY}/{MMMM}` → `2026/October`.
//!
//! Tokens: {YYYY} {YY} {MM} {M} {MMMM} {MMM} {DD} {D} {HH} {mm} {ss}
//!         {make} {camera} {lens} {focal_length} {aperture} {speed}
//!         {original} {999} {9999} {seq} {counter}

use std::path::PathBuf;

use chrono::{Datelike, NaiveDateTime, Timelike};

pub struct Ctx<'a> {
    pub date: NaiveDateTime,
    pub make: Option<&'a str>,
    pub model: Option<&'a str>,
    /// Original file name without extension.
    pub original: &'a str,
    pub seq: u32,
    pub counter: u32,
    pub lens: Option<&'a str>,
    pub focal_length: Option<&'a str>,
    pub aperture: Option<&'a str>,
    pub shutter_speed: Option<&'a str>,
}

pub const TOKENS: &[&str] = &[
    "YYYY", "YY", "MMMM", "MMM", "MM", "M", "DD", "D", "HH", "mm", "ss", "make", "camera", "lens", "focal_length",
    "aperture", "speed", "original", "999", "9999", "seq", "counter", "filename", "year", "month", "day",
    "datecaptured", "timecaptured",
];

fn trailing_digits(stem: &str, count: usize) -> String {
    let bytes = stem.as_bytes();
    let Some(end) = bytes.iter().rposition(|b| b.is_ascii_digit()) else {
        return String::new();
    };
    let start = bytes[..=end]
        .iter()
        .rposition(|b| !b.is_ascii_digit())
        .map_or(0, |i| i + 1);
    let run = &stem[start..=end];
    let keep = run.len().min(count);
    run[run.len() - keep..].to_string()
}

fn token(name: &str, c: &Ctx) -> Option<String> {
    let d = &c.date;
    let (key, pattern) = name.split_once(':').unwrap_or((name, ""));
    if matches!(key, "datecaptured" | "timecaptured") {
        let mut rest = if pattern.is_empty() {
            if key == "datecaptured" { "YYYY-MM-DD" } else { "HHmmss" }
        } else {
            pattern
        };
        let mut result = String::new();
        while !rest.is_empty() {
            if let Some(part) = ["YYYY", "YY", "MM", "DD", "HH", "mm", "ss"]
                .into_iter().find(|part| rest.starts_with(part))
            {
                result.push_str(&token(part, c).unwrap_or_default());
                rest = &rest[part.len()..];
            } else {
                let ch = rest.chars().next()?;
                result.push(ch);
                rest = &rest[ch.len_utf8()..];
            }
        }
        return Some(result);
    }
    let text = match name {
        "YYYY" | "year" => format!("{:04}", d.year()),
        "YY" => format!("{:02}", d.year() % 100),
        "MMMM" => d.format("%B").to_string(),
        "MMM" => d.format("%b").to_string(),
        "MM" | "month" => format!("{:02}", d.month()),
        "M" => d.month().to_string(),
        "DD" | "day" => format!("{:02}", d.day()),
        "D" => d.day().to_string(),
        "HH" => format!("{:02}", d.hour()),
        "mm" => format!("{:02}", d.minute()),
        "ss" => format!("{:02}", d.second()),
        "make" => c.make.unwrap_or("Unknown").to_string(),
        "camera" => c.model.unwrap_or("Unknown").to_string(),
        "original" | "filename" => c.original.to_string(),
        "999" => trailing_digits(c.original, 3),
        "9999" => trailing_digits(c.original, 4),
        "seq" => format!("{:04}", c.seq),
        "counter" => format!("{:04}", c.counter),
        "lens" => c.lens.unwrap_or("").to_string(),
        "focal_length" => c.focal_length.unwrap_or("").to_string(),
        "aperture" => c.aperture.unwrap_or("").to_string(),
        "speed" => c.shutter_speed.unwrap_or("").to_string(),
        _ => return None,
    };
    // a lens such as "EF24-105mm f/4L" is one name: only a slash typed in the template makes a folder
    Some(text.replace(['/', '\\'], "-"))
}

pub fn uses_counter(tpl: &str) -> bool {
    tpl.contains("{counter}")
}

/// Advance the persistent 1..=9999 counter by `count`, wrapping `9999 -> 1`.
pub fn advance_counter(start: u32, count: u32) -> u32 {
    let base = if start == 0 { 1 } else { ((start - 1) % 9999) + 1 };
    ((base - 1 + (count % 9999)) % 9999) + 1
}

/// Expand tokens. Unknown `{tokens}` are kept literally so typos are visible.
pub fn expand(tpl: &str, c: &Ctx) -> String {
    let mut out = String::with_capacity(tpl.len() + 16);
    let mut rest = tpl;
    while let Some(open) = rest.find('{') {
        out.push_str(&rest[..open]);
        let after = &rest[open + 1..];
        match after.find('}') {
            Some(close) => {
                let name = &after[..close];
                match token(name, c) {
                    Some(v) => out.push_str(&v),
                    None => {
                        out.push('{');
                        out.push_str(name);
                        out.push('}');
                    }
                }
                rest = &after[close + 1..];
            }
            None => {
                out.push_str(&rest[open..]);
                rest = "";
            }
        }
    }
    out.push_str(rest);
    out
}

/// Make a single path component safe on every OS.
pub fn sanitize_component(s: &str) -> String {
    let cleaned: String = s
        .chars()
        .map(|ch| match ch {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '-',
            c if c.is_control() => '-',
            c => c,
        })
        .collect();
    // Windows rejects trailing dots/spaces.
    let trimmed = cleaned.trim().trim_end_matches('.').trim();
    match trimmed {
        "" | "." | ".." => String::new(),
        t => t.to_string(),
    }
}

/// Relative folder for a file, e.g. `2026/October`. Empty template = flat.
pub fn folder(tpl: &str, c: &Ctx) -> PathBuf {
    expand(tpl, c)
        .split(['/', '\\'])
        .map(sanitize_component)
        .filter(|s| !s.is_empty())
        .collect()
}

/// File stem (no extension). Falls back to the original name when the
/// template is blank or expands to nothing usable.
pub fn file_stem(tpl: &str, c: &Ctx) -> String {
    let tpl = if tpl.trim().is_empty() { "{original}" } else { tpl };
    let s = sanitize_component(&expand(tpl, c).replace(['/', '\\'], "-"));
    if s.is_empty() {
        sanitize_component(c.original)
    } else {
        s
    }
}

/// `name.ext` → `name_1.ext`, `name_2.ext`, …
pub fn with_suffix(stem: &str, ext: &str, n: u32) -> String {
    let base = if n == 0 { stem.to_string() } else { format!("{stem}_{n}") };
    if ext.is_empty() {
        base
    } else {
        format!("{base}.{ext}")
    }
}

/// Path of a file relative to the destination root, before collision suffixes.
pub fn plan(folder_tpl: &str, name_tpl: &str, c: &Ctx, ext: &str) -> PathBuf {
    folder(folder_tpl, c).join(with_suffix(&file_stem(name_tpl, c), ext, 0))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::metadata::parse_exif_datetime;

    fn ctx() -> Ctx<'static> {
        Ctx {
            date: parse_exif_datetime("2026:10:05 07:08:09").unwrap(),
            make: Some("OM Digital Solutions"),
            model: Some("OM-1 Mark II"),
            original: "P8200112",
            seq: 7,
            counter: 42,
            lens: Some("M.Zuiko 12-40mm F2.8"),
            focal_length: Some("50mm"),
            aperture: Some("f2.8"),
            shutter_speed: Some("1-250s"),
        }
    }

    #[test]
    fn a_slash_in_the_cameras_text_makes_no_folder_of_its_own() {
        let c = Ctx { lens: Some("EF24-105mm f/4L IS USM"), model: Some("A\\B"), ..ctx() };
        assert_eq!(folder("{YYYY}/{lens}", &c), PathBuf::from("2026/EF24-105mm f-4L IS USM"));
        assert_eq!(folder("{camera}/{MM}", &c), PathBuf::from("A-B/10"));
        assert_eq!(file_stem("{lens}", &c), "EF24-105mm f-4L IS USM");
        // the ones typed in the template do
        assert_eq!(folder("{datecaptured:YYYY/MM}", &c), PathBuf::from("2026/10"));
    }

    #[test]
    fn export_token_aliases_work_with_legacy_import_formats() {
        let c = ctx();
        assert_eq!(expand("{year}/{month}/{day}", &c), "2026/10/05");
        assert_eq!(expand("{filename}_{seq}", &c), "P8200112_0007");
        assert_eq!(expand("{datecaptured}_{timecaptured}", &c), "2026-10-05_070809");
        assert_eq!(expand("{datecaptured:YY.MM.DD}_{timecaptured:HH-mm}", &c), "26.10.05_07-08");
    }

    #[test]
    fn year_month_name() {
        assert_eq!(folder("{YYYY}/{MMMM}", &ctx()), PathBuf::from("2026/October"));
        assert_eq!(folder("{YYYY}/{YYYY}-{MM}-{DD}", &ctx()), PathBuf::from("2026/2026-10-05"));
        assert_eq!(folder("", &ctx()), PathBuf::new());
    }

    #[test]
    fn names() {
        assert_eq!(file_stem("{original}", &ctx()), "P8200112");
        assert_eq!(file_stem("{YYYY}{MM}{DD}_{HH}{mm}{ss}", &ctx()), "20261005_070809");
        assert_eq!(file_stem("{YYYY}-{MM}-{DD}_{original}_{seq}", &ctx()), "2026-10-05_P8200112_0007");
        assert_eq!(file_stem("", &ctx()), "P8200112");
        assert_eq!(file_stem("{camera}/{bogus}", &ctx()), "OM-1 Mark II-{bogus}");
        assert_eq!(with_suffix("a", "ORF", 0), "a.ORF");
        assert_eq!(with_suffix("a", "ORF", 2), "a_2.ORF");
    }

    #[test]
    fn plans_full_relative_path() {
        assert_eq!(plan("{YYYY}/{MMMM}", "{original}", &ctx(), "ORF"), PathBuf::from("2026/October/P8200112.ORF"));
    }

    #[test]
    fn no_traversal() {
        assert_eq!(folder("../{YYYY}/./../x", &ctx()), PathBuf::from("2026/x"));
        assert_eq!(sanitize_component("a:b*c?. "), "a-b-c-");
        assert_eq!(file_stem("..", &ctx()), "P8200112");
    }

    #[test]
    fn trailing_original_digit_tokens() {
        let mut c = ctx();
        assert_eq!(expand("{999}", &c), "112");
        assert_eq!(expand("{9999}", &c), "0112");
        assert_eq!(expand("{datecaptured:YYMMDD}_{9999}", &c), "261005_0112");

        c.original = "IMG_1234";
        assert_eq!(expand("{999}", &c), "234");
        assert_eq!(expand("{9999}", &c), "1234");

        c.original = "IMG_42";
        assert_eq!(expand("{999}", &c), "42");
        assert_eq!(expand("{9999}", &c), "42");

        c.original = "nodigits";
        assert_eq!(expand("{999}", &c), "");
        assert_eq!(expand("{9999}", &c), "");
    }

    #[test]
    fn extra_exif_and_counter_tokens() {
        let mut c = ctx();
        assert_eq!(
            expand("{counter}_{lens}_{focal_length}_{aperture}_{speed}", &c),
            "0042_M.Zuiko 12-40mm F2.8_50mm_f2.8_1-250s"
        );
        c.lens = None;
        c.focal_length = None;
        c.aperture = None;
        c.shutter_speed = None;
        assert_eq!(expand("{lens}{focal_length}{aperture}{speed}", &c), "");

        assert!(uses_counter("{YYYY}_{counter}"));
        assert!(!uses_counter("{YYYY}_{seq}"));
    }

    #[test]
    fn counter_advances_and_wraps() {
        assert_eq!(advance_counter(1, 0), 1);
        assert_eq!(advance_counter(1, 50), 51);
        assert_eq!(advance_counter(9998, 2), 1);
        assert_eq!(advance_counter(9999, 1), 1);
        assert_eq!(advance_counter(9999, 2), 2);
        assert_eq!(advance_counter(0, 1), 2);
    }
}
