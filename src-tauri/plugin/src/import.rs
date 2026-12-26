//! Verified import: copy → fsync → re-read and hash → atomic no-clobber
//! rename → catalog. Writes only ever target the destination; the source is
//! opened exclusively through `readonly`.

use std::ffi::OsString;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use crate::catalog::{Catalog, CullFlag, CullMark, NewImported};
use crate::dedupe::file_mtime;
use crate::metadata::PhotoMeta;
use crate::readonly::{self, HASH_BUF};
use crate::scan::{FileStatus, Session, SourceFile};
use crate::template;

const MAX_ATTEMPTS: u32 = 3;
const WORKERS: usize = 2;
pub const TEMP_SUFFIX: &str = ".importing";

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportOpts {
    pub dest_root: String,
    pub folder_tpl: String,
    pub name_tpl: String,
    pub item_ids: Vec<u32>,
    /// Re-read the source a second time and compare hashes.
    pub paranoid: bool,
    /// Optional second destination. Every file imported into `dest_root` is
    /// also copied here, to the same relative path, and verified the same way.
    /// The backup is never part of the library: the catalog, duplicate checks
    /// and import history only know `dest_root`.
    #[serde(default)]
    pub backup_root: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Outcome {
    Imported { dest: String, hash: String },
    AlreadyPresent { dest: String, hash: String },
    Skipped { reason: String },
    Failed { error: String },
}

/// Test hook: corrupt the bytes written on a given attempt.
type Fault<'a> = Option<&'a (dyn Fn(u32, &mut [u8]) + Sync)>;

pub struct FileJob<'a> {
    pub src: &'a SourceFile,
    /// Planned path relative to the destination root (before suffixes).
    pub rel: PathBuf,
    /// Hash computed earlier (during duplicate verification), if any.
    pub known_hash: Option<String>,
}

fn temp_path_for(final_path: &Path) -> PathBuf {
    let mut name = OsString::from(".");
    name.push(final_path.file_name().unwrap_or_default());
    name.push(TEMP_SUFFIX);
    final_path.with_file_name(name)
}

fn hex(h: blake3::Hash) -> String {
    h.to_hex().to_string()
}

#[cfg(target_os = "macos")]
fn sync_unsupported(error: &io::Error) -> bool {
    matches!(error.raw_os_error(), Some(libc::ENOTSUP) | Some(libc::EOPNOTSUPP))
}

fn sync_destination(file: &File) -> io::Result<()> {
    let result = file.sync_all();
    #[cfg(target_os = "macos")]
    if result.as_ref().is_err_and(sync_unsupported) {
        use std::os::fd::AsRawFd;

        // Some NAS mounts support fsync but reject sync_all's F_FULLFSYNC.
        loop {
            if unsafe { libc::fsync(file.as_raw_fd()) } == 0 {
                return Ok(());
            }
            let error = io::Error::last_os_error();
            if error.kind() != io::ErrorKind::Interrupted {
                return Err(error);
            }
        }
    }
    result
}

#[cfg(unix)]
fn fsync_dir(dir: &Path) -> io::Result<()> {
    let result = sync_destination(&File::open(dir)?);
    #[cfg(target_os = "macos")]
    if result.as_ref().is_err_and(sync_unsupported) {
        // A server can flush the file while providing no directory flush.
        return Ok(());
    }
    result
}

#[cfg(not(unix))]
fn fsync_dir(_dir: &Path) -> io::Result<()> {
    Ok(())
}

/// Rename that fails with `AlreadyExists` instead of replacing `to`.
pub fn rename_noreplace(from: &Path, to: &Path) -> io::Result<()> {
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::ffi::OsStrExt;
        let f = std::ffi::CString::new(from.as_os_str().as_bytes())?;
        let t = std::ffi::CString::new(to.as_os_str().as_bytes())?;
        if unsafe { libc::renamex_np(f.as_ptr(), t.as_ptr(), libc::RENAME_EXCL) } == 0 {
            return Ok(());
        }
        let err = io::Error::last_os_error();
        // Some filesystems (e.g. exFAT, SMB) don't support RENAME_EXCL.
        if !matches!(err.raw_os_error(), Some(libc::ENOTSUP) | Some(libc::EINVAL)) {
            return Err(err);
        }
    }
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    {
        use std::os::unix::ffi::OsStrExt;
        let f = std::ffi::CString::new(from.as_os_str().as_bytes())?;
        let t = std::ffi::CString::new(to.as_os_str().as_bytes())?;
        let r = unsafe { libc::renameat2(libc::AT_FDCWD, f.as_ptr(), libc::AT_FDCWD, t.as_ptr(), libc::RENAME_NOREPLACE) };
        if r == 0 {
            return Ok(());
        }
        let err = io::Error::last_os_error();
        if !matches!(err.raw_os_error(), Some(libc::ENOSYS) | Some(libc::EINVAL)) {
            return Err(err);
        }
    }
    // Portable fallback: a hard link fails if the target exists.
    match fs::hard_link(from, to) {
        Ok(()) => fs::remove_file(from),
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => Err(e),
        Err(_) => {
            // No hard links (FAT/exFAT destinations): check, then rename.
            if fs::symlink_metadata(to).is_ok() {
                return Err(io::Error::from(io::ErrorKind::AlreadyExists));
            }
            fs::rename(from, to)
        }
    }
}

/// Copy `src` into a new temp file, hashing the bytes as they are read.
fn copy_hashing(src: &Path, temp: &Path, nocache: bool, attempt: u32, fault: Fault, on_bytes: &dyn Fn(u64)) -> io::Result<(String, u64)> {
    let mut input = readonly::open_read(src, nocache)?;
    let mut out = OpenOptions::new().write(true).create_new(true).open(temp)?;
    // Keep written pages out of the cache so the verify read hits the disk.
    readonly::drop_cache(&out);
    let mut hasher = blake3::Hasher::new();
    let mut buf = vec![0u8; HASH_BUF];
    let mut total = 0u64;
    loop {
        let n = match input.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        };
        hasher.update(&buf[..n]);
        if let Some(f) = fault {
            f(attempt, &mut buf[..n]);
        }
        out.write_all(&buf[..n])?;
        total += n as u64;
        on_bytes(n as u64);
    }
    sync_destination(&out)?;
    drop(out);
    // The page cache may still hold the pages on Linux; drop them post-fsync.
    readonly::drop_cache(&File::open(temp)?);
    Ok((hex(hasher.finalize()), total))
}

