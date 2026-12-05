//! Edits `mirrorwatch.toml` for the dashboard, keeping the owner's comments and layout.

use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use anyhow::{Result, bail};
use toml_edit::{ArrayOfTables, DocumentMut, Item, Table};

use crate::config::{Config, Storage};
use crate::download;
use crate::watched_item::WatchedItem;

/// The settings the dashboard can change. `data_dir` and the endpoints stay file-only.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Settings {
    /// Minutes between passes.
    pub interval_minutes: u32,
    /// The free space below which mirrorwatch alerts, in GB.
    pub min_free_gb: u64,
    /// The free space a download must leave, in GB.
    pub reserve_gb: u64,
    /// The zstd level of stored files.
    pub zstd_level: i32,
    /// How many items a pass checks at once.
    pub parallel_checks: usize,
}

/// What the dashboard sets on a watchlist entry.
#[derive(Debug, Clone, Copy)]
pub struct EntryFields<'fields> {
    /// Why it's on the list; `None` or blank removes the note.
    pub note: Option<&'fields str>,
    /// For a GitHub repository, whether to keep its releases.
    pub releases: bool,
}

/// `mirrorwatch.toml`, with one writer at a time.
#[derive(Debug)]
pub struct ConfigFile {
    path: PathBuf,
    writing: Mutex<()>,
}

impl ConfigFile {
    /// The file at `path`.
    #[must_use]
    pub fn new(path: &Path) -> Self {
        Self {
            path: path.to_owned(),
            writing: Mutex::new(()),
        }
    }

    /// Reads and checks the file.
    ///
    /// # Errors
    ///
    /// Fails as [`Config::load`] does.
    pub fn load(&self) -> Result<Config> {
        Config::load(&self.path)
    }

    /// Adds `item` to the watchlist.
    ///
    /// # Errors
    ///
    /// Fails when the item is already listed, or the file can't be read, parsed or written.
    pub fn add(&self, item: &WatchedItem, fields: EntryFields<'_>) -> Result<()> {
        self.edit(|document| {
            if position(document, item).is_some() {
                bail!("{item} is already on the watchlist");
            }
            let mut table = Table::new();
            table.insert(field(item), toml_edit::value(item.repo().to_string()));
            if let Some(note) = fields.note.filter(|note| !note.trim().is_empty()) {
                table.insert("note", toml_edit::value(note.trim()));
            }
            if matches!(item, WatchedItem::GitHub(_)) && !fields.releases {
                table.insert("releases", toml_edit::value(false));
            }
            let section = document
                .entry(item.kind())
                .or_insert_with(|| Item::ArrayOfTables(ArrayOfTables::new()));
            let Some(tables) = section.as_array_of_tables_mut() else {
                bail!(
                    "`{}` in the file isn't a list of `[[{}]]` tables",
                    item.kind(),
                    item.kind()
                );
            };
            tables.push(table);
            Ok(())
        })
    }

    /// Changes the note of `item`, and for a GitHub repository whether its releases are kept.
    ///
    /// # Errors
    ///
    /// Fails when the item isn't listed, or the file can't be read, parsed or written.
    pub fn update(&self, item: &WatchedItem, fields: EntryFields<'_>) -> Result<()> {
        self.edit(|document| {
            let Some(table) =
                listed(document, item).and_then(|found| found.tables.get_mut(found.index))
            else {
                bail!("{item} isn't on the watchlist");
            };
            match fields.note.map(str::trim).filter(|note| !note.is_empty()) {
                Some(note) => {
                    table.insert("note", toml_edit::value(note));
                }
                None => {
                    table.remove("note");
                }
            }
            if matches!(item, WatchedItem::GitHub(_)) {
                if fields.releases {
                    table.remove("releases");
                } else {
                    table.insert("releases", toml_edit::value(false));
                }
            }
            Ok(())
        })
    }

