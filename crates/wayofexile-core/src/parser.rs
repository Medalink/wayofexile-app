use std::collections::HashSet;

use crate::model::{ChatChannel, ChatCommandKind, LogEvent, LogEventKind};

const SNIPPET_MAX_CHARS: usize = 120;
const UNMATCHED_MAX_CHARS: usize = 200;
const CHAT_TEXT_MAX_CHARS: usize = 400;
const CHAT_TAG_MAX_CHARS: usize = 16;
const CHAT_PREFIXES: [char; 5] = ['#', '$', '@', '&', '%'];
const NPC_CONNECTORS: [&str; 9] = ["of", "the", "in", "and", "de", "von", "van", "la", "du"];
const KNOWN_SINGLE_NAME_NPCS: [&str; 16] = [
    "Renly", "Una", "Finn", "Sin", "Rhodri", "Dannig", "Oswin", "Asala", "Servi", "Alva", "Navali",
    "Doryani", "Kamasu", "Hilda", "Sirus", "Zerphi",
];
const SESSION_START_MARKER: &str = "***** LOG FILE OPENING *****";

#[derive(Debug, Clone, PartialEq)]
pub enum ParsedLine {
    Event(LogEvent),
    UnmatchedSystem {
        ts_ms: i64,
        ts: String,
        text: String,
    },
    Ignored,
}

struct Stamp {
    ts_ms: i64,
    ts: String,
}

impl Stamp {
    fn event(&self, kind: LogEventKind) -> ParsedLine {
        ParsedLine::Event(LogEvent {
            ts_ms: self.ts_ms,
            ts: self.ts.clone(),
            kind,
        })
    }
}

pub fn civil_to_epoch_ms(
    year: i64,
    month: i64,
    day: i64,
    hour: i64,
    minute: i64,
    second: i64,
) -> i64 {
    let shifted_year = if month <= 2 { year - 1 } else { year };
    let era = shifted_year.div_euclid(400);
    let year_of_era = shifted_year - era * 400;
    let month_index = (month + 9) % 12;
    let day_of_year = (153 * month_index + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    let days = era * 146_097 + day_of_era - 719_468;
    ((days * 24 + hour) * 60 + minute) * 60_000 + second * 1000
}

fn digits(text: &str, start: usize, end: usize) -> Option<i64> {
    let part = text.get(start..end)?;
    if part.bytes().all(|byte| byte.is_ascii_digit()) {
        part.parse().ok()
    } else {
        None
    }
}

fn parse_timestamp(line: &str) -> Option<(Stamp, &str)> {
    let head = line.get(..19)?;
    let bytes = head.as_bytes();
    let separators = [(4, b'/'), (7, b'/'), (10, b' '), (13, b':'), (16, b':')];
    if separators
        .iter()
        .any(|(index, expected)| bytes.get(*index) != Some(expected))
    {
        return None;
    }
    let year = digits(head, 0, 4)?;
    let month = digits(head, 5, 7)?;
    let day = digits(head, 8, 10)?;
    let hour = digits(head, 11, 13)?;
    let minute = digits(head, 14, 16)?;
    let second = digits(head, 17, 19)?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 60
    {
        return None;
    }
    let rest = line.get(19..)?;
    if !rest.is_empty() && !rest.starts_with(' ') {
        return None;
    }
    let stamp = Stamp {
        ts_ms: civil_to_epoch_ms(year, month, day, hour, minute, second),
        ts: head.get(11..19)?.to_owned(),
    };
    Some((stamp, rest.trim_start()))
}

fn strip_counters(rest: &str) -> &str {
    let Some((ticks, after_ticks)) = rest.split_once(' ') else {
        return rest;
    };
    if ticks.is_empty() || !ticks.bytes().all(|byte| byte.is_ascii_digit()) {
        return rest;
    }
    let Some((hash, after_hash)) = after_ticks.split_once(' ') else {
        return rest;
    };
    if hash.is_empty() || !hash.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return rest;
    }
    after_hash
}