fn copy_times(src_md: &fs::Metadata, dest: &Path) -> io::Result<()> {
    let mtime = filetime::FileTime::from_last_modification_time(src_md);
    let atime = filetime::FileTime::from_last_access_time(src_md);
    filetime::set_file_times(dest, atime, mtime)
}

/// Import one file. Returns the outcome; never touches the source except to read it.
pub fn import_file(
    catalog: &Catalog,
    session_id: i64,
    root: &Path,
    job: &FileJob,
    meta: &PhotoMeta,
    paranoid: bool,
    fault: Fault,
    on_bytes: &dyn Fn(u64),
) -> Outcome {
    let src = job.src;
    let planned = root.join(&job.rel);
    let dir = planned.parent().unwrap_or(root).to_path_buf();
    if let Err(e) = fs::create_dir_all(&dir) {
        return Outcome::Failed { error: format!("Cannot create {}: {e}", dir.display()) };
    }
    let stem = planned.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    let ext = planned.extension().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    let src_md = match fs::metadata(&src.path) {
        Ok(m) => m,
        Err(e) => return Outcome::Failed { error: format!("Cannot read source: {e}") },
    };
    if src_md.len() != src.size {
        return Outcome::Failed { error: "Source file changed size since scanning".into() };
    }
    let mut known_hash = job.known_hash.clone();
    let source_hash = |known: &mut Option<String>| -> io::Result<String> {
        if let Some(h) = known.clone() {
            return Ok(h);
        }
        let h = hex(readonly::hash_file(&src.path, paranoid)?.0);
        *known = Some(h.clone());
        Ok(h)
    };

    let mut suffix = 0u32;
    let mut journal: Option<i64> = None;
    let mut attempt = 0u32;
    let mut last_err = String::new();
    while attempt < MAX_ATTEMPTS {
        let final_path = dir.join(template::with_suffix(&stem, &ext, suffix));
        let final_str = final_path.to_string_lossy().to_string();

        // An existing file at the target: same content → already present;
        // different content → try the next suffix.
        if let Ok(existing) = fs::symlink_metadata(&final_path) {
            if existing.is_file() && existing.len() == src.size {
                let sh = match source_hash(&mut known_hash) {
                    Ok(h) => h,
                    Err(e) => return Outcome::Failed { error: format!("Cannot read source: {e}") },
                };
                if let Ok((dh, _)) = readonly::hash_file(&final_path, true) {
                    if hex(dh) == sh {
                        let _ = catalog.record_imported(&NewImported {
                            orig_name: &src.name,
                            size: src.size,
                            meta,
                            blake3: &sh,
                            dest_path: &final_str,
                        });
                        return Outcome::AlreadyPresent { dest: final_str, hash: sh };
                    }
                }
            }
            suffix += 1;
            continue;
        }

        let temp = temp_path_for(&final_path);
        let temp_str = temp.to_string_lossy().to_string();
        let jid = match journal {
            Some(id) => id,
            None => match catalog.item_start(session_id, &src.path.to_string_lossy(), &final_str, &temp_str) {
                Ok(id) => *journal.insert(id),
                Err(e) => return Outcome::Failed { error: format!("Journal error: {e}") },
            },
        };
        catalog.item_set_paths(jid, &final_str, &temp_str);
        attempt += 1;

        let result = (|| -> Result<String, String> {
            let (stream_hash, n) = match copy_hashing(&src.path, &temp, paranoid, attempt, fault, on_bytes) {
                Ok(v) => v,
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => return Err("temp-exists".into()),
                Err(e) => return Err(format!("Copy failed: {e}")),
            };
            if n != src.size {
                return Err(format!("Short read: {n} of {} bytes", src.size));
            }
            copy_times(&src_md, &temp).map_err(|e| format!("Setting file times failed: {e}"))?;
            fsync_dir(&dir).map_err(|e| format!("fsync failed: {e}"))?;
            let (dest_hash, dn) = readonly::hash_file(&temp, true).map_err(|e| format!("Verify read failed: {e}"))?;
            if dn != src.size || hex(dest_hash) != stream_hash {
                return Err("Verification failed: destination does not match source".into());
            }
            if paranoid {
                let (again, _) = readonly::hash_file(&src.path, true).map_err(|e| format!("Source re-read failed: {e}"))?;
                if hex(again) != stream_hash {
                    return Err("Verification failed: source read inconsistently (card read error?)".into());
                }
            }
            if let Some(k) = &known_hash {
                if *k != stream_hash {
                    return Err("Verification failed: source hash differs from earlier read".into());
                }
            }
            Ok(stream_hash)
        })();

        match result {
            Ok(hash) => match rename_noreplace(&temp, &final_path) {
                Ok(()) => {
                    let _ = fsync_dir(&dir);
                    let _ = catalog.record_imported(&NewImported {
                        orig_name: &src.name,
                        size: src.size,
                        meta,
                        blake3: &hash,
                        dest_path: &final_str,
                    });
                    if let Ok(md) = fs::metadata(&final_path) {
                        catalog.dest_insert_verified(
                            &root.to_string_lossy(),
                            &final_str,
                            &final_path.file_name().unwrap_or_default().to_string_lossy(),
                            md.len(),
                            file_mtime(&md),
                            &hash,
                        );
                    }
                    catalog.item_update(jid, "done", Some(&final_str), Some(&hash), None);
                    return Outcome::Imported { dest: final_str, hash };
                }
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                    // Someone took the name meanwhile (e.g. a parallel worker); retry with the next suffix.
                    let _ = fs::remove_file(&temp);
                    attempt -= 1;
                    suffix += 1;
                }
                Err(e) => {
                    let _ = fs::remove_file(&temp);
                    last_err = format!("Rename failed: {e}");
                    catalog.item_update(jid, "retrying", None, None, Some(&last_err));
                }
            },
            Err(e) if e == "temp-exists" => {
                // A parallel worker is writing the same name; take the next one.
                attempt -= 1;
                suffix += 1;
            }
            Err(e) => {
                let _ = fs::remove_file(&temp);
                last_err = e;
                catalog.item_update(jid, "retrying", None, None, Some(&last_err));
            }
        }
    }
    if let Some(jid) = journal {
        catalog.item_update(jid, "failed", None, None, Some(&last_err));
    }
    Outcome::Failed { error: format!("{last_err} (after {MAX_ATTEMPTS} attempts)") }
}

