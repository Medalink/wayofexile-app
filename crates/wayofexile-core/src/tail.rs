use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Seek, SeekFrom};
use std::path::Path;
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::model::{LogEvent, LogEventKind, UnmatchedLine, VettingEntry};
use crate::parser::{self, ParsedLine};
use crate::reducer;
use crate::store::{self, Paths};

const QUARTER_HOUR_MS: i64 = 900_000;
const MAX_ZONE_OFFSET_MS: i64 = 15 * 3_600_000;
const MAX_STORED_UNMATCHED: usize = 500;
const READ_BUFFER_BYTES: usize = 256 * 1024;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TailState {
    pub log_path: Option<String>,
    pub byte_offset: u64,
    pub file_len: u64,
    pub last_line_ts: i64,
    pub last_line_text: String,
    pub tz_offset_ms: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IngestReport {
    pub log_found: bool,
    pub reset: bool,
    pub lines_read: u64,
    pub events_added: usize,
    pub unmatched_added: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ConfigIniStatus {
    pub found: bool,
    pub dialogue_to_chat: bool,
    pub item_filter: Option<String>,
    pub borderless: bool,
    pub fullscreen: bool,
    pub resolution_width: Option<u32>,
    pub resolution_height: Option<u32>,
    pub game_height: Option<u32>,
}

impl ConfigIniStatus {
    pub fn xprisk_should_auto_fit(
        &self,
        monitor_width: f64,
        monitor_height: f64,
        scale_factor: f64,
    ) -> bool {
        if !self.found || self.borderless || self.fullscreen {
            return true;
        }
        let scale = scale_factor.max(1.0);
        let phys_w = (monitor_width * scale).round();
        let phys_h = (monitor_height * scale).round();
        let smaller_w = self
            .resolution_width
            .is_some_and(|width| f64::from(width) < phys_w - 1.0);
        let smaller_h = self
            .resolution_height
            .is_some_and(|height| f64::from(height) < phys_h - 1.0);
        !(smaller_w || smaller_h)
    }
}

struct Batch {
    events: Vec<LogEvent>,
    unmatched: Vec<UnmatchedLine>,
    lines_read: u64,
    new_offset: u64,
    last_stamped_ts: Option<i64>,
}

fn same_log_path(left: &str, right: &str) -> bool {
    #[cfg(windows)]
    {
        left.replace('/', "\\")
            .eq_ignore_ascii_case(&right.replace('/', "\\"))
    }
    #[cfg(not(windows))]
    {
        left == right
    }
}

fn read_batch(log_path: &Path, start_offset: u64, floor_ts: Option<i64>) -> Result<Batch> {
    let context = "reading the game log";
    let mut file = File::open(log_path).map_err(|err| Error::io(context, err))?;
    file.seek(SeekFrom::Start(start_offset))
        .map_err(|err| Error::io(context, err))?;
    let mut reader = BufReader::with_capacity(READ_BUFFER_BYTES, file);
    let mut batch = Batch {
        events: Vec::new(),
        unmatched: Vec::new(),
        lines_read: 0,
        new_offset: start_offset,
        last_stamped_ts: None,
    };
    let mut line = Vec::new();
    loop {
        line.clear();
        let read = reader
            .read_until(b'\n', &mut line)
            .map_err(|err| Error::io(context, err))?;
        if read == 0 || line.last() != Some(&b'\n') {
            break;
        }
        batch.new_offset += read as u64;
        batch.lines_read += 1;
        let (stamped_ts, parsed) = parser::parse_stamped(&String::from_utf8_lossy(&line));
        batch.last_stamped_ts = batch.last_stamped_ts.max(stamped_ts);
        match parsed {
            ParsedLine::Event(event) => {
                if floor_ts.is_none_or(|floor| event.ts_ms > floor) {
                    batch.events.push(event);
                }
            }
            ParsedLine::UnmatchedSystem { ts_ms, ts, text } => {
                if floor_ts.is_none_or(|floor| ts_ms > floor) {
                    batch.unmatched.push(UnmatchedLine { ts_ms, ts, text });
                }
            }
            ParsedLine::Ignored => {}
        }
    }
    Ok(batch)
}

fn modified_ms(path: &Path) -> Option<i64> {
    let modified = fs::metadata(path).ok()?.modified().ok()?;
    let since_epoch = modified.duration_since(UNIX_EPOCH).ok()?;
    i64::try_from(since_epoch.as_millis()).ok()
}

fn infer_zone_offset_ms(log_path: &Path, last_ts_ms: i64) -> Option<i64> {
    let raw = last_ts_ms - modified_ms(log_path)?;
    let rounded = (raw + QUARTER_HOUR_MS / 2).div_euclid(QUARTER_HOUR_MS) * QUARTER_HOUR_MS;
    (rounded.abs() <= MAX_ZONE_OFFSET_MS).then_some(rounded)
}

fn vetting_additions(
    paths: &Paths,
    events: &[LogEvent],
    unmatched: &[UnmatchedLine],
) -> Result<Vec<VettingEntry>> {
    if events.is_empty() && unmatched.is_empty() {
        return Ok(Vec::new());
    }
    let existing: Vec<VettingEntry> = store::read_jsonl(&paths.vetting())?;
    let mut seen_signals: HashSet<(String, Option<String>)> = HashSet::new();
    let mut seen_text: HashSet<String> = HashSet::new();
    for entry in existing {
        match entry {
            VettingEntry::Signal { key, sample, .. } => {
                seen_signals.insert((key, sample));
            }
            VettingEntry::Unmatched { text, .. } => {
                seen_text.insert(text);
            }
        }
    }
    let mut additions = Vec::new();
    for event in events {
        if matches!(event.kind, LogEventKind::ChatMessage { .. }) {
            continue;
        }
        let (key, sample) = reducer::signal_of(&event.kind);
        if seen_signals.insert((key.to_owned(), sample.clone())) {
            additions.push(VettingEntry::Signal {
                key: key.to_owned(),
                ts_ms: event.ts_ms,
                sample,
            });
        }
    }
    let mut stored_unmatched = seen_text.len();
    for line in unmatched {
        if stored_unmatched >= MAX_STORED_UNMATCHED {
            break;
        }
        if seen_text.insert(line.text.clone()) {
            stored_unmatched += 1;
            additions.push(VettingEntry::Unmatched {
                ts_ms: line.ts_ms,
                ts: line.ts.clone(),
                text: line.text.clone(),
            });
        }
    }
    Ok(additions)
}

pub fn ingest(paths: &Paths, log_path: &Path) -> Result<IngestReport> {
    Ok(ingest_with_events(paths, log_path)?.0)
}

pub(crate) fn ingest_with_events(
    paths: &Paths,
    log_path: &Path,
) -> Result<(IngestReport, Vec<LogEvent>)> {
    let mut state: TailState = store::read_json_or_default(&paths.tail_state())?;
    let Ok(meta) = fs::metadata(log_path) else {
        return Ok((IngestReport::default(), Vec::new()));
    };
    let path_text = log_path.to_string_lossy().into_owned();
    let reset = state
        .log_path
        .as_deref()
        .is_none_or(|previous| !same_log_path(previous, &path_text))
        || meta.len() < state.byte_offset;
    let start_offset = if reset { 0 } else { state.byte_offset };
    let floor_ts = if start_offset == 0 {
        store::last_journal_ts(&paths.journal())
    } else {
        None
    };
    let batch = read_batch(log_path, start_offset, floor_ts)?;

    store::append_jsonl(&paths.journal(), &batch.events)?;
    let additions = vetting_additions(paths, &batch.events, &batch.unmatched)?;
    store::append_jsonl(&paths.vetting(), &additions)?;

    state.log_path = Some(path_text);
    state.byte_offset = batch.new_offset;
    state.file_len = meta.len();
    if let Some(last) = batch
        .events
        .iter()
        .rev()
        .find(|event| !matches!(event.kind, LogEventKind::ChatMessage { .. }))
    {
        state.last_line_ts = last.ts_ms;
        let (kind, text) = reducer::describe(&last.kind);
        state.last_line_text = format!("{} {kind} {text}", last.ts);
    } else if let Some(last) = batch.events.last() {
        state.last_line_ts = state.last_line_ts.max(last.ts_ms);
    }
    if let Some(offset) = batch
        .last_stamped_ts
        .and_then(|ts| infer_zone_offset_ms(log_path, ts))
    {
        state.tz_offset_ms = offset;
    }
    store::write_json(&paths.tail_state(), &state)?;

    let report = IngestReport {
        log_found: true,
        reset,
        lines_read: batch.lines_read,
        events_added: batch.events.len(),
        unmatched_added: additions
            .iter()
            .filter(|entry| matches!(entry, VettingEntry::Unmatched { .. }))
            .count(),
    };
    Ok((report, batch.events))
}

fn decode_text(bytes: &[u8]) -> String {
    if let Some(body) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        let units: Vec<u16> = body
            .as_chunks::<2>()
            .0
            .iter()
            .map(|pair| u16::from_le_bytes(*pair))
            .collect();
        return String::from_utf16_lossy(&units);
    }
    String::from_utf8_lossy(bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes)).into_owned()
}