fn split_level_tag(rest: &str) -> (Option<&str>, &str) {
    let Some(tag_and_body) = rest.strip_prefix('[') else {
        return (None, rest);
    };
    let Some((inner, body)) = tag_and_body.split_once(']') else {
        return (None, rest);
    };
    let mut words = inner.split_whitespace();
    match (words.next(), words.next()) {
        (Some(level), Some("Client")) => (Some(level), body.trim_start()),
        _ => (None, rest),
    }
}

pub fn parse_stamped(line: &str) -> (Option<i64>, ParsedLine) {
    let line = line.trim_end_matches(['\r', '\n']);
    let Some((stamp, rest)) = parse_timestamp(line) else {
        return (None, ParsedLine::Ignored);
    };
    let ts_ms = stamp.ts_ms;
    if rest.trim() == SESSION_START_MARKER {
        return (Some(ts_ms), stamp.event(LogEventKind::SessionStart));
    }
    let (level, body) = split_level_tag(strip_counters(rest));
    (Some(ts_ms), classify(&stamp, level, body.trim_end()))
}

pub fn parse_line(line: &str) -> ParsedLine {
    parse_stamped(line).1
}

fn classify(stamp: &Stamp, level: Option<&str>, body: &str) -> ParsedLine {
    let Some(first) = body.chars().next() else {
        return ParsedLine::Ignored;
    };
    if body.contains("instance server") {
        return ParsedLine::Ignored;
    }
    if CHAT_PREFIXES.contains(&first) {
        return parse_chat(body).map_or(ParsedLine::Ignored, |kind| stamp.event(kind));
    }
    if let Some(kind) = parse_tagged(body).or_else(|| parse_passive(body)) {
        return stamp.event(kind);
    }
    if let Some(text) = body.strip_prefix(':') {
        return classify_system(stamp, text.trim());
    }
    if let Some(kind) = parse_npc(level, body) {
        return stamp.event(kind);
    }
    ParsedLine::Ignored
}

fn parse_chat(body: &str) -> Option<LogEventKind> {
    let (channel, outgoing, rest) = if let Some(rest) = body.strip_prefix('%') {
        (ChatChannel::Party, false, rest)
    } else if let Some(rest) = body.strip_prefix('&') {
        (ChatChannel::Guild, false, rest)
    } else if let Some(rest) = body.strip_prefix("@From ") {
        (ChatChannel::Whisper, false, rest)
    } else {
        let rest = body.strip_prefix("@To ")?;
        (ChatChannel::Whisper, true, rest)
    };
    let (head, raw_text) = rest.trim_start().split_once(": ")?;
    let head = head.trim();
    let (guild_tag, sender) = if let Some(after_open) = head.strip_prefix('<') {
        let (raw_tag, after_close) = after_open.split_once('>')?;
        let tag = raw_tag.trim();
        let tag_len = tag.chars().count();
        if tag_len == 0 || tag_len > CHAT_TAG_MAX_CHARS || tag.chars().any(char::is_control) {
            return None;
        }
        (Some(tag.to_owned()), after_close.trim())
    } else {
        (None, head)
    };
    if !is_character_name(sender) {
        return None;
    }
    let trimmed = raw_text.trim();
    if trimmed.is_empty() {
        return None;
    }
    let text: String = trimmed.chars().take(CHAT_TEXT_MAX_CHARS).collect();
    Some(LogEventKind::ChatMessage {
        channel,
        sender: sender.to_owned(),
        guild_tag,
        text,
        outgoing,
    })
}