/// Clean up after a crash: remove temp files of unfinished imports.
pub fn recover(catalog: &Catalog) -> usize {
    let items = catalog.interrupted_items();
    for (id, temp) in &items {
        let p = Path::new(temp);
        // Only ever delete our own temp files.
        let ours = p.file_name().is_some_and(|n| {
            let n = n.to_string_lossy();
            n.starts_with('.') && n.ends_with(TEMP_SUFFIX)
        });
        if ours {
            let _ = fs::remove_file(p);
        }
        catalog.item_update(*id, "interrupted", None, None, Some("App closed during copy"));
    }
    catalog.mark_interrupted_sessions();
    items.len()
}

/// Result of the backup copy of one imported file.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum BackupOutcome {
    Copied { dest: String },
    AlreadyPresent { dest: String },
    Failed { error: String },
}

/// Validate a backup folder against the grants and the main destination.
/// Returns the canonical path. It must be a granted destination folder that
/// is not the main destination, inside it, or containing it, and not on the
/// source card.
/// `check_dest` is the grants lookup; the caller takes the grants lock only
/// for it, so the folder checks below never run under that lock.
pub fn check_backup_root(
    check_dest: impl FnOnce(&Path) -> Result<PathBuf, String>,
    dest: &Path,
    backup: &str,
    source_mount: Option<&Path>,
) -> Result<PathBuf, String> {
    let b = check_dest(Path::new(backup))?;
    if !b.is_dir() {
        return Err(format!("Backup folder {backup} does not exist"));
    }
    if b.starts_with(dest) || dest.starts_with(&b) {
        return Err("The backup folder must be separate from the destination: not the same folder, inside it, or containing it.".into());
    }
    if let Some(m) = source_mount.and_then(|m| m.canonicalize().ok()) {
        if b.starts_with(m) {
            return Err("The backup folder is on the source card. The card is never written to.".into());
        }
    }
    Ok(b)
}

/// Copy a file that was just imported to `main_file` into the backup root at
/// the same path relative to `root`, verified like the main copy (fsync,
/// re-read, hash against the main copy's hash, no-clobber rename). The main
/// copy is the source, so the card is not read a second time.
pub fn backup_file(main_file: &Path, root: &Path, backup_root: &Path, hash: &str, fault: Fault) -> BackupOutcome {
    let fail = |e: String| BackupOutcome::Failed { error: e };
    let Ok(rel) = main_file.strip_prefix(root) else {
        return fail("File is outside the destination".into());
    };
    let planned = backup_root.join(rel);
    let dir = planned.parent().unwrap_or(backup_root).to_path_buf();
    if let Err(e) = fs::create_dir_all(&dir) {
        return fail(format!("Cannot create {}: {e}", dir.display()));
    }
    let md = match fs::metadata(main_file) {
        Ok(m) => m,
        Err(e) => return fail(format!("Cannot read imported file: {e}")),
    };
    let stem = planned.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    let ext = planned.extension().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    let mut suffix = 0u32;
    let mut attempt = 0u32;
    let mut last_err = String::new();
    while attempt < MAX_ATTEMPTS {
        let final_path = dir.join(template::with_suffix(&stem, &ext, suffix));
        let final_str = final_path.to_string_lossy().to_string();
        if let Ok(existing) = fs::symlink_metadata(&final_path) {
            if existing.is_file() && existing.len() == md.len() {
                if let Ok((dh, _)) = readonly::hash_file(&final_path, true) {
                    if hex(dh) == hash {
                        return BackupOutcome::AlreadyPresent { dest: final_str };
                    }
                }
            }
            suffix += 1;
            if suffix > 999 {
                return fail("No free file name in the backup folder".into());
            }
            continue;
        }
        let temp = temp_path_for(&final_path);
        attempt += 1;
        let result = (|| -> Result<(), String> {
            let (stream_hash, n) = match copy_hashing(main_file, &temp, true, attempt, fault, &|_| {}) {
                Ok(v) => v,
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => return Err("temp-exists".into()),
                Err(e) => return Err(format!("Backup copy failed: {e}")),
            };
            if n != md.len() || stream_hash != hash {
                return Err("Verification failed: backup does not match the imported file".into());
            }
            copy_times(&md, &temp).map_err(|e| format!("Setting file times failed: {e}"))?;
            fsync_dir(&dir).map_err(|e| format!("fsync failed: {e}"))?;
            let (dest_hash, dn) = readonly::hash_file(&temp, true).map_err(|e| format!("Verify read failed: {e}"))?;
            if dn != md.len() || hex(dest_hash) != hash {
                return Err("Verification failed: backup does not match the imported file".into());
            }
            Ok(())
        })();
        match result {
            Ok(()) => match rename_noreplace(&temp, &final_path) {
                Ok(()) => {
                    let _ = fsync_dir(&dir);
                    return BackupOutcome::Copied { dest: final_str };
                }
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                    let _ = fs::remove_file(&temp);
                    attempt -= 1;
                    suffix += 1;
                }
                Err(e) => {
                    let _ = fs::remove_file(&temp);
                    last_err = format!("Rename failed: {e}");
                }
            },
            Err(e) if e == "temp-exists" => {
                attempt -= 1;
                suffix += 1;
            }
            Err(e) => {
                let _ = fs::remove_file(&temp);
                last_err = e;
            }
        }
    }
    fail(format!("{last_err} (after {MAX_ATTEMPTS} attempts)"))
}

#[derive(Default, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub imported: u32,
    pub already_present: u32,
    pub skipped: u32,
    pub failed: u32,
    pub failed_items: Vec<u32>,
    pub bytes: u64,
    pub seconds: f64,
    pub cancelled: bool,
    /// Files copied to (or already in) the backup folder.
    pub backup_copied: u32,
    /// Files whose backup copy failed. Their main import is unaffected.
    pub backup_failed: u32,
    pub backup_failed_items: Vec<u32>,
}

