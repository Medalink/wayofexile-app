use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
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
    pub prefix_hash: Option<String>,
    pub checkpoint_hash: Option<String>,
    pub pending_journal_len: Option<u64>,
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
                if floor_ts.is_none_or(|floor| event.ts_ms >= floor) {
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
    known_other_names: &HashSet<String>,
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
        let Some(redacted) =
            parser::redact_unmatched_system_line_with_names(&line.text, known_other_names)
        else {
            continue;
        };
        if seen_text.insert(redacted.clone()) {
            stored_unmatched += 1;
            additions.push(VettingEntry::Unmatched {
                ts_ms: line.ts_ms,
                ts: line.ts.clone(),
                text: redacted,
            });
        }
    }
    Ok(additions)
}

pub fn purge_vetting_with_names(paths: &Paths, known_other_names: &HashSet<String>) -> Result<()> {
    let path = paths.vetting();
    let mut changed = false;
    if path.is_file() {
        let contents =
            fs::read(&path).map_err(|err| Error::io(format!("reading {}", path.display()), err))?;
        let entries = contents
            .split(|&b| b == b'\n')
            .filter(|line| !line.is_empty());
        let mut seen_signals: HashSet<(String, Option<String>)> = HashSet::new();
        let mut seen_text: HashSet<String> = HashSet::new();
        let mut cleaned = Vec::new();
        for line in entries {
            let Ok(entry) = serde_json::from_slice(line) else {
                changed = true;
                continue;
            };
            match entry {
                VettingEntry::Signal { key, ts_ms, sample } => {
                    if seen_signals.insert((key.clone(), sample.clone())) {
                        cleaned.push(VettingEntry::Signal { key, ts_ms, sample });
                    } else {
                        changed = true;
                    }
                }
                VettingEntry::Unmatched { ts_ms, ts, text } => {
                    let Some(redacted) =
                        parser::redact_unmatched_system_line_with_names(&text, known_other_names)
                    else {
                        changed = true;
                        continue;
                    };
                    if redacted != text {
                        changed = true;
                    }
                    if seen_text.insert(redacted.clone()) {
                        cleaned.push(VettingEntry::Unmatched {
                            ts_ms,
                            ts,
                            text: redacted,
                        });
                    } else {
                        changed = true;
                    }
                }
            }
        }
        if changed {
            let mut buf = String::new();
            for entry in &cleaned {
                let line = serde_json::to_string(entry)
                    .map_err(|err| Error::json("encoding vetting.jsonl", err))?;
                buf.push_str(&line);
                buf.push('\n');
            }
            store::write_atomic(&path, buf.as_bytes())?;
        }
    }
    Ok(())
}

pub(crate) fn names_from_events(events: &[LogEvent]) -> HashSet<String> {
    let mut names = HashSet::new();
    for event in events {
        match &event.kind {
            LogEventKind::PlayerPresence { name, .. }
            | LogEventKind::LevelUp { name, .. }
            | LogEventKind::CharacterWhois { name, .. }
            | LogEventKind::Death { name } => {
                names.insert(name.to_ascii_lowercase());
            }
            LogEventKind::ChatMessage {
                sender, outgoing, ..
            } if !*outgoing => {
                names.insert(sender.to_ascii_lowercase());
            }
            _ => {}
        }
    }
    names
}

pub fn ingest(paths: &Paths, log_path: &Path) -> Result<IngestReport> {
    Ok(ingest_with_events(paths, log_path, None)?.0)
}

fn fingerprints(path: &Path, end: u64) -> Result<(String, String)> {
    let read = || -> std::io::Result<_> {
        let mut file = File::open(path)?;
        let mut bytes = vec![0; end.min(256) as usize];
        file.read_exact(&mut bytes)?;
        let first = crate::builds::short_hash(&String::from_utf8_lossy(&bytes));
        file.seek(SeekFrom::Start(end.saturating_sub(256)))?;
        file.read_exact(&mut bytes)?;
        Ok((
            first,
            crate::builds::short_hash(&String::from_utf8_lossy(&bytes)),
        ))
    };
    read().map_err(|err| Error::io("checking game log position", err))
}