    /// Takes `item` off the watchlist. What was kept stays.
    ///
    /// # Errors
    ///
    /// Fails when the item isn't listed, or the file can't be read, parsed or written.
    pub fn remove(&self, item: &WatchedItem) -> Result<()> {
        self.edit(|document| {
            let Some(found) = listed(document, item) else {
                bail!("{item} isn't on the watchlist");
            };
            found.tables.remove(found.index);
            Ok(())
        })
    }

    /// Sets the settings the dashboard can change.
    ///
    /// # Errors
    ///
    /// Fails when a value is out of range, or the file can't be read, parsed or written.
    pub fn set_settings(&self, settings: Settings) -> Result<()> {
        self.edit(|document| {
            let numbers = [
                ("interval_minutes", i64::from(settings.interval_minutes)),
                ("min_free_gb", i64::try_from(settings.min_free_gb)?),
                ("reserve_gb", i64::try_from(settings.reserve_gb)?),
                ("zstd_level", i64::from(settings.zstd_level)),
                ("parallel_checks", i64::try_from(settings.parallel_checks)?),
            ];
            for (key, number) in numbers {
                set_number(document, key, number);
            }
            Ok(())
        })
    }

    /// Sets `[storage]`, keeping the table's comments. Keys for a bucket are removed when
    /// `storage` names none, and `upload_mbps` when it's 0.
    ///
    /// # Errors
    ///
    /// Fails when `storage` in the file isn't a table, or the file can't be read, parsed or
    /// written.
    pub fn set_storage(&self, storage: &Storage) -> Result<()> {
        self.edit(|document| {
            let item = document
                .entry("storage")
                .or_insert_with(|| Item::Table(Table::new()));
            let Some(table) = item.as_table_mut() else {
                bail!("`storage` in the file isn't a [storage] table");
            };
            set_text(table, "mode", Some(storage.mode.as_str()));
            let bucket = storage.bucket.as_ref();
            set_text(
                table,
                "endpoint",
                bucket.map(|bucket| bucket.endpoint.as_str()),
            );
            set_text(table, "bucket", bucket.map(|bucket| bucket.name.as_str()));
            set_text(table, "region", bucket.map(|bucket| bucket.region.as_str()));
            set_text(table, "prefix", bucket.map(|bucket| bucket.prefix.as_str()));
            if storage.upload_mbps == 0 {
                table.remove("upload_mbps");
            } else {
                table.insert(
                    "upload_mbps",
                    toml_edit::value(i64::from(storage.upload_mbps)),
                );
            }
            Ok(())
        })
    }

    /// Applies `change` to the file, checks the result as the service would read it, and
    /// replaces the file whole, so the service never reads half of it.
    fn edit(&self, change: impl FnOnce(&mut DocumentMut) -> Result<()>) -> Result<()> {
        use anyhow::Context as _;
        use std::io::Write as _;

        let _writing = self
            .writing
            .lock()
            .map_err(|_| anyhow::anyhow!("a config write panicked"))?;
        let text = fs::read_to_string(&self.path)
            .with_context(|| format!("couldn't read {}", self.path.display()))?;
        let mut document: DocumentMut = text.parse().context("the file isn't valid TOML")?;
        change(&mut document)?;
        let edited = document.to_string();
        let config = Config::parse(&edited).context("the change would make the file invalid")?;
        if let Ok(current) = Config::parse(&text)
            && current.data_dir != config.data_dir
        {
            bail!("the dashboard doesn't change `data_dir`");
        }
        let Some(dir) = self.path.parent() else {
            bail!("{} has no directory", self.path.display());
        };
        let partial = download::temporary_path(dir, "toml.partial");
        let replaced = File::create(&partial)
            .and_then(|mut file| {
                file.write_all(edited.as_bytes())?;
                file.sync_all()
            })
            .and_then(|()| fs::rename(&partial, &self.path))
            .and_then(|()| File::open(dir)?.sync_all());
        if let Err(error) = replaced {
            if partial.exists()
                && let Err(cleanup) = fs::remove_file(&partial)
            {
                tracing::warn!(%cleanup, "couldn't delete a partial config file");
            }
            return Err(error.into());
        }
        Ok(())
    }
}

