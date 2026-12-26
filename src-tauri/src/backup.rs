//! Backup files hold a radio's private key, channel keys and passwords. The
//! window locks them with a passphrase before they get here; this only puts the
//! locked text on disk, private to the user, and reads it back.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};

const EXT: &str = "forgebackup";
const MAX: u64 = 4 << 20;

fn checked(path: &str) -> Result<PathBuf> {
    let p = PathBuf::from(path);
    if p.extension().and_then(|e| e.to_str()) != Some(EXT) {
        bail!("Backup files end in .{EXT}");
    }
    Ok(p)
}

/// Only locked files are written: a mistake in the window can't put keys on disk in the clear.
fn ensure_locked(text: &str) -> Result<()> {
    let v: serde_json::Value = serde_json::from_str(text).context("That isn't a Forge backup")?;
    if v["kind"] != "notoryx-forge-sealed" || v["holds"] != "backup" {
        bail!("Forge only saves backups that are locked with a passphrase");
    }
    Ok(())
}

pub fn save(path: &str, text: &str) -> Result<()> {
    let p = checked(path)?;
    ensure_locked(text)?;
    let tmp = p.with_extension(format!("{EXT}.tmp"));
    let done = write_through(&tmp, text).and_then(|()| Ok(fs::rename(&tmp, &p)?));
    if done.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    done.with_context(|| format!("Couldn't save {}", p.display()))
}

/// Written with private permissions from the start, and pushed to the disk itself.
fn write_through(tmp: &Path, text: &str) -> Result<()> {
    let _ = fs::remove_file(tmp);
    let mut o = fs::OpenOptions::new();
    o.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.mode(0o600);
    }
    let mut f = o.open(tmp)?;
    f.write_all(text.as_bytes())?;
    f.sync_all()?;
    Ok(())
}

pub fn load(path: &str) -> Result<String> {
    let p = checked(path)?;
    let len = fs::metadata(&p).with_context(|| format!("Couldn't open {}", p.display()))?.len();
    if len > MAX {
        bail!("That file is too big to be a Forge backup");
    }
    let text = fs::read_to_string(&p).with_context(|| format!("Couldn't read {}", p.display()))?;
    ensure_locked(&text)?;
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saves_locked_backups_privately_and_reads_them_back() {
        let d = std::env::temp_dir().join(format!("forge-backup-{}", std::process::id()));
        fs::create_dir_all(&d).unwrap();
        let p = d.join("Base Camp.forgebackup");
        let path = p.to_str().unwrap();
        let locked = r#"{"kind":"notoryx-forge-sealed","version":1,"holds":"backup","data":"x"}"#;
        save(path, locked).unwrap();
        save(path, locked).unwrap(); // over an earlier one
        assert_eq!(load(path).unwrap(), locked);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o600);
        }
        assert!(save(path, r#"{"kind":"notoryx-forge-backup"}"#).is_err(), "never in the clear");
        assert_eq!(load(path).unwrap(), locked, "a refused save leaves the old file alone");
        assert!(save(d.join("x.json").to_str().unwrap(), locked).is_err());
        assert!(save(d.join("nowhere/x.forgebackup").to_str().unwrap(), locked).is_err());
        assert_eq!(fs::read_dir(&d).unwrap().count(), 1, "no leftovers");
        let _ = fs::remove_dir_all(&d);
    }
}
