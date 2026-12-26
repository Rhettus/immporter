//! Mounted volumes that could hold camera media.

#[cfg(target_os = "linux")]
use std::collections::{HashMap, HashSet};
use std::path::Path;
#[cfg(target_os = "linux")]
use std::path::PathBuf;
#[cfg(target_os = "linux")]
use std::sync::LazyLock;

#[cfg(target_os = "linux")]
use parking_lot::Mutex;
use serde::Serialize;
use sysinfo::Disks;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Volume {
    pub name: String,
    pub mount_point: String,
    pub total: u64,
    pub available: u64,
    pub removable: bool,
    pub file_system: String,
    /// The volume has a DCIM folder (camera card).
    pub has_dcim: bool,
    /// The volume is a camera (gphoto2/MTP or USB mass-storage camera).
    pub is_camera: bool,
}

fn is_candidate(mount: &Path) -> bool {
    let m = mount.to_string_lossy();
    #[cfg(target_os = "macos")]
    {
        m.starts_with("/Volumes/") && !m.contains("com.apple") && !m.starts_with("/Volumes/Recovery")
    }
    #[cfg(target_os = "linux")]
    {
        ["/media/", "/run/media/", "/mnt/"].iter().any(|p| m.starts_with(p))
    }
    #[cfg(target_os = "windows")]
    {
        // Every drive letter except the system drive.
        let sys = std::env::var("SystemDrive").unwrap_or_else(|_| "C:".into());
        !m.to_ascii_uppercase().starts_with(&sys.to_ascii_uppercase())
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        !m.is_empty()
    }
}

#[cfg(target_os = "linux")]
static CAMERA_SPACE: LazyLock<Mutex<HashMap<PathBuf, (u64, u64)>>> = LazyLock::new(Default::default);

#[cfg(target_os = "linux")]
fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

