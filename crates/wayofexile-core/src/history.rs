use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

use flate2::Compression;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;

use crate::builds;
use crate::error::{Error, Result};
use crate::game_data::GameData;
use crate::model::{
    LinkedCharacter, PobCalcOptions, PobCalcSummary, SnapshotChangeStatus, SnapshotChanges,
    SnapshotHistoryCalc, SnapshotHistoryEntry, SnapshotHistoryItem, SnapshotOrigin,
};
use crate::snapshot_changes;
use crate::store::{self, Paths};
use crate::upload::payload_hash;

const HISTORY_DIR: &str = "snapshot-history";
const ENTRY_SUFFIX: &str = ".json";
const XML_SUFFIX: &str = ".xml.gz";
const START_CALC_FILE: &str = "start-calc.json";
const START_CALC_ATTEMPTS: u8 = 2;

static READABLE: Mutex<Option<HashMap<PathBuf, bool>>> = Mutex::new(None);

struct EntryName {
    id: String,
    order: u64,
    hash: String,
    path: PathBuf,
}

pub fn dir(paths: &Paths, char_key: &str) -> PathBuf {
    paths
        .data_dir()
        .join(HISTORY_DIR)
        .join(builds::short_hash(char_key))
}

fn names(dir: &Path) -> Vec<EntryName> {
    let Ok(read) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut found: Vec<EntryName> = read
        .filter_map(std::result::Result::ok)
        .filter_map(|entry| {
            let file = entry.file_name().into_string().ok()?;
            let id = file.strip_suffix(ENTRY_SUFFIX)?;
            let (order, hash) = id.split_once('-')?;
            Some(EntryName {
                id: id.to_owned(),
                order: order.parse().ok()?,
                hash: hash.to_owned(),
                path: entry.path(),
            })
        })
        .collect();
    found.sort_by_key(|name| std::cmp::Reverse(name.order));
    found
}

fn remember(path: &Path, readable: bool) {
    READABLE
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .get_or_insert_with(HashMap::new)
        .insert(path.to_path_buf(), readable);
}

fn read(name: &EntryName, char_key: &str) -> Option<SnapshotHistoryEntry> {
    let entry = store::read_json_opt::<SnapshotHistoryEntry>(&name.path)
        .ok()
        .flatten()
        .filter(|entry| entry.character == char_key);
    remember(&name.path, entry.is_some());
    entry
}

fn readable(name: &EntryName, char_key: &str) -> bool {
    let known = READABLE
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .as_ref()
        .and_then(|cache| cache.get(&name.path).copied());
    known.unwrap_or_else(|| read(name, char_key).is_some())
}

pub fn count(paths: &Paths, char_key: &str) -> u32 {
    let readable_count = names(&dir(paths, char_key))
        .iter()
        .filter(|name| readable(name, char_key))
        .count();
    u32::try_from(readable_count).unwrap_or(u32::MAX)
}

pub fn items(paths: &Paths, char_key: &str) -> Vec<SnapshotHistoryItem> {
    names(&dir(paths, char_key))
        .iter()
        .filter_map(|name| read(name, char_key))
        .map(|entry| SnapshotHistoryItem::from(&entry))
        .collect()
}

pub fn newest(paths: &Paths, char_key: &str) -> Option<SnapshotHistoryEntry> {
    names(&dir(paths, char_key))
        .iter()
        .find_map(|name| read(name, char_key))
}

pub fn with_hash(paths: &Paths, char_key: &str, hash: &str) -> Option<SnapshotHistoryEntry> {
    names(&dir(paths, char_key))
        .iter()
        .filter(|name| name.hash == hash)
        .find_map(|name| read(name, char_key))
}

fn save_entry(paths: &Paths, entry: &SnapshotHistoryEntry) -> Result<()> {
    let path = dir(paths, &entry.character).join(format!("{}{ENTRY_SUFFIX}", entry.id));
    store::write_json(&path, entry)?;
    remember(&path, true);
    Ok(())
}

fn write_xml(paths: &Paths, char_key: &str, id: &str, xml: &str) -> Result<()> {
    let path = dir(paths, char_key).join(format!("{id}{XML_SUFFIX}"));
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder
        .write_all(xml.as_bytes())
        .and_then(|()| encoder.finish())
        .map_err(|err| Error::io(format!("compressing {}", path.display()), err))
        .and_then(|bytes| store::write_atomic(&path, &bytes))
}

fn read_xml(dir: &Path, name: &EntryName) -> Option<String> {
    let file = fs::File::open(dir.join(format!("{}{XML_SUFFIX}", name.id))).ok()?;
    let mut xml = String::new();
    GzDecoder::new(file).read_to_string(&mut xml).ok()?;
    Some(xml)
}

pub fn by_id(paths: &Paths, char_key: &str, id: &str) -> Option<SnapshotHistoryEntry> {
    names(&dir(paths, char_key))
        .iter()
        .find(|name| name.id == id)
        .and_then(|name| read(name, char_key))
}