/// Sets the top-level `key` to `number`, keeping the comments around an existing value.
fn set_number(document: &mut DocumentMut, key: &str, number: i64) {
    match document.get_mut(key).and_then(Item::as_value_mut) {
        Some(existing) => {
            let decor = existing.decor().clone();
            *existing = number.into();
            *existing.decor_mut() = decor;
        }
        None => {
            document.insert(key, toml_edit::value(number));
        }
    }
}

/// Sets `key` in `table` to `text`, keeping the comment beside it, or removes it for `None`.
fn set_text(table: &mut Table, key: &str, text: Option<&str>) {
    let Some(text) = text else {
        table.remove(key);
        return;
    };
    match table.get_mut(key).and_then(Item::as_value_mut) {
        Some(existing) => {
            let decor = existing.decor().clone();
            *existing = text.into();
            *existing.decor_mut() = decor;
        }
        None => {
            table.insert(key, toml_edit::value(text));
        }
    }
}

/// The key that names the item in its table.
fn field(item: &WatchedItem) -> &'static str {
    match item {
        WatchedItem::GitHub(_) => "repo",
        WatchedItem::HuggingFace(_) => "model",
    }
}

/// The index of `item` in its list of tables, when it's listed. Names match without regard to
/// case, as both sites treat them.
fn position(document: &DocumentMut, item: &WatchedItem) -> Option<usize> {
    let wanted = item.repo().to_string();
    let tables = document.get(item.kind())?.as_array_of_tables()?;
    tables.iter().position(|table| {
        table
            .get(field(item))
            .and_then(Item::as_str)
            .is_some_and(|name| name.eq_ignore_ascii_case(&wanted))
    })
}

/// A listed item's place in the file.
struct Listed<'document> {
    tables: &'document mut ArrayOfTables,
    index: usize,
}