pub fn read_config_ini(docs_dir: &Path) -> ConfigIniStatus {
    let path = docs_dir.join("poe2_production_Config.ini");
    let Ok(bytes) = fs::read(&path) else {
        return ConfigIniStatus::default();
    };
    let text = decode_text(&bytes);
    let mut dialogue_to_chat = false;
    let mut active_filter: Option<String> = None;
    let mut loaded_filter: Option<String> = None;
    let mut borderless = false;
    let mut fullscreen = false;
    let mut resolution_width: Option<u32> = None;
    let mut resolution_height: Option<u32> = None;
    for line in text.lines() {
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let key = key.trim();
        let value = value.trim();
        if key.eq_ignore_ascii_case("output_all_dialogue_to_chat") {
            dialogue_to_chat |= value.eq_ignore_ascii_case("true");
        } else if key.eq_ignore_ascii_case("item_filter") && !value.is_empty() {
            active_filter = Some(value.to_owned());
        } else if key.eq_ignore_ascii_case("item_filter_loaded_successfully") && !value.is_empty() {
            loaded_filter = Some(value.to_owned());
        } else if key.eq_ignore_ascii_case("borderless_windowed_fullscreen") {
            borderless = value.eq_ignore_ascii_case("true");
        } else if key.eq_ignore_ascii_case("fullscreen") {
            fullscreen = value.eq_ignore_ascii_case("true");
        } else if key.eq_ignore_ascii_case("resolution_width") {
            resolution_width = value.parse().ok().filter(|width| *width > 0);
        } else if key.eq_ignore_ascii_case("resolution_height") {
            resolution_height = value.parse().ok().filter(|height| *height > 0);
        }
    }
    ConfigIniStatus {
        found: true,
        dialogue_to_chat,
        item_filter: active_filter.or(loaded_filter),
        borderless,
        fullscreen,
        resolution_width,
        resolution_height,
        game_height: resolution_height.filter(|_| !borderless),
    }
}