fn resume_after_cut(paths: &Paths, batch: &mut Batch, floor: i64) -> Result<()> {
    if batch
        .events
        .first()
        .is_some_and(|event| event.ts_ms == floor)
    {
        let mut previous = store::read_jsonl::<LogEvent>(&paths.journal())?
            .into_iter()
            .filter(|event| event.ts_ms == floor)
            .collect::<Vec<_>>();
        batch.events.retain(|event| {
            if let Some(pos) = previous.iter().position(|old| old == event) {
                previous.swap_remove(pos);
                return false;
            }
            true
        });
    }
    if let Some(first) = batch.events.first()
        && !crate::session_owner::is_session_boundary(first)
    {
        batch.events.insert(
            0,
            LogEvent {
                ts_ms: first.ts_ms,
                ts: first.ts.clone(),
                kind: LogEventKind::SessionStart,
            },
        );
    }
    Ok(())
}

pub(crate) fn ingest_with_events(
    paths: &Paths,
    log_path: &Path,
    cached_names: Option<&HashSet<String>>,
) -> Result<(IngestReport, Vec<LogEvent>, u64)> {
    let mut state: TailState = store::read_json_or_default(&paths.tail_state())?;
    let Ok(meta) = fs::metadata(log_path) else {
        return Ok((IngestReport::default(), Vec::new(), 0));
    };
    let path_text = log_path.to_string_lossy().into_owned();
    if let Some(len) = state.pending_journal_len.take()
        && fs::metadata(paths.journal()).is_ok_and(|m| m.len() > len)
    {
        fs::OpenOptions::new()
            .write(true)
            .open(paths.journal())
            .and_then(|file| file.set_len(len))
            .map_err(|err| Error::io("recovering unfinished journal append", err))?;
    }
    let reset = state
        .log_path
        .as_deref()
        .is_none_or(|previous| !same_log_path(previous, &path_text))
        || meta.len() < state.byte_offset
        || if let (Some(first), Some(last)) = (&state.prefix_hash, &state.checkpoint_hash) {
            let (prefix, checkpoint) = fingerprints(log_path, state.byte_offset)?;
            prefix != *first || checkpoint != *last
        } else {
            false
        };
    let start_offset = if reset { 0 } else { state.byte_offset };
    let floor_ts = if start_offset == 0 {
        store::last_journal_ts(&paths.journal())
    } else {
        None
    };
    let mut batch = read_batch(log_path, start_offset, floor_ts)?;
    if let Some(floor) = floor_ts {
        resume_after_cut(paths, &mut batch, floor)?;
    }
    if batch.lines_read == 0 {
        return Ok((
            IngestReport {
                log_found: true,
                ..IngestReport::default()
            },
            Vec::new(),
            0,
        ));
    }
    let (first, checkpoint) = fingerprints(log_path, batch.new_offset)?;
    let pre_journal_len = fs::metadata(paths.journal()).map_or(0, |m| m.len());

    if !batch.events.is_empty() {
        state.pending_journal_len = Some(pre_journal_len);
        store::write_json(&paths.tail_state(), &state)?;
        store::append_jsonl(&paths.journal(), &batch.events)?;
        state.pending_journal_len = None;
    }
    state.prefix_hash = Some(first);
    state.checkpoint_hash = Some(checkpoint);
    let additions = if !batch.events.is_empty() || !batch.unmatched.is_empty() {
        let mut owned_names = if !batch.unmatched.is_empty() {
            match cached_names {
                Some(names) => names.clone(),
                None => store::read_jsonl::<LogEvent>(&paths.journal())
                    .map(|events| names_from_events(&events))
                    .unwrap_or_default(),
            }
        } else {
            HashSet::new()
        };
        if !batch.unmatched.is_empty() {
            owned_names.extend(names_from_events(&batch.events));
        }
        vetting_additions(paths, &batch.events, &batch.unmatched, &owned_names)?
    } else {
        Vec::new()
    };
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
    Ok((report, batch.events, pre_journal_len))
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