/// Where `item` is listed, when it is.
fn listed<'document>(
    document: &'document mut DocumentMut,
    item: &WatchedItem,
) -> Option<Listed<'document>> {
    let index = position(document, item)?;
    let tables = document.get_mut(item.kind())?.as_array_of_tables_mut()?;
    Some(Listed { tables, index })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    use crate::repo_name::RepoName;

    const FILE: &str = "# The owner's comment stays.\ninterval_minutes = 60\n\n[[github]]\nrepo = \"example-org/tool\"\nnote = \"keep\"\n";

    /// A config file in a scratch directory that lives as long as the fixture.
    struct Fixture {
        _dir: TempDir,
        file: ConfigFile,
    }

    fn file_with(text: &str) -> Fixture {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("mirrorwatch.toml");
        fs::write(&path, text).unwrap();
        Fixture {
            file: ConfigFile::new(&path),
            _dir: dir,
        }
    }

    const KEEP_RELEASES: EntryFields<'static> = EntryFields {
        note: None,
        releases: true,
    };

    fn github(name: &str) -> WatchedItem {
        WatchedItem::GitHub(RepoName::try_new(name).unwrap())
    }

    #[test]
    fn adding_and_removing_keeps_comments_and_other_entries() {
        let fixture = file_with(FILE);
        let file = &fixture.file;
        let model = WatchedItem::HuggingFace(RepoName::try_new("example-lab/tiny").unwrap());
        file.add(
            &github("example-org/emulator"),
            EntryFields {
                note: Some("likely target"),
                releases: false,
            },
        )
        .unwrap();
        file.add(&model, KEEP_RELEASES).unwrap();
        let text = fs::read_to_string(&file.path).unwrap();
        assert!(
            text.contains("# The owner's comment stays."),
            "the comment survives: {text}"
        );
        let keys: Vec<String> = file
            .load()
            .unwrap()
            .entries()
            .iter()
            .map(|e| e.item.key())
            .collect();
        assert_eq!(
            keys,
            [
                "github:example-org/tool",
                "github:example-org/emulator",
                "huggingface:example-lab/tiny"
            ],
            "both were added after the existing entry"
        );
        assert!(
            !file.load().unwrap().entries()[1].releases,
            "`releases = false` was written"
        );

        file.remove(&github("Example-Org/Tool")).unwrap();
        let keys: Vec<String> = file
            .load()
            .unwrap()
            .entries()
            .iter()
            .map(|e| e.item.key())
            .collect();
        assert_eq!(
            keys.len(),
            2,
            "one fewer, matched without regard to case: {keys:?}"
        );
    }

    #[test]
    fn duplicates_and_unknown_items_fail_without_writing() {
        let fixture = file_with(FILE);
        let file = &fixture.file;
        assert!(
            file.add(&github("example-org/TOOL"), KEEP_RELEASES)
                .is_err(),
            "already listed"
        );
        assert!(
            file.remove(&github("example-org/other")).is_err(),
            "not listed"
        );
        assert_eq!(
            fs::read_to_string(&file.path).unwrap(),
            FILE,
            "nothing was written"
        );
    }

    #[test]
    fn updating_sets_and_clears_the_note_and_releases() {
        let fixture = file_with(FILE);
        let file = &fixture.file;
        file.update(
            &github("example-org/tool"),
            EntryFields {
                note: None,
                releases: false,
            },
        )
        .unwrap();
        let entry = file.load().unwrap().entries().remove(0);
        assert_eq!(entry.note, None, "an empty note is removed");
        assert!(!entry.releases, "releases turned off");
        file.update(
            &github("example-org/tool"),
            EntryFields {
                note: Some("back"),
                ..KEEP_RELEASES
            },
        )
        .unwrap();
        let entry = file.load().unwrap().entries().remove(0);
        assert_eq!(
            (entry.note.as_deref(), entry.releases),
            (Some("back"), true),
            "both restored"
        );
    }

    #[test]
    fn saving_settings_keeps_their_comments() {
        let text =
            "# How often.\ninterval_minutes = 60 # hourly\n# Alert below.\nmin_free_gb = 50\n";
        let fixture = file_with(text);
        let settings = Settings {
            interval_minutes: 30,
            min_free_gb: 80,
            reserve_gb: 10,
            zstd_level: 9,
            parallel_checks: 1,
        };
        fixture.file.set_settings(settings).unwrap();
        let written = fs::read_to_string(&fixture.file.path).unwrap();
        for comment in ["# How often.", "# hourly", "# Alert below."] {
            assert!(written.contains(comment), "{comment} survives: {written}");
        }
        assert!(
            written.contains("interval_minutes = 30"),
            "the new value: {written}"
        );
        assert!(
            written.contains("reserve_gb = 10"),
            "a missing setting is added: {written}"
        );
    }

    #[test]
    fn settings_out_of_range_fail_without_writing() {
        let fixture = file_with(FILE);
        let file = &fixture.file;
        let good = Settings {
            interval_minutes: 30,
            min_free_gb: 100,
            reserve_gb: 20,
            zstd_level: 12,
            parallel_checks: 4,
        };
        file.set_settings(good).unwrap();
        let config = file.load().unwrap();
        assert_eq!(
            (
                config.interval_minutes,
                config.zstd_level,
                config.parallel_checks
            ),
            (30, 12, 4),
            "the new settings"
        );
        let written = fs::read_to_string(&file.path).unwrap();
        assert!(
            file.set_settings(Settings {
                zstd_level: 40,
                ..good
            })
            .is_err(),
            "zstd 40"
        );
        assert!(
            file.set_settings(Settings {
                parallel_checks: 0,
                ..good
            })
            .is_err(),
            "no checks at once"
        );
        assert_eq!(
            fs::read_to_string(&file.path).unwrap(),
            written,
            "nothing was written"
        );
    }
}