#[cfg(target_os = "linux")]
fn humanize_gvfs_host(host: &str) -> String {
    // GVfs percent-escapes the punctuation in a USB address.
    if let Some(usb) = host.strip_prefix("%5Busb%3A").and_then(|u| u.strip_suffix("%5D")) {
        return usb.replace("%2C", ",");
    }
    let raw = host.as_bytes();
    let mut decoded = Vec::with_capacity(raw.len());
    let mut i = 0;
    while i < raw.len() {
        if raw[i] == b'%' && i + 2 < raw.len() {
            if let (Some(hi), Some(lo)) = (hex_val(raw[i + 1]), hex_val(raw[i + 2])) {
                decoded.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        decoded.push(raw[i]);
        i += 1;
    }
    String::from_utf8_lossy(&decoded)
        .replace('_', " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

#[cfg(target_os = "linux")]
fn statvfs_space(path: &Path) -> (u64, u64) {
    use std::os::unix::ffi::OsStrExt;
    let Ok(c_path) = std::ffi::CString::new(path.as_os_str().as_bytes()) else {
        return (0, 0);
    };
    let mut s: libc::statvfs = unsafe { std::mem::zeroed() };
    let rc = unsafe { libc::statvfs(c_path.as_ptr(), &mut s) };
    if rc != 0 {
        return (0, 0);
    }
    let frsize = if s.f_frsize > 0 { s.f_frsize as u64 } else { s.f_bsize as u64 };
    let total = (s.f_blocks as u64).saturating_mul(frsize);
    let available = (s.f_bavail as u64).saturating_mul(frsize).min(total);
    (total, available)
}

#[cfg(target_os = "linux")]
fn camera_space(mount: &Path) -> (u64, u64) {
    if let Some(space) = { CAMERA_SPACE.lock().get(mount).copied() } {
        return space;
    }
    // Never hold CAMERA_SPACE across statvfs or directory I/O.
    let mut space = statvfs_space(mount);
    if space.0 == 0 {
        if let Ok(entries) = std::fs::read_dir(mount) {
            let mut total = 0u64;
            let mut available = 0u64;
            for entry in entries.flatten() {
                if entry.file_name().to_str().is_some_and(|n| n.starts_with("store_"))
                    && entry.file_type().is_ok_and(|t| t.is_dir())
                {
                    let (t, a) = statvfs_space(&entry.path());
                    if t > 0 {
                        total = total.saturating_add(t);
                        available = available.saturating_add(a);
                    }
                }
            }
            space = (total, available.min(total));
        }
    }
    CAMERA_SPACE.lock().insert(mount.to_path_buf(), space);
    space
}

#[cfg(target_os = "linux")]
#[derive(Debug, Clone, PartialEq, Eq)]
struct UsbDeviceInfo {
    manufacturer: Option<String>,
    product: Option<String>,
    id_vendor: Option<String>,
}

#[cfg(target_os = "linux")]
impl UsbDeviceInfo {
    fn is_camera(&self, has_dcim: bool) -> bool {
        let mfg = self.manufacturer.as_deref().unwrap_or("");
        let prod = self.product.as_deref().unwrap_or("");
        let combined = format!("{mfg} {prod}").to_ascii_lowercase();
        if combined.trim().is_empty() {
            return false;
        }
        if ["card reader", "sd reader", "reader", "hub", "flash"]
            .iter()
            .any(|excl| combined.contains(excl))
        {
            return false;
        }
        const CAMERA_KEYWORDS: &[&str] = &[
            "panasonic",
            "lumix",
            "canon",
            "nikon",
            "sony",
            "olympus",
            "om digital",
            "fujifilm",
            "fuji",
            "leica",
            "ricoh",
            "pentax",
            "sigma",
            "hasselblad",
            "kodak",
            "gopro",
            "dji",
            "insta360",
        ];
        if CAMERA_KEYWORDS.iter().any(|kw| combined.contains(kw)) {
            return true;
        }
        has_dcim
            && ["camera", "dsc", "dmc-", "dc-"]
                .iter()
                .any(|kw| combined.contains(kw))
    }

    fn display_name(&self) -> Option<String> {
        let mfg = self.manufacturer.as_deref().filter(|s| !is_generic_usb_string(s));
        let prod = self.product.as_deref().filter(|s| !is_generic_usb_string(s));
        match (mfg, prod) {
            (Some(m), Some(p)) => {
                let short_m = strip_corp_suffix(m);
                if starts_with_word_ci(p, m) || (!short_m.is_empty() && starts_with_word_ci(p, short_m)) {
                    Some(p.to_owned())
                } else {
                    Some(format!("{m} {p}"))
                }
            }
            (Some(m), None) => Some(m.to_owned()),
            (None, Some(p)) => Some(p.to_owned()),
            (None, None) => None,
        }
    }
}

#[cfg(target_os = "linux")]
fn is_generic_usb_string(s: &str) -> bool {
    matches!(
        s.to_ascii_lowercase().as_str(),
        "" | "generic"
            | "usb"
            | "usb device"
            | "usb mass storage"
            | "mass storage"
            | "mass storage device"
            | "card reader"
            | "usb card reader"
            | "sd card reader"
            | "mass storage card reader"
            | "usb flash disk"
            | "usb flash drive"
            | "flash disk"
            | "flash drive"
            | "storage"
            | "unknown"
            | "standard"
            | "scsi disk"
    )
}

#[cfg(target_os = "linux")]
fn strip_corp_suffix(s: &str) -> &str {
    let lower = s.to_ascii_lowercase();
    for suffix in [
        " co., ltd.",
        " co.,ltd.",
        " co. ltd.",
        " corporation",
        " corp.",
        " corp",
        " inc.",
        " inc",
        " ltd.",
        " ltd",
        " gmbh",
    ] {
        if lower.ends_with(suffix) {
            return s[..s.len() - suffix.len()].trim_end();
        }
    }
    s
}

#[cfg(target_os = "linux")]
fn starts_with_word_ci(haystack: &str, prefix: &str) -> bool {
    let h = haystack.to_ascii_lowercase();
    let p = prefix.to_ascii_lowercase();
    if p.is_empty() || !h.starts_with(&p) {
        return false;
    }
    h[p.len()..].chars().next().is_none_or(|c| !c.is_alphanumeric())
}

#[cfg(target_os = "linux")]
fn read_sysfs_string(path: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(path).ok()?;
    let cleaned = raw
        .replace('\0', "")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

#[cfg(target_os = "linux")]
fn block_dev_name(dev_path: &str) -> Option<String> {
    let rest = dev_path.strip_prefix("/dev/")?;
    if rest.is_empty() {
        return None;
    }
    let resolved = std::fs::canonicalize(dev_path).ok();
    let path = resolved.as_deref().unwrap_or_else(|| Path::new(dev_path));
    path.file_name().map(|n| n.to_string_lossy().into_owned())
}

#[cfg(target_os = "linux")]
fn usb_device_for_dev(dev_path: &str, sys_root: &Path) -> Option<UsbDeviceInfo> {
    let dev_name = block_dev_name(dev_path)?;
    let block_path = sys_root.join("class/block").join(dev_name);
    let resolved = std::fs::canonicalize(&block_path).ok()?;
    let sys_canon = std::fs::canonicalize(sys_root).unwrap_or_else(|_| sys_root.to_path_buf());

    let mut cur: Option<&Path> = Some(resolved.as_path());
    for _ in 0..12 {
        let dir = cur?;
        if dir == sys_canon || !dir.starts_with(&sys_canon) {
            break;
        }
        let id_vendor_path = dir.join("idVendor");
        let mfg_path = dir.join("manufacturer");
        let prod_path = dir.join("product");
        if id_vendor_path.is_file() || mfg_path.is_file() || prod_path.is_file() {
            let id_vendor = read_sysfs_string(&id_vendor_path);
            if id_vendor.as_deref().is_some_and(|v| v.eq_ignore_ascii_case("1d6b")) {
                // Linux Foundation USB root hub, not a peripheral device.
                return None;
            }
            return Some(UsbDeviceInfo {
                manufacturer: read_sysfs_string(&mfg_path),
                product: read_sysfs_string(&prod_path),
                id_vendor,
            });
        }
        cur = dir.parent();
    }
    None
}

#[cfg(target_os = "linux")]
fn resolve_linux_volume_name(raw_name: &str, mp: &Path, has_dcim: bool, sys_root: &Path) -> (String, bool) {
    if raw_name.is_empty() || raw_name.starts_with("/dev/") {
        let usb = if raw_name.starts_with("/dev/") {
            usb_device_for_dev(raw_name, sys_root)
        } else {
            None
        };
        let is_camera = usb.as_ref().is_some_and(|info| info.is_camera(has_dcim));
        let usb_name = usb.as_ref().and_then(UsbDeviceInfo::display_name);
        if is_camera {
            if let Some(name) = usb_name {
                return (name, true);
            }
        }
        let mount_basename = mp
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .filter(|s| !s.is_empty());
        let name = mount_basename.or(usb_name).unwrap_or_else(|| {
            if raw_name.is_empty() {
                mp.to_string_lossy().into_owned()
            } else {
                raw_name.to_owned()
            }
        });
        (name, false)
    } else {
        (raw_name.to_owned(), false)
    }
}

#[cfg(target_os = "linux")]
fn gvfs_cameras(gvfs: &Path) -> impl Iterator<Item = Volume> {
    let entries: Vec<(String, String, PathBuf)> = std::fs::read_dir(gvfs)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let basename = entry.file_name();
            let host = basename.to_str()?.strip_prefix("gphoto2:host=")?;
            if host.is_empty() || !entry.file_type().ok()?.is_dir() {
                return None;
            }
            let path = entry.path();
            let mount_point = path.to_str()?.to_owned();
            let name = humanize_gvfs_host(host);
            Some((name, mount_point, path))
        })
        .collect();
    let active: HashSet<&Path> = entries.iter().map(|(_, _, p)| p.as_path()).collect();
    CAMERA_SPACE.lock().retain(|k, _| active.contains(k.as_path()));
    entries
        .into_iter()
        .map(|(name, mount_point, path)| {
            let (total, available) = camera_space(&path);
            Volume {
                name,
                mount_point,
                total,
                available,
                removable: true,
                file_system: "gphoto2".into(),
                has_dcim: false,
                is_camera: true,
            }
        })
        .collect::<Vec<_>>()
        .into_iter()
}

pub fn list() -> Vec<Volume> {
    let disks = Disks::new_with_refreshed_list();
    let mut out: Vec<Volume> = disks
        .list()
        .iter()
        .filter(|d| is_candidate(d.mount_point()))
        .map(|d| {
            let mp = d.mount_point();
            let has_dcim = mp.join("DCIM").is_dir();
            let raw_name = d.name().to_string_lossy();
            #[cfg(target_os = "linux")]
            let (name, is_camera) = resolve_linux_volume_name(&raw_name, mp, has_dcim, Path::new("/sys"));
            #[cfg(not(target_os = "linux"))]
            let (name, is_camera) = {
                let name = if raw_name.is_empty() {
                    mp.file_name()
                        .map(|n| n.to_string_lossy().to_string())
                        .unwrap_or_else(|| mp.to_string_lossy().to_string())
                } else {
                    raw_name.into_owned()
                };
                (name, false)
            };
            Volume {
                name,
                mount_point: mp.to_string_lossy().to_string(),
                total: d.total_space(),
                available: d.available_space(),
                removable: d.is_removable(),
                file_system: d.file_system().to_string_lossy().to_string(),
                has_dcim,
                is_camera,
            }
        })
        .collect();
    #[cfg(target_os = "linux")]
    if let Some(runtime) = std::env::var_os("XDG_RUNTIME_DIR").filter(|p| Path::new(p).is_absolute()) {
        out.extend(gvfs_cameras(&Path::new(&runtime).join("gvfs")));
    }
    // Camera cards first, then removable, then by name.
    out.sort_by(|a, b| {
        (!a.has_dcim, !a.removable, a.name.to_lowercase()).cmp(&(!b.has_dcim, !b.removable, b.name.to_lowercase()))
    });
    out.dedup_by(|a, b| a.mount_point == b.mount_point);
    out
}

#[cfg(test)]
#[cfg(target_os = "linux")]
mod tests {
    use super::*;
    use crate::{grants::Grants, scan};
    use std::{fs, os::unix::fs::symlink, path::PathBuf};

    #[test]
    fn gvfs_camera_mounts_are_readable_sources_with_flat_or_nested_dcim() {
        let runtime = tempfile::tempdir().unwrap();
        let gvfs = runtime.path().join("gvfs");
        assert_eq!(gvfs_cameras(&gvfs).count(), 0);

        let flat = gvfs.join("gphoto2:host=%5Busb%3A001%2C003%5D");
        let nested = gvfs.join("gphoto2:host=another-camera");
        let flat_dcim = flat.join("DCIM");
        let nested_dcim = nested.join("store_00010001/DCIM");
        let network = gvfs.join("smb-share:server=nas,share=photos");
        for folder in [&flat_dcim, &nested_dcim, &network, &gvfs.join("gphoto2:host=")] {
            fs::create_dir_all(folder).unwrap();
        }
        fs::write(gvfs.join("gphoto2:host=file"), "").unwrap();
        symlink(&network, gvfs.join("gphoto2:host=alias")).unwrap();
        symlink(&network, flat.join("outside")).unwrap();

        let cameras: Vec<_> = gvfs_cameras(&gvfs).collect();
        assert!(cameras.iter().all(|v| v.is_camera));
        let mut mounts: Vec<_> = cameras.into_iter().map(|v| PathBuf::from(v.mount_point)).collect();
        mounts.sort();
        assert_eq!(mounts, [flat.clone(), nested.clone()]);

        let grants = Grants::default();
        for (mount, dcim) in [(&flat, &flat_dcim), (&nested, &nested_dcim)] {
            let picked = grants.check_source(mount, &mounts).unwrap();
            assert_eq!(picked, *mount);
            assert!(grants.check_source(dcim, &mounts).is_ok());

            let photo = dcim.join("IMG_1234.CR2");
            fs::write(&photo, "").unwrap();
            let paths: Vec<_> = scan::card_roots(&picked, false)
                .iter()
                .flat_map(|root| scan::walk_with(root, "camera", scan::WalkOpts::default()))
                .map(|file| file.path)
                .collect();
            assert_eq!(paths, [photo]);
        }
        assert!(grants.check_source(&network, &mounts).is_err());
        assert!(grants.check_source(&flat.join("outside"), &mounts).is_err());
        fs::remove_dir_all(&flat).unwrap();
        assert_eq!(gvfs_cameras(&gvfs).count(), 1);
    }

    #[test]
    fn humanizes_gvfs_host_names() {
        assert_eq!(humanize_gvfs_host("%5Busb%3A001%2C003%5D"), "001,003");
        assert_eq!(
            humanize_gvfs_host("Canon_Inc._Canon_Digital_Camera"),
            "Canon Inc. Canon Digital Camera"
        );
        assert_eq!(
            humanize_gvfs_host("Sony%20Corporation%20ILCE-7M4%20"),
            "Sony Corporation ILCE-7M4"
        );
        assert_eq!(
            humanize_gvfs_host("OM_Digital_Solutions__OM-1%20Mark%20II"),
            "OM Digital Solutions OM-1 Mark II"
        );
    }

    fn write_mock_usb_block(
        sys_root: &Path,
        dev_name: &str,
        id_vendor: Option<&str>,
        manufacturer: Option<&str>,
        product: Option<&str>,
    ) {
        let usb_root = sys_root.join("devices/pci0000:00/0000:00:14.0/usb1");
        let usb_dev = usb_root.join("1-2");
        let block_dir = usb_dev.join("1-2:1.0/host4/target4:0:0/4:0:0:0/block/sdb").join(dev_name);
        fs::create_dir_all(&block_dir).unwrap();
        // Decoy Linux USB root hub higher in the hierarchy to ensure we stop at the device node.
        fs::write(usb_root.join("idVendor"), "1d6b\n").unwrap();
        fs::write(usb_root.join("manufacturer"), "Linux xhci-hcd\n").unwrap();
        fs::write(usb_root.join("product"), "xHCI Host Controller\n").unwrap();

        if let Some(v) = id_vendor {
            fs::write(usb_dev.join("idVendor"), format!("{v}\n")).unwrap();
        }
        if let Some(m) = manufacturer {
            fs::write(usb_dev.join("manufacturer"), format!("{m}\n")).unwrap();
        }
        if let Some(p) = product {
            fs::write(usb_dev.join("product"), format!("{p}\n")).unwrap();
        }

        let class_block = sys_root.join("class/block");
        fs::create_dir_all(&class_block).unwrap();
        symlink(&block_dir, class_block.join(dev_name)).unwrap();
    }

    #[test]
    fn usb_camera_sysfs_detection_returns_readable_name_and_marks_camera() {
        let sys = tempfile::tempdir().unwrap();
        write_mock_usb_block(sys.path(), "sdb1", Some("04da"), Some("Panasonic  "), Some("LUMIX   DC-S5\n"));

        let (name, is_camera) = resolve_linux_volume_name(
            "/dev/sdb1",
            Path::new("/run/media/user/LUMIX"),
            true,
            sys.path(),
        );
        assert_eq!(name, "Panasonic LUMIX DC-S5");
        assert!(is_camera);

        // Deduplicates manufacturer if product already starts with it (even with Inc. suffix).
        let sys2 = tempfile::tempdir().unwrap();
        write_mock_usb_block(
            sys2.path(),
            "sdc1",
            Some("04a9"),
            Some("Canon Inc."),
            Some("Canon Digital Camera"),
        );
        let (name, is_camera) = resolve_linux_volume_name(
            "/dev/sdc1",
            Path::new("/media/user/CANON_DC"),
            true,
            sys2.path(),
        );
        assert_eq!(name, "Canon Digital Camera");
        assert!(is_camera);

        // Model prefix like DMC- requires has_dcim when manufacturer is generic.
        let sys3 = tempfile::tempdir().unwrap();
        write_mock_usb_block(sys3.path(), "sdd1", Some("04da"), Some("Generic"), Some("DMC-GX85"));
        let (name_dcim, is_cam_dcim) = resolve_linux_volume_name(
            "/dev/sdd1",
            Path::new("/media/user/CARD"),
            true,
            sys3.path(),
        );
        assert_eq!(name_dcim, "DMC-GX85");
        assert!(is_cam_dcim);

        let (name_no_dcim, is_cam_no_dcim) = resolve_linux_volume_name(
            "/dev/sdd1",
            Path::new("/media/user/CARD"),
            false,
            sys3.path(),
        );
        assert_eq!(name_no_dcim, "CARD");
        assert!(!is_cam_no_dcim);
    }

    #[test]
    fn generic_usb_card_reader_is_not_camera_and_falls_back_to_mount_basename() {
        let sys = tempfile::tempdir().unwrap();
        write_mock_usb_block(
            sys.path(),
            "sdb1",
            Some("0bda"),
            Some("Generic"),
            Some("Mass Storage Card Reader"),
        );

        let (name, is_camera) = resolve_linux_volume_name(
            "/dev/sdb1",
            Path::new("/run/media/user/EOS_DIGITAL"),
            true,
            sys.path(),
        );
        assert_eq!(name, "EOS_DIGITAL");
        assert!(!is_camera);

        // Named card reader also stays is_camera == false and uses mount basename first.
        let sys2 = tempfile::tempdir().unwrap();
        write_mock_usb_block(
            sys2.path(),
            "sdc1",
            Some("0781"),
            Some("SanDisk"),
            Some("ImageMate PRO Reader"),
        );
        let (name, is_camera) = resolve_linux_volume_name(
            "/dev/sdc1",
            Path::new("/run/media/user/SD_CARD"),
            true,
            sys2.path(),
        );
        assert_eq!(name, "SD_CARD");
        assert!(!is_camera);
    }

    #[test]
    fn dev_path_without_sysfs_usb_info_falls_back_to_mount_basename() {
        let sys = tempfile::tempdir().unwrap();
        let (name, is_camera) = resolve_linux_volume_name(
            "/dev/sdb1",
            Path::new("/run/media/user/PHOTOS"),
            true,
            sys.path(),
        );
        assert_eq!(name, "PHOTOS");
        assert!(!is_camera);

        // If mount point has no basename (e.g. "/"), falls back to raw /dev path.
        let (name, is_camera) = resolve_linux_volume_name("/dev/sdb1", Path::new("/"), false, sys.path());
        assert_eq!(name, "/dev/sdb1");
        assert!(!is_camera);
    }

    #[test]
    fn volume_serializes_is_camera_as_camel_case() {
        let v = Volume {
            name: "Panasonic LUMIX DC-S5".into(),
            mount_point: "/run/media/user/LUMIX".into(),
            total: 100,
            available: 50,
            removable: true,
            file_system: "exfat".into(),
            has_dcim: true,
            is_camera: true,
        };
        let json = serde_json::to_string(&v).unwrap();
        assert!(json.contains("\"isCamera\":true"));
    }
}