fn parse_tagged(body: &str) -> Option<LogEventKind> {
    if let Some((_, version)) = body.split_once("User agent: PoE poe2_production/tags/") {
        let version = version.split_whitespace().next()?;
        return Some(LogEventKind::PatchVersion {
            version: version.to_owned(),
        });
    }
    if let Some(rest) = body.strip_prefix("Generating level ") {
        return parse_area(rest);
    }
    if let Some(name) = body.strip_prefix("[SCENE] Set Source [") {
        return parse_scene(name);
    }
    if let Some(rest) = body.strip_prefix("[LOADING SCREEN] (") {
        let (name, tail) = rest.rsplit_once(") Duration = ")?;
        let secs = tail.split_whitespace().next()?.parse::<f64>().ok()?;
        if !secs.is_finite() || secs < 0.0 {
            return None;
        }
        return Some(LogEventKind::LoadingScreen {
            name: name.to_owned(),
            secs,
        });
    }
    if let Some(rest) = body.strip_prefix("[BuildPlanner] Successfully loaded build '") {
        let (path, _) = rest.rsplit_once('\'')?;
        let file_name = path.rsplit(['/', '\\']).next()?;
        let file_name = file_name.trim_start_matches("file:");
        if file_name.is_empty() {
            return None;
        }
        return Some(LogEventKind::BuildLoaded {
            file_name: file_name.to_owned(),
        });
    }
    if let Some(rest) = body.strip_prefix("[Item Filter] Finished reloading ") {
        let (head, tail) = rest.split_once(". Result: ")?;
        let id = head.split_once("filter ").map_or(head, |(_, name)| name);
        return Some(LogEventKind::FilterLoaded {
            id: id.trim().to_owned(),
            ok: tail.starts_with("true"),
        });
    }
    match body {
        "[WINDOW] Gained focus" => Some(LogEventKind::WindowFocus {
            focused: true,
            closed: false,
        }),
        "[WINDOW] Lost focus" => Some(LogEventKind::WindowFocus {
            focused: false,
            closed: false,
        }),
        "Closing game gracefully" => Some(LogEventKind::WindowFocus {
            focused: false,
            closed: true,
        }),
        _ => None,
    }
}

fn parse_area(rest: &str) -> Option<LogEventKind> {
    let (level, rest) = rest.split_once(" area \"")?;
    let (area_id, rest) = rest.split_once('"')?;
    let seed = rest
        .trim()
        .strip_prefix("with seed ")?
        .trim()
        .parse()
        .ok()?;
    if area_id.is_empty() {
        return None;
    }
    Some(LogEventKind::AreaEntered {
        level: level.trim().parse().ok()?,
        area_id: area_id.to_owned(),
        seed,
    })
}

fn parse_scene(rest: &str) -> Option<LogEventKind> {
    let name = rest.trim_end().strip_suffix(']')?.trim();
    let is_noise = name.is_empty()
        || name.starts_with('(')
        || ["Act ", "Interlude "].iter().any(|prefix| {
            name.strip_prefix(prefix)
                .is_some_and(|tail| !tail.is_empty() && tail.bytes().all(|b| b.is_ascii_digit()))
        });
    if is_noise {
        return None;
    }
    Some(LogEventKind::SceneChanged {
        name: name.to_owned(),
    })
}

fn parse_passive(body: &str) -> Option<LogEventKind> {
    for (marker, allocated) in [
        ("Successfully allocated passive skill id: ", true),
        ("Successfully unallocated passive skill id: ", false),
    ] {
        if let Some((_, rest)) = body.split_once(marker) {
            let (id, name) = rest.split_once(", name: ")?;
            let id = id.trim().to_owned();
            let name = name.trim().to_owned();
            if id.is_empty() {
                return None;
            }
            return Some(if allocated {
                LogEventKind::PassiveAllocated { id, name }
            } else {
                LogEventKind::PassiveUnallocated { id, name }
            });
        }
    }
    None
}

fn is_character_name(name: &str) -> bool {
    let length = name.chars().count();
    (1..=24).contains(&length)
        && name
            .chars()
            .all(|ch| ch.is_alphanumeric() || matches!(ch, '_' | '\'' | '-'))
}

fn is_class_name(class: &str) -> bool {
    let length = class.chars().count();
    (1..=32).contains(&length)
        && class
            .chars()
            .all(|ch| ch.is_alphabetic() || ch == ' ' || ch == '\'' || ch == '-')
}

fn parse_level_up(text: &str) -> Option<LogEventKind> {
    let (head, level) = text.rsplit_once(" is now level ")?;
    let level: u8 = level.trim().trim_end_matches('.').parse().ok()?;
    if !(1..=100).contains(&level) {
        return None;
    }
    let (name, class) = head.strip_suffix(')')?.rsplit_once(" (")?;
    if !is_character_name(name) || !is_class_name(class) {
        return None;
    }
    Some(LogEventKind::LevelUp {
        name: name.to_owned(),
        class: class.to_owned(),
        level,
    })
}