pub fn changes(
    paths: &Paths,
    game: &GameData,
    char_key: &str,
    ids: &[String],
) -> Vec<SnapshotChanges> {
    let folder = dir(paths, char_key);
    let shown: Vec<EntryName> = names(&folder)
        .into_iter()
        .filter(|name| readable(name, char_key))
        .collect();
    let parse = |name: &EntryName| {
        read_xml(&folder, name).and_then(|xml| snapshot_changes::parse(game, &xml))
    };
    let mut wanted: Vec<usize> = ids
        .iter()
        .filter_map(|id| shown.iter().position(|name| name.id == *id))
        .collect();
    wanted.sort_unstable();
    wanted.dedup();
    let mut kept: Option<(usize, LinkedCharacter)> = None;
    let mut out = Vec::with_capacity(wanted.len());
    for at in wanted {
        let unavailable = SnapshotChanges {
            id: shown[at].id.clone(),
            status: SnapshotChangeStatus::Unavailable,
            since_id: None,
            changes: None,
        };
        if at + 1 == shown.len() {
            out.push(SnapshotChanges {
                status: SnapshotChangeStatus::First,
                ..unavailable
            });
            continue;
        }
        let after = match kept.take() {
            Some((parsed_at, parsed)) if parsed_at == at => Some(parsed),
            _ => parse(&shown[at]),
        };
        let Some(after) = after else {
            out.push(unavailable);
            continue;
        };
        let base = (at + 1..shown.len())
            .find_map(|older| parse(&shown[older]).map(|before| (older, before)));
        let Some((older, before)) = base else {
            out.push(unavailable);
            continue;
        };
        out.push(SnapshotChanges {
            since_id: Some(shown[older].id.clone()),
            status: SnapshotChangeStatus::Changed,
            changes: Some(snapshot_changes::between(game, &before, &after)),
            ..unavailable
        });
        kept = Some((older, before));
    }
    out
}

pub fn xml_hash(xml: &str) -> String {
    payload_hash(xml.trim())
}

pub fn snapshot_hash(paths: &Paths, char_key: &str) -> Option<String> {
    fs::read_to_string(paths.snapshot_xml(char_key))
        .ok()
        .filter(|xml| !xml.trim().is_empty())
        .map(|xml| xml_hash(&xml))
}

pub fn record(
    paths: &Paths,
    char_key: &str,
    linked: &LinkedCharacter,
    xml: &str,
    origin: SnapshotOrigin,
    loaded_ts_ms: i64,
) -> Result<()> {
    let hash = xml_hash(xml);
    let in_use = snapshot_hash(paths, char_key)
        .or_else(|| newest(paths, char_key).map(|entry| entry.xml_hash));
    if in_use.as_deref() == Some(hash.as_str())
        && let Some(mut entry) = with_hash(paths, char_key, &hash)
    {
        if linked.page_url.is_some() && entry.page_url != linked.page_url {
            entry.page_url.clone_from(&linked.page_url);
            save_entry(paths, &entry)?;
        }
        return Ok(());
    }
    let order = names(&dir(paths, char_key))
        .first()
        .map_or(1, |name| name.order + 1);
    let id = format!("{order:010}-{hash}");
    write_xml(paths, char_key, &id, xml)?;
    save_entry(
        paths,
        &SnapshotHistoryEntry {
            id,
            character: char_key.to_owned(),
            loaded_ts_ms,
            origin,
            page_url: linked.page_url.clone(),
            xml_hash: hash,
            character_name: linked.character_name.clone(),
            level: linked.level,
            class_name: linked.class_name.clone(),
            ascendancy: linked.ascendancy.clone(),
            league: linked.league.clone(),
            calc: None,
        },
    )
}

pub fn seed(paths: &Paths, char_key: &str, linked: &LinkedCharacter) -> Result<bool> {
    if !names(&dir(paths, char_key)).is_empty() {
        return Ok(false);
    }
    let Ok(xml) = fs::read_to_string(paths.snapshot_xml(char_key)) else {
        return Ok(false);
    };
    if xml.trim().is_empty() {
        return Ok(false);
    }
    let mut linked = linked.clone();
    linked.page_url = linked.page().map(str::to_owned);
    let origin = if linked.source.as_deref() == Some("local_xml") {
        SnapshotOrigin::LocalFile
    } else if linked.url.trim().is_empty() {
        SnapshotOrigin::BeforeHistory
    } else {
        SnapshotOrigin::Link
    };
    record(paths, char_key, &linked, &xml, origin, linked.fetched_ts_ms)?;
    Ok(true)
}

pub fn set_page(paths: &Paths, char_key: &str, page_url: Option<&str>) -> Result<()> {
    let Some(hash) = snapshot_hash(paths, char_key) else {
        return Ok(());
    };
    let Some(mut entry) = with_hash(paths, char_key, &hash) else {
        return Ok(());
    };
    if entry.page_url.as_deref() == page_url {
        return Ok(());
    }
    entry.page_url = page_url.map(str::to_owned);
    save_entry(paths, &entry)
}

pub fn needs_numbers(paths: &Paths, char_key: &str, xml: &str) -> bool {
    with_hash(paths, char_key, &xml_hash(xml)).is_some_and(|entry| entry.calc.is_none())
}

pub fn claim_start_calc(
    paths: &Paths,
    char_key: &str,
    xml: &str,
    runtime_version: &str,
) -> Result<bool> {
    let path = dir(paths, char_key).join(START_CALC_FILE);
    let key = format!("{} {runtime_version}", xml_hash(xml));
    let attempts = store::read_json_opt::<(String, u8)>(&path)
        .ok()
        .flatten()
        .filter(|(tried, _)| *tried == key)
        .map_or(0, |(_, attempts)| attempts);
    if attempts >= START_CALC_ATTEMPTS {
        return Ok(false);
    }
    store::write_json(&path, &(key, attempts + 1))?;
    Ok(true)
}

pub fn attach_calc(
    paths: &Paths,
    char_key: &str,
    xml: &str,
    options: &PobCalcOptions,
    summary: &PobCalcSummary,
) -> Result<bool> {
    if !options.is_default() {
        return Ok(false);
    }
    let Some(mut entry) = with_hash(paths, char_key, &xml_hash(xml)) else {
        return Ok(false);
    };
    if entry.calc.is_some() {
        return Ok(false);
    }
    entry.calc = Some(SnapshotHistoryCalc {
        options: options.clone(),
        summary: summary.clone(),
    });
    save_entry(paths, &entry)?;
    Ok(true)
}