/// Write a minimal XMP sidecar (`<dest>.xmp`) carrying pre-cull rating and/or Pick flag.
/// Never overwrites an existing sidecar.
pub fn write_precull_xmp(dest: &Path, mark: CullMark) -> io::Result<()> {
    if mark.is_empty() {
        return Ok(());
    }
    let mut xmp_os = dest.as_os_str().to_owned();
    xmp_os.push(".xmp");
    let xmp_path = PathBuf::from(xmp_os);
    let mut file = match OpenOptions::new().write(true).create_new(true).open(&xmp_path) {
        Ok(f) => f,
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => return Ok(()),
        Err(e) => return Err(e),
    };
    let rating: i32 = match mark.flag {
        Some(CullFlag::Reject) => -1,
        _ => i32::from(mark.rating.min(5)),
    };
    let pick_block = if mark.flag == Some(CullFlag::Pick) {
        "\n   <dc:subject>\n    <rdf:Bag>\n     <rdf:li>Pick</rdf:li>\n    </rdf:Bag>\n   </dc:subject>\n   <lr:hierarchicalSubject>\n    <rdf:Bag>\n     <rdf:li>Pick</rdf:li>\n    </rdf:Bag>\n   </lr:hierarchicalSubject>"
    } else {
        ""
    };
    let xml = format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
         <x:xmpmeta xmlns:x=\"adobe:ns:meta/\" x:xmptk=\"Immage\">\n\
         <rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\n\
          <rdf:Description rdf:about=\"\"\n\
            xmlns:xmp=\"http://ns.adobe.com/xap/1.0/\"\n\
            xmlns:dc=\"http://purl.org/dc/elements/1.1/\"\n\
            xmlns:lr=\"http://ns.adobe.com/lightroom/1.0/\"\n\
            xmp:Rating=\"{rating}\">{pick_block}\n\
          </rdf:Description>\n\
         </rdf:RDF>\n\
         </x:xmpmeta>\n"
    );
    file.write_all(xml.as_bytes())?;
    file.sync_all()
}