fn parse_whois(text: &str) -> Option<LogEventKind> {
    let (name, rest) = text.split_once(" is a level ")?;
    if !is_character_name(name) {
        return None;
    }
    let (level_text, after_level) = rest.split_once(' ')?;
    let level: u8 = level_text.parse().ok()?;
    if !(1..=100).contains(&level) {
        return None;
    }
    let (class, after_in) = after_level.split_once(" in the ")?;
    let class = class.trim();
    if !is_class_name(class) {
        return None;
    }
    let (league, area) = if let Some((league, area)) =
        after_in.rsplit_once(" league and is currently playing in ")
    {
        let area = area.trim().trim_end_matches('.').trim();
        (league, (!area.is_empty()).then(|| area.to_owned()))
    } else if let Some((league, _)) = after_in.rsplit_once(" league who is not currently online") {
        (league, None)
    } else {
        let league = after_in.trim_end_matches('.').strip_suffix(" league")?;
        (league, None)
    };
    let league = league.trim();
    if league.is_empty() {
        return None;
    }
    Some(LogEventKind::CharacterWhois {
        name: name.to_owned(),
        class: class.to_owned(),
        level,
        league: league.to_owned(),
        area,
    })
}

fn parse_death(text: &str) -> Option<LogEventKind> {
    let name = text
        .strip_suffix(" has been slain.")
        .or_else(|| text.strip_suffix(" was slain."))?;
    is_character_name(name).then(|| LogEventKind::Death {
        name: name.to_owned(),
    })
}

fn parse_presence(text: &str) -> Option<LogEventKind> {
    let (name, joined) = if let Some(name) = text.strip_suffix(" has joined the area.") {
        (name, true)
    } else {
        (text.strip_suffix(" has left the area.")?, false)
    };
    is_character_name(name).then(|| LogEventKind::PlayerPresence {
        name: name.to_owned(),
        joined,
    })
}

fn parse_points(text: &str) -> Option<LogEventKind> {
    let rest = text.strip_prefix("You have received ")?;
    let rest = rest.strip_suffix('.').unwrap_or(rest);
    let (count, rest) = rest.split_once(' ')?;
    let points = rest
        .strip_suffix(" Skill Points")
        .or_else(|| rest.strip_suffix(" Skill Point"))?;
    Some(LogEventKind::PointsReceived {
        count: count.parse().ok()?,
        points: points.trim().to_owned(),
    })
}

fn parse_reward(text: &str) -> Option<LogEventKind> {
    let (name, bonus) = text.split_once(" has received ")?;
    let bonus = bonus.trim().trim_end_matches('.').trim();
    (is_character_name(name) && !bonus.is_empty()).then(|| LogEventKind::RewardReceived {
        name: Some(name.to_owned()),
        bonus: bonus.to_owned(),
    })
}

fn parse_chat_command(text: &str) -> Option<LogEventKind> {
    let reply = |command, value: &str| {
        Some(LogEventKind::ChatCommandReply {
            command,
            value: value.trim().to_owned(),
        })
    };
    let numeric = |value: &str| !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit());
    if let Some(value) = text
        .strip_prefix("You have killed ")
        .and_then(|rest| rest.strip_suffix(" monsters."))
        .filter(|value| numeric(value))
    {
        return reply(ChatCommandKind::Kills, value);
    }
    if let Some(value) = text
        .strip_prefix("You have died ")
        .and_then(|rest| {
            rest.strip_suffix(" times.")
                .or_else(|| rest.strip_suffix(" time."))
        })
        .filter(|value| numeric(value))
    {
        return reply(ChatCommandKind::Deaths, value);
    }
    if let Some(value) = text
        .strip_prefix("You have played for ")
        .and_then(|rest| rest.strip_suffix('.'))
        .filter(|value| !value.is_empty())
    {
        return reply(ChatCommandKind::Played, value);
    }
    if let Some(value) = text
        .strip_prefix("More than ")
        .unwrap_or(text)
        .strip_suffix(" monsters remain.")
        .filter(|value| numeric(value))
    {
        return reply(ChatCommandKind::Remaining, value);
    }
    None
}