/// Run an import for the selected items of a scan session.
pub fn run(catalog: Arc<Catalog>, s: Arc<Session>, opts: ImportOpts, cancel: Arc<AtomicBool>) -> Summary {
    let root = PathBuf::from(&opts.dest_root);
    let backup_root = opts.backup_root.as_ref().map(PathBuf::from);
    let started = Instant::now();
    let session_id = match catalog.session_start(&opts.dest_root) {
        Ok(id) => id,
        Err(e) => {
            s.emit("import-error", serde_json::json!({ "error": e.to_string() }));
            return Summary { failed: opts.item_ids.len() as u32, failed_items: opts.item_ids.clone(), ..Default::default() };
        }
    };

    // Order by capture date so {seq} and {counter} count in shooting order.
    let mut ids: Vec<u32> = opts.item_ids.iter().copied().filter(|&i| (i as usize) < s.items.len()).collect();
    ids.sort_by_key(|&i| (s.item_date(i), i));

    let start_counter = catalog.next_counter().unwrap_or(1);

    struct Planned {
        item: u32,
        file: usize,
        rel: PathBuf,
        known: Option<String>,
        meta: PhotoMeta,
        mark: CullMark,
        skip: Option<String>,
    }
    let mut work = Vec::new();
    for (n, &id) in ids.iter().enumerate() {
        let item = &s.items[id as usize];
        crate::scan::ensure_meta(&s, id as usize);
        let date = s.item_date(id);
        let st = s.state[id as usize].lock();
        let mark = CullMark { flag: st.flag, rating: st.rating };
        let primary_meta = st.files[0].meta.clone().unwrap_or_default();
        let Some(date) = date else {
            for fi in 0..item.files.len() {
                let skip = Some("No date available".to_string());
                work.push(Planned { item: id, file: fi, rel: PathBuf::new(), known: None, meta: PhotoMeta::default(), mark, skip });
            }
            continue;
        };
        let seq = n as u32 + 1;
        let ctx = template::Ctx {
            date,
            make: primary_meta.make.as_deref(),
            model: primary_meta.model.as_deref(),
            original: &item.files[0].stem,
            seq,
            counter: template::advance_counter(start_counter, seq - 1),
            lens: primary_meta.lens.as_deref(),
            focal_length: primary_meta.focal_length.as_deref(),
            aperture: primary_meta.aperture.as_deref(),
            shutter_speed: primary_meta.shutter_speed.as_deref(),
        };
        for (fi, f) in item.files.iter().enumerate() {
            let fs = &st.files[fi];
            let skip = match fs.status {
                Some(FileStatus::InDestination) => Some("Already in destination".to_string()),
                Some(FileStatus::ManuallyImported) => Some("Marked as imported".to_string()),
                _ => None,
            };
            work.push(Planned {
                item: id,
                file: fi,
                rel: template::plan(&opts.folder_tpl, &opts.name_tpl, &ctx, &f.ext),
                known: fs.hash.clone(),
                meta: fs.meta.clone().unwrap_or_default(),
                mark,
                skip,
            });
        }
    }

    let bytes_total: u64 = work.iter().filter(|w| w.skip.is_none()).map(|w| s.items[w.item as usize].files[w.file].size).sum();
    let files_total = work.len();
    let bytes_done = AtomicU64::new(0);
    let files_done = AtomicU64::new(0);
    let next = AtomicU64::new(0);
    let summary = Mutex::new(Summary::default());
    let imported_items = Mutex::new(std::collections::HashSet::<u32>::new());
    let last_emit = Mutex::new(Instant::now());

    let emit_progress = |force: bool, current: &str| {
        let mut last = last_emit.lock();
        if !force && last.elapsed().as_millis() < 200 {
            return;
        }
        *last = Instant::now();
        let secs = started.elapsed().as_secs_f64().max(0.001);
        let done = bytes_done.load(Ordering::Relaxed);
        s.emit(
            "import-progress",
            serde_json::json!({
                "filesDone": files_done.load(Ordering::Relaxed),
                "filesTotal": files_total,
                "bytesDone": done,
                "bytesTotal": bytes_total,
                "bytesPerSec": done as f64 / secs,
                "current": current,
            }),
        );
    };

    std::thread::scope(|scope| {
        for _ in 0..WORKERS {
            scope.spawn(|| loop {
                if cancel.load(Ordering::Relaxed) {
                    break;
                }
                let i = next.fetch_add(1, Ordering::SeqCst) as usize;
                let Some(w) = work.get(i) else { break };
                let f = &s.items[w.item as usize].files[w.file];
                let outcome = match &w.skip {
                    Some(reason) => Outcome::Skipped { reason: reason.clone() },
                    None => {
                        emit_progress(true, &f.name);
                        let job = FileJob { src: f, rel: w.rel.clone(), known_hash: w.known.clone() };
                        import_file(&catalog, session_id, &root, &job, &w.meta, opts.paranoid, None, &|n| {
                            bytes_done.fetch_add(n, Ordering::Relaxed);
                            emit_progress(false, &f.name);
                        })
                    }
                };
                files_done.fetch_add(1, Ordering::Relaxed);
                {
                    let mut sm = summary.lock();
                    match &outcome {
                        Outcome::Imported { .. } => {
                            sm.imported += 1;
                            imported_items.lock().insert(w.item);
                        }
                        Outcome::AlreadyPresent { .. } => sm.already_present += 1,
                        Outcome::Skipped { .. } => sm.skipped += 1,
                        Outcome::Failed { .. } => {
                            sm.failed += 1;
                            if !sm.failed_items.contains(&w.item) {
                                sm.failed_items.push(w.item);
                            }
                        }
                    }
                }
                s.emit(
                    "import-file",
                    serde_json::json!({ "itemId": w.item, "file": f.name, "outcome": outcome }),
                );
                if let Outcome::Imported { dest, .. } = &outcome {
                    if !w.mark.is_empty() && f.kind != crate::metadata::Kind::Sidecar {
                        let _ = write_precull_xmp(Path::new(dest), w.mark);
                    }
                }
                // The backup runs after the main copy is verified and recorded,
                // on this worker, with no lock held. Its failure only adds a
                // warning; it never changes the main outcome.
                if let (Some(br), Outcome::Imported { dest, hash }) = (&backup_root, &outcome) {
                    let b = backup_file(Path::new(dest), &root, br, hash, None);
                    if let BackupOutcome::Copied { dest: bdest } = &b {
                        if !w.mark.is_empty() && f.kind != crate::metadata::Kind::Sidecar {
                            let _ = write_precull_xmp(Path::new(bdest), w.mark);
                        }
                    }
                    {
                        let mut sm = summary.lock();
                        match &b {
                            BackupOutcome::Failed { .. } => {
                                sm.backup_failed += 1;
                                if !sm.backup_failed_items.contains(&w.item) {
                                    sm.backup_failed_items.push(w.item);
                                }
                            }
                            _ => sm.backup_copied += 1,
                        }
                    }
                    s.emit("import-backup", serde_json::json!({ "itemId": w.item, "file": f.name, "outcome": b }));
                }
                emit_progress(true, &f.name);
            });
        }
    });

    let mut sm = summary.into_inner();
    sm.bytes = bytes_done.load(Ordering::Relaxed);
    sm.seconds = started.elapsed().as_secs_f64();
    sm.cancelled = cancel.load(Ordering::Relaxed);
    catalog.session_finish(
        session_id,
        if sm.cancelled { "cancelled" } else if sm.failed > 0 { "failed" } else { "done" },
    );
    let imported_items = imported_items.into_inner().len() as u32;
    if imported_items > 0
        && (template::uses_counter(&opts.folder_tpl) || template::uses_counter(&opts.name_tpl))
    {
        if let Err(e) = catalog.set_next_counter(template::advance_counter(start_counter, imported_items)) {
            eprintln!("Failed to persist import counter: {e}");
        }
    }
    sm
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::metadata::Kind;

    fn source(dir: &Path, name: &str, data: &[u8]) -> SourceFile {
        let p = dir.join(name);
        fs::write(&p, data).unwrap();
        let md = fs::metadata(&p).unwrap();
        SourceFile {
            name: name.into(),
            stem: Path::new(name).file_stem().unwrap().to_string_lossy().into(),
            ext: Path::new(name).extension().unwrap().to_string_lossy().into(),
            path: p,
            size: data.len() as u64,
            mtime: file_mtime(&md),
            created: None,
            modified: md.modified().ok(),
            kind: Kind::Raw,
            key: String::new(),
        }
    }

    fn data() -> Vec<u8> {
        (0..9_000_000u32).map(|i| (i * 7 % 256) as u8).collect()
    }

    #[test]
    fn imports_and_verifies() {
        let d = tempfile::tempdir().unwrap();
        let (card, lib) = (d.path().join("card"), d.path().join("lib"));
        fs::create_dir_all(&card).unwrap();
        let src = source(&card, "P1.ORF", &data());
        let c = Catalog::open_in_memory().unwrap();
        let sid = c.session_start("lib").unwrap();
        let job = FileJob { src: &src, rel: "2026/October/P1.ORF".into(), known_hash: None };
        let out = import_file(&c, sid, &lib, &job, &PhotoMeta::default(), true, None, &|_| {});
        let dest = lib.join("2026/October/P1.ORF");
        assert_eq!(out, Outcome::Imported { dest: dest.to_string_lossy().into(), hash: blake3::hash(&data()).to_hex().to_string() });
        assert_eq!(fs::read(&dest).unwrap(), data());
        assert_eq!(fs::metadata(&dest).unwrap().modified().unwrap(), fs::metadata(&src.path).unwrap().modified().unwrap());
        assert!(!temp_path_for(&dest).exists());
        assert_eq!(c.imported_by_name_size("P1.ORF", src.size).len(), 1);

        // Same file again: recognised, not copied twice.
        let out = import_file(&c, sid, &lib, &job, &PhotoMeta::default(), false, None, &|_| {});
        assert!(matches!(out, Outcome::AlreadyPresent { .. }));
        assert_eq!(fs::read_dir(lib.join("2026/October")).unwrap().count(), 1);
    }

    fn imported(c: &Catalog, card: &Path, lib: &Path, name: &str) -> (PathBuf, String) {
        fs::create_dir_all(card).unwrap();
        let src = source(card, name, &data());
        let sid = c.session_start("lib").unwrap();
        let job = FileJob { src: &src, rel: format!("2026/October/{name}").into(), known_hash: None };
        match import_file(c, sid, lib, &job, &PhotoMeta::default(), false, None, &|_| {}) {
            Outcome::Imported { dest, hash } => (PathBuf::from(dest), hash),
            o => panic!("{o:?}"),
        }
    }

    #[test]
    fn backup_copy_is_written_and_verified() {
        let d = tempfile::tempdir().unwrap();
        let (card, lib, bak) = (d.path().join("card"), d.path().join("lib"), d.path().join("bak"));
        fs::create_dir_all(&bak).unwrap();
        let c = Catalog::open_in_memory().unwrap();
        let (main, hash) = imported(&c, &card, &lib, "P1.ORF");
        let out = backup_file(&main, &lib, &bak, &hash, None);
        let want = bak.join("2026/October/P1.ORF");
        assert_eq!(out, BackupOutcome::Copied { dest: want.to_string_lossy().into() });
        assert_eq!(fs::read(&want).unwrap(), data());
        assert_eq!(fs::metadata(&want).unwrap().modified().unwrap(), fs::metadata(&main).unwrap().modified().unwrap());
        assert!(!temp_path_for(&want).exists());
        // Again: the same content is recognised, nothing is copied twice.
        assert!(matches!(backup_file(&main, &lib, &bak, &hash, None), BackupOutcome::AlreadyPresent { .. }));
        // A different file at the name is never overwritten.
        fs::write(&want, b"other").unwrap();
        let out = backup_file(&main, &lib, &bak, &hash, None);
        assert!(matches!(out, BackupOutcome::Copied { .. }));
        assert_eq!(fs::read(&want).unwrap(), b"other");
        assert_eq!(fs::read_dir(bak.join("2026/October")).unwrap().count(), 2);
    }

    #[test]
    fn corrupt_backup_is_rejected_and_cleaned() {
        let d = tempfile::tempdir().unwrap();
        let (card, lib, bak) = (d.path().join("card"), d.path().join("lib"), d.path().join("bak"));
        fs::create_dir_all(&bak).unwrap();
        let c = Catalog::open_in_memory().unwrap();
        let (main, hash) = imported(&c, &card, &lib, "P1.ORF");
        let flip = |_a: u32, b: &mut [u8]| b[0] ^= 0xff;
        let out = backup_file(&main, &lib, &bak, &hash, Some(&flip));
        assert!(matches!(out, BackupOutcome::Failed { .. }), "{out:?}");
        assert_eq!(fs::read_dir(bak.join("2026/October")).unwrap().count(), 0);
    }

    #[test]
    fn backup_failure_leaves_main_import_intact() {
        let d = tempfile::tempdir().unwrap();
        let (card, lib, bak) = (d.path().join("card"), d.path().join("lib"), d.path().join("bak"));
        fs::create_dir_all(&bak).unwrap();
        // A file where the backup needs a folder makes the backup fail.
        fs::write(bak.join("2026"), b"in the way").unwrap();
        let c = Catalog::open_in_memory().unwrap();
        let (main, hash) = imported(&c, &card, &lib, "P1.ORF");
        let out = backup_file(&main, &lib, &bak, &hash, None);
        assert!(matches!(out, BackupOutcome::Failed { .. }), "{out:?}");
        assert_eq!(fs::read(&main).unwrap(), data());
        assert_eq!(c.imported_by_name_size("P1.ORF", data().len() as u64).len(), 1);
    }

    #[test]
    fn backup_root_must_be_granted_and_separate() {
        let d = tempfile::tempdir().unwrap();
        let cat = Catalog::open(&d.path().join("catalog.sqlite")).unwrap();
        let mk = |n: &str| {
            let p = d.path().join(n);
            fs::create_dir_all(&p).unwrap();
            p
        };
        let (lib, bak, other) = (mk("lib"), mk("bak"), mk("other"));
        fs::create_dir_all(lib.join("inner")).unwrap();
        let mut g = crate::grants::Grants::load(&cat, None, None);
        let lib_c = g.grant_dest(&cat, &lib).unwrap();
        // not granted
        assert!(check_backup_root(|p| g.check_dest(p), &lib_c, bak.to_str().unwrap(), None).is_err());
        let bak_c = g.grant_dest(&cat, &bak).unwrap();
        g.grant_dest(&cat, &other).unwrap();
        assert_eq!(check_backup_root(|p| g.check_dest(p), &lib_c, bak.to_str().unwrap(), None).unwrap(), bak_c);
        // same, inside, containing
        assert!(check_backup_root(|p| g.check_dest(p), &lib_c, lib.to_str().unwrap(), None).is_err());
        assert!(check_backup_root(|p| g.check_dest(p), &lib_c, lib.join("inner").to_str().unwrap(), None).is_err());
        assert!(check_backup_root(|p| g.check_dest(p), &lib_c.join("inner"), lib.to_str().unwrap(), None).is_err());
        // on the source card
        assert!(check_backup_root(|p| g.check_dest(p), &lib_c, bak.to_str().unwrap(), Some(&bak)).is_err());
    }

    #[test]
    fn different_file_with_same_name_gets_suffix() {
        let d = tempfile::tempdir().unwrap();
        let (card, lib) = (d.path().join("card"), d.path().join("lib"));
        fs::create_dir_all(&card).unwrap();
        fs::create_dir_all(lib.join("x")).unwrap();
        fs::write(lib.join("x/P1.ORF"), b"something else").unwrap();
        let src = source(&card, "P1.ORF", b"new content");
        let c = Catalog::open_in_memory().unwrap();
        let sid = c.session_start("lib").unwrap();
        let job = FileJob { src: &src, rel: "x/P1.ORF".into(), known_hash: None };
        match import_file(&c, sid, &lib, &job, &PhotoMeta::default(), false, None, &|_| {}) {
            Outcome::Imported { dest, .. } => assert!(dest.ends_with("P1_1.ORF")),
            o => panic!("{o:?}"),
        }
        assert_eq!(fs::read(lib.join("x/P1.ORF")).unwrap(), b"something else");
    }

    #[test]
    fn corruption_is_retried_then_fails() {
        let d = tempfile::tempdir().unwrap();
        let (card, lib) = (d.path().join("card"), d.path().join("lib"));
        fs::create_dir_all(&card).unwrap();
        let src = source(&card, "P1.ORF", &data());
        let c = Catalog::open_in_memory().unwrap();
        let sid = c.session_start("lib").unwrap();
        let job = FileJob { src: &src, rel: "P1.ORF".into(), known_hash: None };

        // Corrupt the first attempt only: should succeed on retry.
        let flip_first = |attempt: u32, buf: &mut [u8]| {
            if attempt == 1 {
                buf[0] ^= 0xFF;
            }
        };
        let out = import_file(&c, sid, &lib, &job, &PhotoMeta::default(), false, Some(&flip_first), &|_| {});
        assert!(matches!(out, Outcome::Imported { .. }), "{out:?}");
        assert_eq!(fs::read(lib.join("P1.ORF")).unwrap(), data());

        // Corrupt every attempt: must fail and leave nothing behind.
        let job = FileJob { src: &src, rel: "other/P1.ORF".into(), known_hash: None };
        let flip_all = |_: u32, buf: &mut [u8]| buf[0] ^= 0xFF;
        let out = import_file(&c, sid, &lib, &job, &PhotoMeta::default(), false, Some(&flip_all), &|_| {});
        assert!(matches!(out, Outcome::Failed { .. }), "{out:?}");
        assert_eq!(fs::read_dir(lib.join("other")).unwrap().count(), 0);
    }

    #[test]
    fn wrong_known_hash_is_rejected() {
        let d = tempfile::tempdir().unwrap();
        let (card, lib) = (d.path().join("card"), d.path().join("lib"));
        fs::create_dir_all(&card).unwrap();
        let src = source(&card, "P1.ORF", b"abc");
        let c = Catalog::open_in_memory().unwrap();
        let sid = c.session_start("lib").unwrap();
        let job = FileJob { src: &src, rel: "P1.ORF".into(), known_hash: Some("deadbeef".into()) };
        let out = import_file(&c, sid, &lib, &job, &PhotoMeta::default(), false, None, &|_| {});
        assert!(matches!(out, Outcome::Failed { .. }));
    }

    #[cfg(unix)]
    #[test]
    fn read_only_source_is_untouched() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        let (card, lib) = (d.path().join("card"), d.path().join("lib"));
        fs::create_dir_all(&card).unwrap();
        let src = source(&card, "P1.ORF", &data());
        let before = fs::metadata(&src.path).unwrap();
        fs::set_permissions(&src.path, fs::Permissions::from_mode(0o444)).unwrap();
        fs::set_permissions(&card, fs::Permissions::from_mode(0o555)).unwrap();
        let c = Catalog::open_in_memory().unwrap();
        let sid = c.session_start("lib").unwrap();
        let job = FileJob { src: &src, rel: "P1.ORF".into(), known_hash: None };
        let out = import_file(&c, sid, &lib, &job, &PhotoMeta::default(), true, None, &|_| {});
        assert!(matches!(out, Outcome::Imported { .. }));
        let after = fs::metadata(&src.path).unwrap();
        assert_eq!(before.modified().unwrap(), after.modified().unwrap());
        assert_eq!(fs::read(&src.path).unwrap(), data());
        assert_eq!(fs::read_dir(&card).unwrap().count(), 1);
        fs::set_permissions(&card, fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[test]
    fn recovery_removes_only_our_temp_files() {
        let d = tempfile::tempdir().unwrap();
        let c = Catalog::open_in_memory().unwrap();
        let sid = c.session_start("lib").unwrap();
        let temp = d.path().join(".P1.ORF.importing");
        fs::write(&temp, b"partial").unwrap();
        let other = d.path().join("P2.ORF");
        fs::write(&other, b"keep").unwrap();
        c.item_start(sid, "/card/P1.ORF", "x", &temp.to_string_lossy()).unwrap();
        c.item_start(sid, "/card/P2.ORF", "x", &other.to_string_lossy()).unwrap();
        assert_eq!(recover(&c), 2);
        assert!(!temp.exists());
        assert!(other.exists());
        assert!(c.interrupted_items().is_empty());
    }

    #[test]
    fn persistent_counter_across_imports_and_wraparound() {
        use crate::metadata::parse_exif_datetime;
        use crate::scan::Session;

        let d = tempfile::tempdir().unwrap();
        let (card, lib) = (d.path().join("card"), d.path().join("lib"));
        fs::create_dir_all(&card).unwrap();
        fs::create_dir_all(&lib).unwrap();
        let c = Arc::new(Catalog::open_in_memory().unwrap());

        let make_session = |files: Vec<(&str, &[u8], &str)>| {
            let groups: Vec<Vec<SourceFile>> = files
                .iter()
                .map(|(name, bytes, _)| vec![source(&card, name, bytes)])
                .collect();
            let s = Session::new("card".into(), card.clone(), groups, Arc::new(|_, _| {}));
            for (idx, (_, _, ts)) in files.iter().enumerate() {
                let mut st = s.state[idx].lock();
                st.files[0].meta = Some(PhotoMeta {
                    capture: parse_exif_datetime(ts),
                    ..Default::default()
                });
                st.meta_done = true;
            }
            s
        };

        // First import: 0001 and 0002.
        let s1 = make_session(vec![
            ("A.ORF", b"photo-a", "2026:10:05 10:00:01"),
            ("B.ORF", b"photo-b", "2026:10:05 10:00:02"),
        ]);
        let sum1 = run(
            c.clone(),
            s1,
            ImportOpts {
                dest_root: lib.to_string_lossy().into(),
                folder_tpl: String::new(),
                name_tpl: "shot_{counter}".into(),
                item_ids: vec![0, 1],
                paranoid: false,
                backup_root: None,
            },
            Arc::new(AtomicBool::new(false)),
        );
        assert_eq!(sum1.imported, 2);
        assert!(lib.join("shot_0001.ORF").exists());
        assert!(lib.join("shot_0002.ORF").exists());
        assert_eq!(c.next_counter().unwrap(), 3);

        // Second import: continues at 0003 and 0004.
        let s2 = make_session(vec![
            ("C.ORF", b"photo-c", "2026:10:05 10:00:03"),
            ("D.ORF", b"photo-d", "2026:10:05 10:00:04"),
        ]);
        let sum2 = run(
            c.clone(),
            s2,
            ImportOpts {
                dest_root: lib.to_string_lossy().into(),
                folder_tpl: String::new(),
                name_tpl: "shot_{counter}".into(),
                item_ids: vec![0, 1],
                paranoid: false,
                backup_root: None,
            },
            Arc::new(AtomicBool::new(false)),
        );
        assert_eq!(sum2.imported, 2);
        assert!(lib.join("shot_0003.ORF").exists());
        assert!(lib.join("shot_0004.ORF").exists());
        assert_eq!(c.next_counter().unwrap(), 5);

        // Wraparound from 9999 -> 0001 on the second photo.
        c.set_next_counter(9999).unwrap();
        let s3 = make_session(vec![
            ("E.ORF", b"photo-e", "2026:10:05 10:00:05"),
            ("F.ORF", b"photo-f", "2026:10:05 10:00:06"),
        ]);
        let sum3 = run(
            c.clone(),
            s3,
            ImportOpts {
                dest_root: lib.to_string_lossy().into(),
                folder_tpl: String::new(),
                name_tpl: "shot_{counter}".into(),
                item_ids: vec![0, 1],
                paranoid: false,
                backup_root: None,
            },
            Arc::new(AtomicBool::new(false)),
        );
        assert_eq!(sum3.imported, 2);
        assert!(lib.join("shot_9999.ORF").exists());
        assert!(lib.join("shot_0001.ORF").exists());
        assert_eq!(c.next_counter().unwrap(), 2);
    }
    #[test]
    fn run_copies_to_backup_and_counts_failures() {
        use crate::metadata::parse_exif_datetime;
        use crate::scan::Session;

        let d = tempfile::tempdir().unwrap();
        let (card, lib, bak) = (d.path().join("card"), d.path().join("lib"), d.path().join("bak"));
        for p in [&card, &lib, &bak] {
            fs::create_dir_all(p).unwrap();
        }
        let c = Arc::new(Catalog::open_in_memory().unwrap());
        let files: [(&str, &[u8], &str); 2] =
            [("A.ORF", b"photo-a", "2026:10:05 10:00:01"), ("B.ORF", b"photo-b", "2026:11:05 10:00:02")];
        let groups: Vec<Vec<SourceFile>> = files.iter().map(|(n, b, _)| vec![source(&card, n, b)]).collect();
        let s = Session::new("card".into(), card.clone(), groups, Arc::new(|_, _| {}));
        for (i, (_, _, ts)) in files.iter().enumerate() {
            let mut st = s.state[i].lock();
            st.files[0].meta = Some(PhotoMeta { capture: parse_exif_datetime(ts), ..Default::default() });
            st.meta_done = true;
        }
        // October's backup folder is blocked by a file; November's is free.
        fs::write(bak.join("2026"), b"x").unwrap();
        let opts = ImportOpts {
            dest_root: lib.to_string_lossy().into(),
            folder_tpl: "{YYYY}/{MM}".into(),
            name_tpl: "{original}".into(),
            item_ids: vec![0, 1],
            paranoid: false,
            backup_root: Some(bak.to_string_lossy().into()),
        };
        let sum = run(c, s, opts, Arc::new(AtomicBool::new(false)));
        // Both share the blocked "2026" entry, so both backups fail; both imports stand.
        assert_eq!((sum.imported, sum.failed), (2, 0));
        assert_eq!((sum.backup_copied, sum.backup_failed), (0, 2));
        assert!(lib.join("2026/10/A.ORF").exists() && lib.join("2026/11/B.ORF").exists());
        // Unblock: a fresh run of the same files is "already present"; backups are only for new imports,
        // so check the happy path with a new destination root.
        fs::remove_file(bak.join("2026")).unwrap();
        let lib2 = d.path().join("lib2");
        fs::create_dir_all(&lib2).unwrap();
        let groups: Vec<Vec<SourceFile>> = files.iter().map(|(n, b, _)| vec![source(&card, n, b)]).collect();
        let s = Session::new("card".into(), card.clone(), groups, Arc::new(|_, _| {}));
        for (i, (_, _, ts)) in files.iter().enumerate() {
            let mut st = s.state[i].lock();
            st.files[0].meta = Some(PhotoMeta { capture: parse_exif_datetime(ts), ..Default::default() });
            st.meta_done = true;
        }
        let opts = ImportOpts {
            dest_root: lib2.to_string_lossy().into(),
            folder_tpl: "{YYYY}/{MM}".into(),
            name_tpl: "{original}".into(),
            item_ids: vec![0, 1],
            paranoid: false,
            backup_root: Some(bak.to_string_lossy().into()),
        };
        let c2 = Arc::new(Catalog::open_in_memory().unwrap());
        let sum = run(c2, s, opts, Arc::new(AtomicBool::new(false)));
        assert_eq!((sum.imported, sum.backup_copied, sum.backup_failed), (2, 2, 0));
        assert_eq!(fs::read(bak.join("2026/10/A.ORF")).unwrap(), b"photo-a");
        assert_eq!(fs::read(bak.join("2026/11/B.ORF")).unwrap(), b"photo-b");
    }

    #[test]
    fn precull_xmp_written_without_clobbering() {
        let d = tempfile::tempdir().unwrap();
        let photo = d.path().join("P1.ORF");
        fs::write(&photo, b"raw").unwrap();

        // Empty mark writes nothing.
        write_precull_xmp(&photo, CullMark::default()).unwrap();
        assert!(!d.path().join("P1.ORF.xmp").exists());

        // Pick + 4 stars writes rating and Pick keyword.
        write_precull_xmp(&photo, CullMark { flag: Some(CullFlag::Pick), rating: 4 }).unwrap();
        let xml = fs::read_to_string(d.path().join("P1.ORF.xmp")).unwrap();
        assert!(xml.contains("xmp:Rating=\"4\""));
        assert!(xml.contains("<rdf:li>Pick</rdf:li>"));

        // Never overwrites an existing sidecar.
        write_precull_xmp(&photo, CullMark { flag: Some(CullFlag::Reject), rating: 0 }).unwrap();
        let still = fs::read_to_string(d.path().join("P1.ORF.xmp")).unwrap();
        assert_eq!(still, xml);

        // Reject writes Rating="-1" and no Pick keyword.
        let rej = d.path().join("P2.ORF");
        fs::write(&rej, b"raw").unwrap();
        write_precull_xmp(&rej, CullMark { flag: Some(CullFlag::Reject), rating: 0 }).unwrap();
        let rej_xml = fs::read_to_string(d.path().join("P2.ORF.xmp")).unwrap();
        assert!(rej_xml.contains("xmp:Rating=\"-1\""));
        assert!(!rej_xml.contains("<rdf:li>Pick</rdf:li>"));
    }
}