fn is_noise_system_line(text: &str) -> bool {
    let channel_change = (text.starts_with("You have joined") || text.starts_with("You have left"))
        && text.contains("chat channel");
    let area_traffic =
        text.ends_with(" has joined the area.") || text.ends_with(" has left the area.");
    channel_change
        || area_traffic
        || text.starts_with("AFK mode")
        || text.starts_with("DND mode")
        || text.contains('@')
}

fn is_ladder_line(text: &str) -> bool {
    let trimmed = text.trim_start();
    if let Some((rank, rest)) = trimmed.split_once(". ")
        && !rank.is_empty()
        && rank.bytes().all(|b| b.is_ascii_digit())
        && !rest.trim_start().is_empty()
    {
        return true;
    }
    let lower = trimmed.to_ascii_lowercase();
    lower.contains("is ranked")
        || lower.contains("on the ladder")
        || lower.contains("ladder rank")
        || lower.contains("current rank")
        || lower.contains("rank #")
}

fn contains_whole_word(lower: &str, word: &str) -> bool {
    let is_word = |ch: Option<char>| ch.is_some_and(|c| c.is_ascii_alphanumeric());
    lower.match_indices(word).any(|(start, _)| {
        let end = start + word.len();
        !is_word(lower[..start].chars().next_back()) && !is_word(lower[end..].chars().next())
    })
}

fn is_chat_shaped_line(text: &str) -> bool {
    let Some(first) = text.chars().next() else {
        return false;
    };
    if CHAT_PREFIXES.contains(&first) {
        return true;
    }
    if text.starts_with('<')
        && let Some((_, after)) = text.split_once("> ")
        && let Some((head, _)) = after.split_once(": ")
    {
        return is_character_name(head.trim());
    }
    false
}

fn is_verification_or_secret_line(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    const DROP_PHRASES: [&str; 15] = [
        "verification code",
        "security code",
        "login code",
        "unlock code",
        "authentication code",
        "auth code",
        "one-time",
        "2fa",
        "password",
        "verify your",
        "confirm your account",
        "sent to your email",
        "api key",
        "session id",
        "bearer ",
    ];
    if DROP_PHRASES.iter().any(|phrase| lower.contains(phrase)) {
        return true;
    }
    const DROP_WORDS: [&str; 7] = [
        "code",
        "token",
        "jwt",
        "secret",
        "apikey",
        "auth",
        "sessionid",
    ];
    DROP_WORDS
        .iter()
        .any(|word| contains_whole_word(&lower, word))
}

fn mask_known_names(text: &str, known_other_names: &HashSet<String>) -> String {
    if known_other_names.is_empty() {
        return text.to_owned();
    }
    let is_name_char = |ch: char| ch.is_alphanumeric() || matches!(ch, '_' | '-');
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while !rest.is_empty() {
        if let Some(ch) = rest.chars().next()
            && !is_name_char(ch)
        {
            out.push(ch);
            rest = &rest[ch.len_utf8()..];
            continue;
        }
        let end = rest
            .find(|ch: char| !is_name_char(ch))
            .unwrap_or(rest.len());
        let token = &rest[..end];
        if token.chars().count() >= 2 && known_other_names.contains(&token.to_ascii_lowercase()) {
            out.push_str("<name>");
        } else {
            out.push_str(token);
        }
        rest = &rest[end..];
    }
    out
}

fn mask_player_verb_subject(text: &str) -> String {
    const SAFE_SUBJECTS: [&str; 18] = [
        "you", "your", "this", "that", "the", "an", "a", "no", "cannot", "unable", "failed",
        "error", "item", "area", "map", "passive", "quest", "skill",
    ];
    const PLAYER_VERBS: [&str; 22] = [
        " has joined",
        " has left",
        " has been slain",
        " was slain",
        " has been",
        " has died",
        " has invited",
        " has accepted",
        " has declined",
        " has requested",
        " has cancelled",
        " has traded",
        " is now level",
        " is a level",
        " is currently online",
        " is currently offline",
        " is not currently online",
        " is online",
        " is offline",
        " joined your",
        " left your",
        " whispered",
    ];
    let lower = text.to_ascii_lowercase();
    for verb in PLAYER_VERBS {
        if let Some(pos) = lower.find(verb) {
            let before = text[..pos].trim_end();
            let (prefix, candidate) = if let Some(rest) = before.strip_prefix('<')
                && let Some((_, after)) = rest.split_once("> ")
            {
                ("<tag> ", after.trim())
            } else {
                ("", before.trim())
            };
            if candidate.contains(char::is_whitespace) || candidate.is_empty() {
                continue;
            }
            let subject_lower = candidate.to_ascii_lowercase();
            if candidate != "<name>"
                && !SAFE_SUBJECTS.contains(&subject_lower.as_str())
                && is_character_name(candidate)
            {
                return format!("{prefix}<name>{}", &text[pos..]);
            }
        }
    }
    text.to_owned()
}

fn replace_digit_runs(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch.is_ascii_digit() {
            out.push('#');
            while let Some(&next) = chars.peek() {
                if next.is_ascii_digit() {
                    chars.next();
                } else if next == ',' {
                    let mut clone = chars.clone();
                    clone.next();
                    if clone.peek().is_some_and(char::is_ascii_digit) {
                        chars.next();
                    } else {
                        break;
                    }
                } else {
                    break;
                }
            }
        } else {
            out.push(ch);
        }
    }
    out
}

pub fn redact_unmatched_system_line_with_names(
    text: &str,
    known_other_names: &HashSet<String>,
) -> Option<String> {
    let trimmed = text.trim();
    if trimmed.is_empty()
        || is_noise_system_line(trimmed)
        || is_chat_shaped_line(trimmed)
        || is_verification_or_secret_line(trimmed)
        || is_ladder_line(trimmed)
    {
        return None;
    }
    let masked_known = mask_known_names(trimmed, known_other_names);
    let masked = mask_player_verb_subject(&masked_known);
    let redacted = replace_digit_runs(&masked);
    let truncated: String = redacted.chars().take(UNMATCHED_MAX_CHARS).collect();
    (!truncated.is_empty()).then_some(truncated)
}

pub fn redact_unmatched_system_line(text: &str) -> Option<String> {
    redact_unmatched_system_line_with_names(text, &HashSet::new())
}

fn classify_system(stamp: &Stamp, text: &str) -> ParsedLine {
    if text.is_empty() {
        return ParsedLine::Ignored;
    }
    let kind = parse_level_up(text)
        .or_else(|| parse_whois(text))
        .or_else(|| parse_death(text))
        .or_else(|| parse_presence(text))
        .or_else(|| parse_points(text))
        .or_else(|| parse_reward(text))
        .or_else(|| parse_chat_command(text));
    if let Some(kind) = kind {
        return stamp.event(kind);
    }
    let Some(redacted) = redact_unmatched_system_line(text) else {
        return ParsedLine::Ignored;
    };
    ParsedLine::UnmatchedSystem {
        ts_ms: stamp.ts_ms,
        ts: stamp.ts.clone(),
        text: redacted,
    }
}

fn is_npc_speaker(speaker: &str) -> bool {
    let length = speaker.chars().count();
    if length == 0 || length > 40 {
        return false;
    }
    if !speaker
        .chars()
        .all(|ch| ch.is_alphabetic() || matches!(ch, ' ' | '\'' | '-' | ','))
    {
        return false;
    }
    let words: Vec<&str> = speaker.split_whitespace().collect();
    match words.as_slice() {
        [] => false,
        [single] => KNOWN_SINGLE_NAME_NPCS.contains(single),
        [first, ..] => {
            first.chars().next().is_some_and(char::is_uppercase)
                && words.iter().all(|word| {
                    word.chars().next().is_some_and(char::is_uppercase)
                        || NPC_CONNECTORS.contains(word)
                })
        }
    }
}

fn parse_npc(level: Option<&str>, body: &str) -> Option<LogEventKind> {
    if matches!(level, Some("ERROR" | "WARN" | "CRIT")) {
        return None;
    }
    let (speaker, text) = body.split_once(": ")?;
    let text = text.trim();
    if text.is_empty() || !is_npc_speaker(speaker) {
        return None;
    }
    Some(LogEventKind::NpcDialogue {
        speaker: speaker.to_owned(),
        snippet: text.chars().take(SNIPPET_MAX_CHARS).collect(),
    })
}
