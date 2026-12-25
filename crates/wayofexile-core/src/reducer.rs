use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::Path;

use crate::game_data::{GameData, Stop, safe_band, xp_penalty_pct};
use crate::import::{self, ImportSource};
use crate::model::{
    ActSplit, AreaDeathSummary, AscensionTrial, CampaignBonus, CampaignBonusStatus,
    CharacterConfidence, CharacterProfile, ChatChannel, ChatCommandKind, ChatMessage, DeathCause,
    DeathEntry, ExperienceReading, HistoryAmounts, LevelSource, LevelTime, LinkedCharacter,
    LogEvent, LogEventKind, MapRun, PartyMember, ProgressState, RecentLogLine, RunState, RunStats,
    UnmatchedLine, VettingReport, VettingSignal,
};
use crate::session_owner::{
    self, CHARACTER_SELECT_AREA, FIRST_CAMPAIGN_AREA, PAST_ACT_ONE_LEVEL, ResolveInput,
    STALE_TAIL_MS, SessionOwner, area_matches, is_campaign_area_id,
};

const MAX_RECENT_LINES: usize = 60;
const MAX_CHAT_MESSAGES: usize = 200;
const MAX_CHAT_LINKS: usize = 3;
const MAX_MAP_RUNS: usize = 50;
const MAX_DEATH_LOG: usize = 200;
const RATE_WINDOW_LEVELS: usize = 3;
const MAX_REPORT_UNMATCHED: usize = 200;
const MAX_LEVEL: u8 = 100;
const BARE_CHAT_LINK_PREFIXES: [&str; 8] = [
    "pobb.in/",
    "www.pobb.in/",
    "poe.ninja/poe2/",
    "www.poe.ninja/poe2/",
    "poe2.ninja/poe2/",
    "www.poe2.ninja/poe2/",
    "wayofexile.com/characters/",
    "www.wayofexile.com/characters/",
];

pub const SIGNAL_TABLE: [(&str, &str); 16] = [
    ("session_start", "Log file opening"),
    ("patch_version", "Patch version"),
    ("area_entered", "Area generation"),
    ("scene_changed", "Scene name"),
    ("loading_screen", "Loading duration"),
    ("level_up", "Character level-up"),
    ("death", "Character slain"),
    ("player_presence", "Player joined or left the area"),
    ("passive_allocated", "Passive allocation"),
    ("points_received", "Skill or Atlas points"),
    ("reward_received", "Permanent reward"),
    ("npc_dialogue", "NPC dialogue"),
    ("chat_command", "/played, /deaths, /kills, /whois"),
    ("build_loaded", "BuildPlanner load"),
    ("filter_loaded", "Item Filter reload"),
    ("window_focus", "Window focus"),
];

pub fn signal_of(kind: &LogEventKind) -> (&'static str, Option<String>) {
    match kind {
        LogEventKind::SessionStart => ("session_start", None),
        LogEventKind::PatchVersion { version } => ("patch_version", Some(version.clone())),
        LogEventKind::AreaEntered { area_id, .. } => ("area_entered", Some(area_id.clone())),
        LogEventKind::SceneChanged { name } => ("scene_changed", Some(name.clone())),
        LogEventKind::LoadingScreen { name, .. } => ("loading_screen", Some(name.clone())),
        LogEventKind::LevelUp { level, .. } => ("level_up", Some(format!("level {level}"))),
        LogEventKind::CharacterWhois { .. } => ("chat_command", Some("whois".to_owned())),
        LogEventKind::Death { .. } => ("death", None),
        LogEventKind::PlayerPresence { joined, .. } => (
            "player_presence",
            Some(if *joined { "joined" } else { "left" }.to_owned()),
        ),
        LogEventKind::PassiveAllocated { name, .. }
        | LogEventKind::PassiveUnallocated { name, .. } => {
            ("passive_allocated", Some(name.clone()))
        }
        LogEventKind::PointsReceived { count, points } => {
            ("points_received", Some(format!("{count} {points}")))
        }
        LogEventKind::RewardReceived { bonus, .. } => ("reward_received", Some(bonus.clone())),
        LogEventKind::NpcDialogue { speaker, .. } => ("npc_dialogue", Some(speaker.clone())),
        LogEventKind::ChatCommandReply { command, .. } => {
            ("chat_command", Some(command_label(*command).to_owned()))
        }
        LogEventKind::BuildLoaded { file_name } => {
            let extension = Path::new(file_name)
                .extension()
                .and_then(|ext| ext.to_str())
                .unwrap_or("build");
            ("build_loaded", Some(format!("*.{extension}")))
        }
        LogEventKind::FilterLoaded { ok, .. } => (
            "filter_loaded",
            Some(if *ok { "ok" } else { "failed" }.to_owned()),
        ),
        LogEventKind::WindowFocus { focused, .. } => (
            "window_focus",
            Some(if *focused { "focused" } else { "unfocused" }.to_owned()),
        ),
        LogEventKind::ChatMessage { .. } => ("chat_message", None),
    }
}

fn channel_label(channel: ChatChannel) -> &'static str {
    match channel {
        ChatChannel::Party => "party",
        ChatChannel::Guild => "guild",
        ChatChannel::Whisper => "whisper",
    }
}

fn is_wayofexile_character_link(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    let rest = lower
        .strip_prefix("https://wayofexile.com/characters/")
        .or_else(|| lower.strip_prefix("https://www.wayofexile.com/characters/"));
    let Some(rest) = rest else {
        return false;
    };
    let path_only = rest.split(['?', '#']).next().unwrap_or_default();
    let slug = path_only.strip_suffix('/').unwrap_or(path_only);
    !slug.is_empty()
        && slug
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

fn extract_chat_links(text: &str) -> Vec<String> {
    let mut links = Vec::new();
    for raw in text.split_whitespace() {
        if links.len() >= MAX_CHAT_LINKS {
            break;
        }
        let cleaned = raw
            .trim_start_matches(['(', '[', '<', '"', '\''])
            .trim_end_matches(['.', ',', '!', '?', ')', '>', ']', '"', '\'']);
        let lower = cleaned.to_ascii_lowercase();
        let normalized = if let Some(rest) = cleaned
            .strip_prefix("https://")
            .or_else(|| lower.starts_with("https://").then(|| &cleaned[8..]))
        {
            format!("https://{rest}")
        } else if BARE_CHAT_LINK_PREFIXES
            .iter()
            .any(|prefix| lower.starts_with(prefix))
        {
            format!("https://{cleaned}")
        } else {
            continue;
        };
        let supported = matches!(
            import::classify_source(&normalized),
            Ok(ImportSource::PobbinUrl { .. }
                | ImportSource::PoeNinjaPobUrl { .. }
                | ImportSource::PoeNinjaCharacterUrl { .. })
        ) || is_wayofexile_character_link(&normalized);
        if supported
            && !normalized.chars().any(char::is_control)
            && !links.iter().any(|existing| existing == &normalized)
        {
            links.push(normalized);
        }
    }
    links
}

fn command_label(command: ChatCommandKind) -> &'static str {
    match command {
        ChatCommandKind::Kills => "kills",
        ChatCommandKind::Deaths => "deaths",
        ChatCommandKind::Played => "played",
        ChatCommandKind::Remaining => "remaining",
    }
}

pub fn describe(kind: &LogEventKind) -> (&'static str, String) {
    match kind {
        LogEventKind::SessionStart => ("session", "Log file opening".to_owned()),
        LogEventKind::PatchVersion { version } => ("patch", format!("Patch {version}")),
        LogEventKind::AreaEntered { level, area_id, .. } => (
            "area",
            format!("Generating level {level} area \"{area_id}\""),
        ),
        LogEventKind::SceneChanged { name } => ("scene", name.clone()),
        LogEventKind::LoadingScreen { name, secs } => {
            ("loading", format!("{name} loaded in {secs:.1}s"))
        }
        LogEventKind::BuildLoaded { file_name } => ("build", format!("Loaded build {file_name}")),
        LogEventKind::FilterLoaded { id, ok } => (
            "filter",
            format!("Filter {id} {}", if *ok { "reloaded" } else { "failed" }),
        ),
        LogEventKind::WindowFocus { focused, .. } => (
            "focus",
            if *focused {
                "Gained focus"
            } else {
                "Lost focus"
            }
            .to_owned(),
        ),
        LogEventKind::LevelUp { name, class, level } => {
            ("level", format!("{name} ({class}) is now level {level}"))
        }
        LogEventKind::CharacterWhois {
            name, class, level, ..
        } => ("whois", format!("{name} ({class}) is level {level}")),
        LogEventKind::Death { name } => ("death", format!("{name} has been slain.")),
        LogEventKind::PassiveAllocated { name, .. } => ("passive", format!("Allocated {name}")),
        LogEventKind::PassiveUnallocated { name, .. } => ("passive", format!("Unallocated {name}")),
        LogEventKind::PointsReceived { count, points } => {
            ("points", format!("Received {count} {points} Skill Points"))
        }
        LogEventKind::RewardReceived { bonus, .. } => ("reward", format!("Received {bonus}")),
        LogEventKind::ChatCommandReply { command, value } => {
            ("command", format!("{}: {value}", command_label(*command)))
        }
        LogEventKind::NpcDialogue { speaker, snippet } => ("npc", format!("{speaker}: {snippet}")),
        LogEventKind::PlayerPresence { name, joined } => (
            "party",
            format!(
                "{name} {} the area",
                if *joined { "joined" } else { "left" }
            ),
        ),
        LogEventKind::ChatMessage {
            channel, sender, ..
        } => ("chat", format!("[{}] {sender}", channel_label(*channel))),
    }
}

struct DeathRecord {
    ts_ms: i64,
    occurrence: u32,
    ts: String,
    level: Option<u8>,
    penalty_pct: u8,
    session_id: u32,
    level_epoch: u32,
    level_death: u32,
    level_active_ms: i64,
    total_active_ms_at_death: i64,
    map_seq: Option<u32>,
    area_id: Option<String>,
    area_name: Option<String>,
    area_level: Option<u8>,
    area_part: Option<String>,
    secs_in_area: u64,
}

#[derive(Default)]
struct SessionStats {
    combat_ms: i64,
    town_ms: i64,
    unfocused_ms: i64,
    levels_gained: u32,
    load_count: u32,
    load_max_secs: f64,
    load_max_area: Option<String>,
    first_kills: Option<u64>,
    latest_kills: Option<u64>,
    kills_samples: u32,
    maps_completed: u32,
    monsters_remaining: Option<u32>,
}

struct CompletedMapSummary {
    secs: u64,
    tier: u8,
    portals: u32,
    deaths: u32,
}

#[derive(Default)]
struct MapRollups {
    count: u32,
    secs_sum: u64,
    fastest_secs: Option<u64>,
    slowest_secs: Option<u64>,
    avg_tier: Option<f64>,
    total_portals: u32,
    deathless_streak: u32,
    best_deathless_streak: u32,
}

fn compute_map_rollups(maps: &[CompletedMapSummary]) -> MapRollups {
    let mut rollups = MapRollups {
        count: maps.len() as u32,
        ..MapRollups::default()
    };
    let mut tier_sum = 0_u64;
    for map in maps {
        rollups.secs_sum = rollups.secs_sum.saturating_add(map.secs);
        rollups.fastest_secs = Some(
            rollups
                .fastest_secs
                .map_or(map.secs, |best| best.min(map.secs)),
        );
        rollups.slowest_secs = Some(
            rollups
                .slowest_secs
                .map_or(map.secs, |worst| worst.max(map.secs)),
        );
        tier_sum = tier_sum.saturating_add(u64::from(map.tier));
        rollups.total_portals = rollups.total_portals.saturating_add(map.portals);
        if map.deaths == 0 {
            rollups.deathless_streak = rollups.deathless_streak.saturating_add(1);
            rollups.best_deathless_streak =
                rollups.best_deathless_streak.max(rollups.deathless_streak);
        } else {
            rollups.deathless_streak = 0;
        }
    }
    if rollups.count > 0 {
        rollups.avg_tier = Some((tier_sum as f64 / f64::from(rollups.count) * 10.0).round() / 10.0);
    }
    rollups
}

#[derive(Default)]
struct CharStats {
    league: Option<String>,
    kills: Option<u64>,
    played_text: Option<String>,
    total_active_ms: i64,
    session_count: u32,
    last_session_counted: Option<u32>,
    act_active_ms: HashMap<String, i64>,
    completed_map_summaries: Vec<CompletedMapSummary>,
    visited_map_tiers: HashSet<u8>,
}

struct LevelRecord {
    level: u8,
    active_ms: i64,
    deaths: u32,
    level_epoch: u32,
}

struct ActiveMap {
    seq: u32,
    area_id: String,
    area_name: String,
    area_level: u8,
    seed: u64,
    started_ts: String,
    active_ms: i64,
    deaths: u32,
    portals: u32,
    inside: bool,
    in_sub_area: bool,
}

fn is_map_sub_area(area_id: &str) -> bool {
    area_id.starts_with("ExpeditionSubArea_")
        || area_id.starts_with("Abyss_")
        || area_id.starts_with("Incursion")
}

fn normalize_reward_text(raw: &str) -> String {
    raw.to_ascii_lowercase()
        .replace('+', "")
        .replace(" to ", " ")
        .replace("increased ", "")
        .replace("maximum ", "")
        .replace("total ", "")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn contains_phrase(text: &str, phrase: &str) -> bool {
    let is_word = |ch: Option<char>| ch.is_some_and(char::is_alphanumeric);
    text.match_indices(phrase).any(|(start, _)| {
        let end = start + phrase.len();
        !is_word(text[..start].chars().next_back()) && !is_word(text[end..].chars().next())
    })
}

fn reward_matches_stop(bonus: &str, stop_reward: &str) -> bool {
    let norm_bonus = normalize_reward_text(bonus);
    let norm_stop = normalize_reward_text(stop_reward);
    if norm_bonus.is_empty() || norm_stop.is_empty() {
        return false;
    }
    contains_phrase(&norm_bonus, &norm_stop) || contains_phrase(&norm_stop, &norm_bonus)
}

fn choice_clauses(choice: &str) -> impl Iterator<Item = &str> {
    let stats = choice.split_once(": ").map_or(choice, |(_, stats)| stats);
    stats
        .split(", ")
        .flat_map(|part| part.split(" or "))
        .filter(|clause| !clause.is_empty())
}

fn stop_grants(stop: &Stop, bonus: &str) -> bool {
    stop.reward
        .as_deref()
        .is_some_and(|reward| reward_matches_stop(bonus, reward))
        || stop.choices.iter().any(|choice| {
            reward_matches_stop(bonus, choice)
                || choice_clauses(choice).any(|clause| reward_matches_stop(bonus, clause))
        })
}

fn map_tier(area_level: u8) -> u8 {
    area_level.saturating_sub(64).clamp(1, 16)
}

struct Machine<'a> {
    game: &'a GameData,
    target: Option<String>,
    other_players: &'a HashSet<String>,
    target_past_act_one: bool,
    entered_g1_1_past_act_one: bool,
    any_event: bool,
    patch: Option<String>,
    class: Option<String>,
    trial_since_class: bool,
    level: Option<u8>,
    level_from_log: bool,
    level_start_certain: bool,
    own_levelups: u32,
    last_own_levelup_ts: Option<i64>,
    level_changed_at: Option<i64>,
    focused: bool,
    closed: bool,
    prev_ts: Option<i64>,
    last_ts: i64,
    marker_active_ms: i64,
    level_active_ms: i64,
    session_active_ms: i64,
    area_active_ms: i64,
    area_id: Option<String>,
    area_level: Option<u8>,
    scene_name: Option<String>,
    visited: Vec<String>,
    party: Vec<PartyMember>,
    chat_messages: VecDeque<ChatMessage>,
    load_secs: f64,
    deaths: u32,
    deaths_confirmed: bool,
    marker_deaths: Option<u32>,
    level_deaths: u32,
    session_id: u32,
    level_epoch: u32,
    next_map_seq: u32,
    death_records: Vec<DeathRecord>,
    death_in_current_area: bool,
    death_counts_by_ts: HashMap<i64, u32>,
    records: Vec<LevelRecord>,
    rewards: Vec<String>,
    auto_bonuses: HashSet<String>,
    active_map: Option<ActiveMap>,
    completed_maps: VecDeque<(u32, MapRun)>,
    session_stats: SessionStats,
    char_stats: CharStats,
    passives: Vec<String>,
    attributed_passive_ops: Vec<(i64, String, bool)>,
    build_loaded: Option<String>,
    filter_id: Option<String>,
    filter_ok: Option<bool>,
    recent: VecDeque<RecentLogLine>,
}

impl<'a> Machine<'a> {
    fn new(
        game: &'a GameData,
        target: Option<String>,
        other_players: &'a HashSet<String>,
        target_past_act_one: bool,
    ) -> Self {
        Self {
            game,
            target,
            other_players,
            target_past_act_one,
            entered_g1_1_past_act_one: false,
            any_event: false,
            patch: None,
            class: None,
            trial_since_class: false,
            level: None,
            level_from_log: false,
            level_start_certain: false,
            own_levelups: 0,
            last_own_levelup_ts: None,
            level_changed_at: None,
            focused: true,
            closed: false,
            prev_ts: None,
            last_ts: 0,
            marker_active_ms: 0,
            level_active_ms: 0,
            session_active_ms: 0,
            area_active_ms: 0,
            area_id: None,
            area_level: None,
            scene_name: None,
            visited: Vec::new(),
            party: Vec::new(),
            chat_messages: VecDeque::new(),
            load_secs: 0.0,
            deaths: 0,
            deaths_confirmed: false,
            marker_deaths: None,
            level_deaths: 0,
            session_id: 0,
            level_epoch: 0,
            next_map_seq: 0,
            death_records: Vec::new(),
            death_in_current_area: false,
            death_counts_by_ts: HashMap::new(),
            records: Vec::new(),
            rewards: Vec::new(),
            auto_bonuses: HashSet::new(),
            active_map: None,
            completed_maps: VecDeque::new(),
            session_stats: SessionStats::default(),
            char_stats: CharStats::default(),
            passives: Vec::new(),
            attributed_passive_ops: Vec::new(),
            build_loaded: None,
            filter_id: None,
            filter_ok: None,
            recent: VecDeque::new(),
        }
    }

    fn is_town_or_hideout(&self, id: &str) -> bool {
        self.is_safe_or_blank_area(id)
            || id.to_ascii_lowercase().ends_with("_town")
            || id.contains("Hideout")
    }

    fn count_session(&mut self) {
        if self.char_stats.last_session_counted != Some(self.session_id) {
            self.char_stats.last_session_counted = Some(self.session_id);
            self.char_stats.session_count = self.char_stats.session_count.saturating_add(1);
        }
    }

    fn advance(&mut self, ts_ms: i64) {
        if let Some(prev) = self.prev_ts {
            let elapsed = (ts_ms - prev).max(0);
            let elapsed = if elapsed > STALE_TAIL_MS { 0 } else { elapsed };
            if self.focused {
                self.marker_active_ms += elapsed;
                self.level_active_ms += elapsed;
                self.session_active_ms += elapsed;
                self.area_active_ms += elapsed;
                self.char_stats.total_active_ms += elapsed;
                if let Some(area_id) = self.area_id.as_deref()
                    && area_id != CHARACTER_SELECT_AREA
                {
                    if self.is_town_or_hideout(area_id) {
                        self.session_stats.town_ms += elapsed;
                    } else {
                        self.session_stats.combat_ms += elapsed;
                    }
                    if let Some(part) = self.game.area_part(area_id) {
                        *self
                            .char_stats
                            .act_active_ms
                            .entry(part.name.clone())
                            .or_insert(0) += elapsed;
                    }
                }
                if let Some(map) = self.active_map.as_mut()
                    && map.inside
                {
                    map.active_ms += elapsed;
                }
            } else {
                self.session_stats.unfocused_ms += elapsed.min(STALE_TAIL_MS);
            }
        }
        self.prev_ts = Some(ts_ms);
        self.last_ts = self.last_ts.max(ts_ms);
    }

    fn push_recent(&mut self, ts: &str, kind: &str, text: String) {
        if self.recent.len() == MAX_RECENT_LINES {
            self.recent.pop_front();
        }
        self.recent.push_back(RecentLogLine {
            ts: ts.to_owned(),
            kind: kind.to_owned(),
            text,
        });
    }

    fn is_safe_or_blank_area(&self, id: &str) -> bool {
        self.game
            .area(id)
            .is_some_and(|area| area.is_town || area.is_hideout || area.level == 0)
    }

    fn reset_character_stats(&mut self) {
        self.level = None;
        self.level_from_log = false;
        self.level_start_certain = false;
        self.own_levelups = 0;
        self.last_own_levelup_ts = None;
        self.level_changed_at = None;
        self.records.clear();
        self.death_records.clear();
        self.death_counts_by_ts.clear();
        self.level_epoch = self.level_epoch.saturating_add(1);
        self.deaths = 0;
        self.deaths_confirmed = false;
        self.marker_deaths = None;
        self.level_deaths = 0;
        self.rewards.clear();
        self.auto_bonuses.clear();
        self.trial_since_class = false;
        self.active_map = None;
        self.completed_maps.clear();
        self.load_secs = 0.0;
        self.session_stats = SessionStats::default();
        self.char_stats = CharStats::default();
        self.passives.clear();
        self.attributed_passive_ops.clear();
        self.visited.clear();
        self.target_past_act_one = false;
        self.entered_g1_1_past_act_one = false;
        self.level_active_ms = self.marker_active_ms;
        if let Some(area) = self.area_id.clone()
            && !self.is_safe_or_blank_area(&area)
        {
            self.visited.push(area);
        }
    }

    fn replay_character(
        &mut self,
        target: &str,
        events: &[LogEvent],
        sessions: &[SessionOwner],
        is_view_override: bool,
        mut on_death: impl FnMut(&Self, usize, &DeathRecord),
    ) -> (HistoryAmounts, HistoryAmounts) {
        let mut unclear_history = HistoryAmounts::default();
        let mut possible_history = HistoryAmounts::default();
        let mut prev_matched = false;
        for session in sessions {
            let matched = session
                .owner
                .as_deref()
                .is_some_and(|owner| owner.eq_ignore_ascii_case(target));
            let lines = &events[session.start_idx..session.end_idx];
            if matched {
                self.apply_stretch(
                    events,
                    session,
                    prev_matched,
                    (session.unclear_start || !session.alternatives.is_empty())
                        .then_some(&mut unclear_history),
                    &mut on_death,
                );
            } else {
                if session
                    .alternatives
                    .iter()
                    .any(|n| n.eq_ignore_ascii_case(target))
                {
                    let mut alternative =
                        Machine::new(self.game, session.owner.clone(), self.other_players, false);
                    alternative.focused = self.focused;
                    alternative.apply_stretch(
                        events,
                        session,
                        false,
                        Some(&mut possible_history),
                        |_, _, _| {},
                    );
                }
                if prev_matched {
                    self.finish_active_map();
                }
                let last_area = is_view_override.then(|| {
                    (
                        self.area_id.clone(),
                        self.area_level,
                        self.scene_name.clone(),
                    )
                });
                for event in lines {
                    self.apply_process_event(event);
                }
                if let Some((area, level, scene)) = last_area {
                    self.area_id = area;
                    self.area_level = level;
                    self.scene_name = scene;
                }
            }
            prev_matched = matched;
        }
        (unclear_history, possible_history)
    }

    fn apply_stretch(
        &mut self,
        events: &[LogEvent],
        session: &SessionOwner,
        resume: bool,
        amounts: Option<&mut HistoryAmounts>,
        mut on_death: impl FnMut(&Self, usize, &DeathRecord),
    ) {
        let active = self.char_stats.total_active_ms;
        let maps = self.next_map_seq;
        let deaths = self.death_records.len();
        let areas = self.visited.len();
        let ops = self.attributed_passive_ops.len();
        self.prev_ts = session.picked_at;
        if session.picked_at.is_some() && !resume {
            let mut scene = None;
            for event in events[..session.start_idx].iter().rev() {
                match &event.kind {
                    LogEventKind::AreaEntered {
                        level,
                        area_id,
                        seed,
                    } => {
                        self.enter_area(&event.ts, *level, area_id, *seed);
                        self.scene_name = scene;
                        break;
                    }
                    LogEventKind::SessionStart => break,
                    LogEventKind::SceneChanged { name } if scene.is_none() => {
                        scene = Some(name.clone())
                    }
                    _ => {}
                }
            }
        }
        for (index, event) in events[session.start_idx..session.end_idx]
            .iter()
            .enumerate()
        {
            let before = self.death_records.len();
            self.apply(event);
            if let Some(death) = self.death_records.get(before) {
                on_death(self, session.start_idx + index, death);
            }
        }
        if let Some(until) = session.until_ms.or_else(|| {
            events
                .get(session.end_idx)
                .filter(|e| {
                    matches!(&e.kind, LogEventKind::AreaEntered { area_id, .. }
                    if matches!(area_id.as_str(), CHARACTER_SELECT_AREA | FIRST_CAMPAIGN_AREA))
                })
                .map(|e| e.ts_ms)
        }) {
            self.advance(until);
        }
        if let Some(amounts) = amounts {
            let seconds = (self.char_stats.total_active_ms - active).max(0) as u64 / 1000;
            let passives = self
                .attributed_passive_ops
                .get(ops..)
                .unwrap_or_default()
                .iter()
                .filter(|(_, id, _)| {
                    self.game
                        .passives
                        .get(id)
                        .is_none_or(|node| node.atlas_tree.is_none())
                })
                .count();
            let maps = self.next_map_seq - maps;
            let deaths = self.death_records.len().saturating_sub(deaths);
            let areas = self.visited.len().saturating_sub(areas);
            if seconds > 0 || maps > 0 || deaths > 0 || areas > 0 || passives > 0 {
                amounts.sessions += 1;
                amounts.seconds += seconds;
                amounts.maps += maps;
                amounts.deaths += deaths;
                amounts.areas += areas;
                amounts.passives += passives;
            }
        }
    }

    fn apply(&mut self, event: &LogEvent) {
        self.any_event = true;
        self.advance(event.ts_ms);
        let (recent_kind, recent_text) = describe(&event.kind);
        let mut show_recent = !matches!(
            event.kind,
            LogEventKind::SceneChanged { .. }
                | LogEventKind::WindowFocus { .. }
                | LogEventKind::LoadingScreen { .. }
        );
        match &event.kind {
            LogEventKind::SessionStart
            | LogEventKind::PatchVersion { .. }
            | LogEventKind::BuildLoaded { .. }
            | LogEventKind::FilterLoaded { .. }
            | LogEventKind::WindowFocus { .. } => self.apply_process_event(event),
            LogEventKind::AreaEntered {
                level,
                area_id,
                seed,
            } => self.enter_area(&event.ts, *level, area_id, *seed),
            LogEventKind::SceneChanged { name } => self.scene_name = Some(name.clone()),
            LogEventKind::LoadingScreen { name, secs } => {
                self.load_secs += secs;
                self.session_stats.load_count = self.session_stats.load_count.saturating_add(1);
                if *secs >= self.session_stats.load_max_secs {
                    self.session_stats.load_max_secs = *secs;
                    self.session_stats.load_max_area = Some(
                        self.game
                            .area(name)
                            .map(|area| area.name.clone())
                            .unwrap_or_else(|| name.clone()),
                    );
                }
            }
            LogEventKind::LevelUp { name, class, level } => {
                show_recent = self.level_up(event.ts_ms, name, class, *level);
                if !show_recent {
                    let member = self.party_member(name, &event.ts);
                    member.class = Some(class.clone());
                    member.level = Some(*level);
                }
            }
            LogEventKind::CharacterWhois {
                name,
                class,
                level,
                league,
                area,
            } => {
                show_recent = self.whois(event.ts_ms, name, class, *level, league, area.as_deref());
                if !show_recent
                    && let Some(member) = self
                        .party
                        .iter_mut()
                        .find(|member| member.name.eq_ignore_ascii_case(name))
                {
                    member.class = Some(class.clone());
                    member.level = Some(*level);
                    member.last_seen_ts.clone_from(&event.ts);
                }
            }
            LogEventKind::Death { name } => {
                show_recent = self.death(event.ts_ms, &event.ts, name);
                if !show_recent {
                    let member = self.party_member(name, &event.ts);
                    member.deaths = member.deaths.saturating_add(1);
                }
            }
            LogEventKind::PlayerPresence { name, joined } => {
                self.party_member(name, &event.ts).in_area = *joined;
            }
            LogEventKind::ChatMessage {
                channel,
                sender,
                guild_tag,
                text,
                outgoing,
            } => {
                show_recent = false;
                if *channel == ChatChannel::Party && !*outgoing {
                    let own = self.target.as_deref();
                    if !own.is_some_and(|o| o.eq_ignore_ascii_case(sender)) {
                        let member = self.party_member(sender, &event.ts);
                        if guild_tag.is_some() {
                            member.guild_tag.clone_from(guild_tag);
                        }
                    }
                }
                if self.chat_messages.len() == MAX_CHAT_MESSAGES {
                    self.chat_messages.pop_front();
                }
                self.chat_messages.push_back(ChatMessage {
                    ts_ms: event.ts_ms,
                    ts: event.ts.clone(),
                    channel: *channel,
                    sender: sender.clone(),
                    guild_tag: guild_tag.clone(),
                    text: text.clone(),
                    outgoing: *outgoing,
                    links: extract_chat_links(text),
                });
            }
            LogEventKind::PassiveAllocated { id, .. } => {
                self.apply_passive(event.ts_ms, id, true);
            }
            LogEventKind::PassiveUnallocated { id, .. } => {
                self.apply_passive(event.ts_ms, id, false);
            }
            LogEventKind::RewardReceived { name, bonus } => {
                show_recent = self.reward_received(name.as_deref(), bonus);
            }
            LogEventKind::PointsReceived { count, points } => {
                self.record_points_bonus(*count, points);
            }
            LogEventKind::ChatCommandReply { command, value } => match command {
                ChatCommandKind::Deaths => {
                    if let Ok(count) = value.parse::<u32>() {
                        self.deaths = count;
                        self.deaths_confirmed = true;
                        self.marker_deaths = Some(count);
                        self.count_session();
                    }
                }
                ChatCommandKind::Kills => {
                    if let Ok(kills) = value.parse::<u64>() {
                        self.char_stats.kills = Some(kills);
                        self.session_stats.first_kills.get_or_insert(kills);
                        self.session_stats.latest_kills = Some(kills);
                        self.session_stats.kills_samples =
                            self.session_stats.kills_samples.saturating_add(1);
                        self.count_session();
                    }
                }
                ChatCommandKind::Played => {
                    self.char_stats.played_text = Some(value.clone());
                    self.count_session();
                }
                ChatCommandKind::Remaining => {
                    if let Ok(remaining) = value.parse::<u32>() {
                        self.session_stats.monsters_remaining = Some(remaining);
                        self.count_session();
                    }
                }
            },
            LogEventKind::NpcDialogue { .. } => {}
        }
        if show_recent {
            self.push_recent(&event.ts, recent_kind, recent_text);
        }
    }

    fn apply_process_event(&mut self, event: &LogEvent) {
        match &event.kind {
            LogEventKind::SessionStart => self.start_session(),
            LogEventKind::PatchVersion { version } => self.patch = Some(version.clone()),
            LogEventKind::BuildLoaded { file_name } => self.build_loaded = Some(file_name.clone()),
            LogEventKind::FilterLoaded { id, ok } => {
                self.filter_id = Some(id.clone());
                self.filter_ok = Some(*ok);
            }
            LogEventKind::WindowFocus { focused, closed } => {
                self.focused = *focused;
                self.closed = *closed || (self.closed && !*focused);
            }
            _ => {}
        }
    }

    fn is_endgame_map(&self, area_id: &str, level: u8) -> bool {
        if area_id == CHARACTER_SELECT_AREA
            || self.is_safe_or_blank_area(area_id)
            || area_id.to_ascii_lowercase().ends_with("_town")
            || area_id.contains("Hideout")
        {
            return false;
        }
        if let Some(area) = self.game.area(area_id) {
            return area.is_map && !area.is_hideout;
        }
        level >= self.game.atlas_from && !is_campaign_area_id(area_id)
    }

    fn push_completed_map(&mut self, seq: u32, run: MapRun) {
        self.char_stats
            .completed_map_summaries
            .push(CompletedMapSummary {
                secs: run.secs,
                tier: run.tier,
                portals: run.portals,
                deaths: run.deaths,
            });
        if self.completed_maps.len() == MAX_MAP_RUNS {
            self.completed_maps.pop_front();
        }
        self.completed_maps.push_back((seq, run));
    }

    fn finish_active_map(&mut self) {
        let Some(map) = self.active_map.take() else {
            return;
        };
        let secs = (map.active_ms / 1000).max(0) as u64;
        let tier = map_tier(map.area_level);
        let run = MapRun {
            area_id: map.area_id,
            area_name: map.area_name,
            area_level: map.area_level,
            tier,
            started_ts: map.started_ts,
            secs,
            deaths: map.deaths,
            xp_lost: 0,
            xp_lost_pct: 0,
            portals: map.portals,
            active: false,
        };
        self.session_stats.maps_completed = self.session_stats.maps_completed.saturating_add(1);
        self.push_completed_map(map.seq, run);
    }

    fn current_area_rank(&self) -> u8 {
        self.area_id
            .as_deref()
            .and_then(|id| self.game.area_part(id))
            .map_or(0, |part| self.game.group_rank(&part.name))
    }

    fn pick_bonus_stop(&self, candidates: Vec<&Stop>, require_visited: bool) -> Option<String> {
        let rank = self.current_area_rank();
        let unclaimed: Vec<&Stop> = candidates
            .into_iter()
            .filter(|stop| {
                !self.auto_bonuses.contains(&stop.id)
                    && (rank == 0 || self.game.group_rank(&stop.group) <= rank)
            })
            .collect();
        if unclaimed.is_empty() {
            return None;
        }
        if let Some(current) = self.area_id.as_deref()
            && let Some(stop) = unclaimed.iter().find(|stop| stop.id == current)
        {
            return Some(stop.id.clone());
        }
        if rank > 0
            && let Some(stop) = self.visits().rev().find_map(|area_id| {
                unclaimed
                    .iter()
                    .find(|stop| stop.id == *area_id && self.game.group_rank(&stop.group) == rank)
            })
        {
            return Some(stop.id.clone());
        }
        if let Some(stop) = self
            .visits()
            .rev()
            .find_map(|area_id| unclaimed.iter().find(|stop| stop.id == *area_id))
        {
            return Some(stop.id.clone());
        }
        if require_visited {
            return None;
        }
        if rank > 0
            && let Some(stop) = unclaimed
                .iter()
                .find(|stop| self.game.group_rank(&stop.group) == rank)
        {
            return Some(stop.id.clone());
        }
        if unclaimed.len() == 1 {
            return Some(unclaimed[0].id.clone());
        }
        None
    }

    fn is_other_player(&self, name: &str) -> bool {
        is_other_player_name(self.other_players, name)
    }

    fn reward_received(&mut self, name: Option<&str>, bonus: &str) -> bool {
        if name.is_some_and(|who| self.is_other_player(who)) {
            return false;
        }
        let expected = self.target.as_deref();
        let ours = name.is_none_or(|who| expected.is_none_or(|own| own.eq_ignore_ascii_case(who)));
        if !ours {
            return false;
        }
        self.count_session();
        self.rewards.push(bonus.to_owned());
        let candidates: Vec<&Stop> = self
            .game
            .stops
            .iter()
            .filter(|stop| stop_grants(stop, bonus))
            .collect();
        if let Some(stop_id) = self.pick_bonus_stop(candidates, false) {
            self.auto_bonuses.insert(stop_id);
        }
        true
    }

    fn record_points_bonus(&mut self, count: u32, points: &str) {
        let lower = points.to_ascii_lowercase();
        if lower.contains("atlas") {
            if count > 0 {
                self.count_session();
            }
            return;
        }
        if count < 2 || !lower.contains("weapon set") {
            return;
        }
        let candidates: Vec<&Stop> = self
            .game
            .stops
            .iter()
            .filter(|stop| {
                stop.reward
                    .as_deref()
                    .is_some_and(|reward| reward.to_ascii_lowercase().contains("weapon set"))
            })
            .collect();
        if let Some(stop_id) = self.pick_bonus_stop(candidates, true) {
            self.auto_bonuses.insert(stop_id);
        }
    }

    fn party_member(&mut self, name: &str, ts: &str) -> &mut PartyMember {
        let index = match self
            .party
            .iter()
            .position(|member| member.name.eq_ignore_ascii_case(name))
        {
            Some(index) => index,
            None => {
                self.party.push(PartyMember {
                    name: name.to_owned(),
                    class: None,
                    level: None,
                    deaths: 0,
                    in_area: false,
                    last_seen_ts: String::new(),
                    guild_tag: None,
                });
                self.party.len() - 1
            }
        };
        let member = &mut self.party[index];
        member.last_seen_ts = ts.to_owned();
        member
    }

    fn start_session(&mut self) {
        self.death_in_current_area = false;
        if let Some(map) = self.active_map.as_mut() {
            map.inside = false;
            map.in_sub_area = false;
        }
        self.party.clear();
        self.chat_messages.clear();
        self.session_id = self.session_id.saturating_add(1);
        self.session_active_ms = 0;
        self.marker_active_ms = 0;
        self.marker_deaths = None;
        self.entered_g1_1_past_act_one = false;
        self.area_active_ms = 0;
        self.load_secs = 0.0;
        self.session_stats = SessionStats::default();
        self.focused = true;
        self.closed = false;
        self.area_id = None;
        self.area_level = None;
        self.scene_name = None;
    }

    fn apply_passive(&mut self, ts_ms: i64, id: &str, allocated: bool) {
        if allocated {
            if !self.passives.iter().any(|known| known == id) {
                self.passives.push(id.to_owned());
            }
        } else {
            self.passives.retain(|known| known != id);
        }
        self.attributed_passive_ops
            .push((ts_ms, id.to_owned(), allocated));
    }

    fn is_past_act_one(&self) -> bool {
        if self.target_past_act_one
            || self.level.is_some_and(|lvl| lvl >= PAST_ACT_ONE_LEVEL)
            || self.active_map.is_some()
            || !self.char_stats.completed_map_summaries.is_empty()
        {
            return true;
        }
        self.visited.iter().any(|area_id| {
            self.game
                .area_part(area_id)
                .is_some_and(|part| self.game.group_rank(&part.name) > 1)
        })
    }

    fn enter_area(&mut self, ts: &str, level: u8, area_id: &str, seed: u64) {
        self.death_in_current_area = false;
        if self.is_endgame_map(area_id, level) {
            self.char_stats.visited_map_tiers.insert(map_tier(level));
            if let Some(map) = self.active_map.as_mut()
                && map.area_id == area_id
                && map.seed == seed
            {
                if !map.in_sub_area {
                    map.portals = map.portals.saturating_add(1);
                }
                map.inside = true;
                map.in_sub_area = false;
            } else {
                self.finish_active_map();
                let area_name = self
                    .game
                    .area(area_id)
                    .map(|area| area.name.clone())
                    .unwrap_or_else(|| area_id.to_owned());
                let seq = self.next_map_seq;
                self.next_map_seq = self.next_map_seq.saturating_add(1);
                self.active_map = Some(ActiveMap {
                    seq,
                    area_id: area_id.to_owned(),
                    area_name,
                    area_level: level,
                    seed,
                    started_ts: ts.to_owned(),
                    active_ms: 0,
                    deaths: 0,
                    portals: 1,
                    inside: true,
                    in_sub_area: false,
                });
            }
        } else if self.active_map.as_ref().is_some_and(|map| map.inside) && is_map_sub_area(area_id)
        {
            if let Some(map) = self.active_map.as_mut() {
                map.inside = true;
                map.in_sub_area = true;
            }
        } else if area_id == CHARACTER_SELECT_AREA
            || self.is_safe_or_blank_area(area_id)
            || area_id.to_ascii_lowercase().ends_with("_town")
            || area_id.contains("Hideout")
        {
            if let Some(map) = self.active_map.as_mut() {
                map.inside = false;
                map.in_sub_area = false;
            }
        } else {
            self.finish_active_map();
        }
        self.area_id = Some(area_id.to_owned());
        self.area_level = Some(level);
        self.scene_name = None;
        self.area_active_ms = 0;
        self.session_stats.monsters_remaining = None;
        if self.game.trial_stops().any(|stop| stop.id == area_id) {
            self.trial_since_class = true;
        }
        for member in &mut self.party {
            member.in_area = false;
        }
        if area_id == FIRST_CAMPAIGN_AREA && self.is_past_act_one() {
            self.entered_g1_1_past_act_one = true;
        }
        if area_id == CHARACTER_SELECT_AREA {
            self.party.clear();
            self.entered_g1_1_past_act_one = false;
            self.marker_active_ms = 0;
            self.marker_deaths = None;
        }
        if !self.is_safe_or_blank_area(area_id) && area_id != CHARACTER_SELECT_AREA {
            push_unique(&mut self.visited, area_id.to_owned());
        }
        if area_id != CHARACTER_SELECT_AREA && !matches!(area_id, "NULL" | "G_login") {
            self.count_session();
        }
    }

    fn visits(&self) -> impl DoubleEndedIterator<Item = &String> {
        self.visited.iter()
    }

    fn level_up(&mut self, ts_ms: i64, name: &str, class: &str, level: u8) -> bool {
        if self.is_other_player(name) {
            return false;
        }
        let Some(target) = self.target.as_deref() else {
            return false;
        };
        if !target.eq_ignore_ascii_case(name) {
            return false;
        }
        let clamped = level.clamp(1, MAX_LEVEL);
        if self.entered_g1_1_past_act_one || self.level.is_some_and(|known| clamped < known) {
            self.reset_character_stats();
        }
        self.class = Some(class.to_owned());
        self.trial_since_class = false;
        let finished = clamped.saturating_sub(1);
        let elapsed = if self.level_start_certain && self.level == Some(finished) {
            Some(self.level_active_ms)
        } else if clamped == 2 && self.own_levelups == 0 {
            Some(self.marker_active_ms)
        } else {
            None
        };
        let already_recorded = self
            .records
            .last()
            .is_some_and(|record| record.level == finished);
        if let (Some(active_ms), true, false) = (elapsed, finished >= 1, already_recorded) {
            self.records.push(LevelRecord {
                level: finished,
                active_ms,
                deaths: self.level_deaths,
                level_epoch: self.level_epoch,
            });
        }
        if clamped > 1 {
            for record in &mut self.death_records {
                if record.level.is_none()
                    && record.level_epoch == self.level_epoch
                    && record.session_id == self.session_id
                {
                    record.level = Some(clamped - 1);
                }
            }
        }
        if clamped <= 2 && self.own_levelups == 0 {
            self.deaths_confirmed = true;
        }
        self.level = Some(clamped);
        self.level_from_log = true;
        self.level_start_certain = true;
        self.level_changed_at = Some(ts_ms);
        self.level_active_ms = 0;
        self.level_deaths = 0;
        self.level_epoch = self.level_epoch.saturating_add(1);
        self.own_levelups += 1;
        self.session_stats.levels_gained = self.session_stats.levels_gained.saturating_add(1);
        self.count_session();
        self.last_own_levelup_ts = Some(ts_ms);
        true
    }

    fn matches_current_area(&self, area: Option<&str>) -> bool {
        area_matches(
            self.game,
            self.area_id.as_deref(),
            self.scene_name.as_deref(),
            area,
        )
    }

    fn whois(
        &mut self,
        ts_ms: i64,
        name: &str,
        class: &str,
        level: u8,
        league: &str,
        area: Option<&str>,
    ) -> bool {
        if self.is_other_player(name) {
            return false;
        }
        let Some(target) = self.target.as_deref() else {
            return false;
        };
        if !target.eq_ignore_ascii_case(name) || !self.matches_current_area(area) {
            return false;
        }
        let clamped = level.clamp(1, MAX_LEVEL);
        let prev_level = self.level;
        let same_level = prev_level == Some(clamped);
        if same_level || prev_level.is_none() {
            for record in &mut self.death_records {
                if record.level.is_none()
                    && record.level_epoch == self.level_epoch
                    && record.session_id == self.session_id
                {
                    record.level = Some(clamped);
                }
            }
        }
        self.class = Some(class.to_owned());
        self.char_stats.league = Some(league.to_owned());
        self.count_session();
        self.trial_since_class = false;
        self.level = Some(clamped);
        self.level_from_log = true;
        if !same_level {
            if prev_level.is_some() {
                self.level_changed_at = Some(ts_ms);
                self.level_epoch = self.level_epoch.saturating_add(1);
                self.level_deaths = 0;
            }
            self.level_start_certain = false;
            self.level_active_ms = 0;
        }
        if clamped == 1 {
            self.deaths_confirmed = true;
        }
        self.last_own_levelup_ts = Some(ts_ms);
        true
    }

    fn death(&mut self, ts_ms: i64, ts: &str, name: &str) -> bool {
        if self.is_other_player(name) {
            return false;
        }
        let Some(target) = self.target.as_deref() else {
            return false;
        };
        if !target.eq_ignore_ascii_case(name) {
            return false;
        }
        self.deaths += 1;
        self.level_deaths += 1;
        if let Some(count) = self.marker_deaths.as_mut() {
            *count += 1;
        }
        let map_seq = if let Some(map) = self.active_map.as_mut()
            && map.inside
        {
            map.deaths = map.deaths.saturating_add(1);
            Some(map.seq)
        } else {
            None
        };
        let penalty_pct = self
            .game
            .death_xp_penalty_pct(self.area_id.as_deref(), self.area_level);
        let area_name = self
            .area_id
            .as_deref()
            .and_then(|id| self.game.area(id).map(|area| area.name.clone()))
            .or_else(|| self.scene_name.clone())
            .or_else(|| self.area_id.clone());
        let area_part = self
            .area_id
            .as_deref()
            .and_then(|id| self.game.area_part(id).map(|part| part.name.clone()));
        let total_active_ms_at_death = self.char_stats.total_active_ms;
        let occurrence = {
            let slot = self.death_counts_by_ts.entry(ts_ms).or_insert(0);
            let occ = *slot;
            *slot = slot.saturating_add(1);
            occ
        };
        self.count_session();
        self.death_in_current_area = true;
        self.death_records.push(DeathRecord {
            ts_ms,
            occurrence,
            ts: ts.to_owned(),
            level: self.level,
            penalty_pct,
            session_id: self.session_id,
            level_epoch: self.level_epoch,
            level_death: self.level_deaths,
            level_active_ms: self.level_active_ms,
            total_active_ms_at_death,
            map_seq,
            area_id: self.area_id.clone(),
            area_name,
            area_level: self.area_level,
            area_part,
            secs_in_area: (self.area_active_ms / 1000).max(0) as u64,
        });
        true
    }

    fn live_tail_ms(&self, now_ms: i64) -> i64 {
        let gap = now_ms - self.last_ts;
        if self.focused && self.any_event && gap > 0 && gap <= STALE_TAIL_MS {
            gap
        } else {
            0
        }
    }
}

fn resolved_death_loss(
    game: &GameData,
    record: &DeathRecord,
    effective_level: Option<u8>,
) -> (u64, u32) {
    if record.penalty_pct == 0 || effective_level == Some(MAX_LEVEL) {
        (0, 0)
    } else if let Some(lvl) = effective_level {
        (
            game.death_xp_loss(lvl, record.penalty_pct),
            u32::from(record.penalty_pct),
        )
    } else {
        (0, u32::from(record.penalty_pct))
    }
}

fn rate_from_records(game: &GameData, records: &[LevelRecord]) -> u64 {
    let window: Vec<&LevelRecord> = records
        .iter()
        .rev()
        .filter(|record| record.active_ms > 0)
        .take(RATE_WINDOW_LEVELS)
        .collect();
    let total_xp: u64 = window
        .iter()
        .map(|record| game.xp_to_next(record.level))
        .sum();
    let total_ms: i64 = window.iter().map(|record| record.active_ms).sum();
    if total_ms <= 0 {
        return 0;
    }
    (total_xp as f64 * 3_600_000.0 / total_ms as f64).round() as u64
}

const LOG_SECOND_MS: i64 = 1_000;

impl DeathRecord {
    fn effective_level(&self, current_epoch: u32, manual: Option<u8>) -> Option<u8> {
        manual
            .filter(|_| self.level_epoch == current_epoch)
            .or(self.level)
    }

    fn after_reading(&self, reading: &ExperienceReading) -> bool {
        if (self.level_active_ms - reading.active_ms).abs() < LOG_SECOND_MS {
            self.level_death > reading.level_deaths
        } else {
            self.level_active_ms > reading.active_ms
        }
    }
}

struct Experience {
    reading: Option<ExperienceReading>,
    rate: Option<u64>,
    measured: bool,
    projected: Option<u64>,
    needed: Option<u64>,
    ttl: Option<u64>,
    risk: u64,
    losses: BTreeMap<String, (u64, u32)>,
}

fn experience(
    machine: &Machine<'_>,
    progress: &ProgressState,
    level: Option<u8>,
    manual: Option<u8>,
    active_ms: i64,
    penalty: u8,
) -> Experience {
    let game = machine.game;
    let needed = level.map(|lvl| game.xp_to_next(lvl));
    let limit = needed.unwrap_or_default() as f64;
    let readings = machine
        .target
        .as_ref()
        .and_then(|key| progress.experience.get(key))
        .map(Vec::as_slice)
        .unwrap_or_default();
    let valid = |r: &&ExperienceReading| {
        Some(r.level) == level
            && limit > 0.0
            && machine.level_changed_at.is_none_or(|ts| r.ts_ms >= ts)
            && (0.0..=99.9).contains(&r.percent)
    };
    let last = readings.iter().rev().find(valid);
    let deaths = || {
        machine
            .death_records
            .iter()
            .filter(|d| d.level_epoch == machine.level_epoch)
    };
    let loss = |d: &DeathRecord| {
        resolved_death_loss(game, d, d.effective_level(machine.level_epoch, manual)).0 as f64
    };
    let amount = |r: &ExperienceReading| limit * r.percent / 100.0;
    let estimate = rate_from_records(game, &machine.records);
    let level_up = level
        .filter(|_| machine.level_start_certain && manual.is_none() && limit > 0.0)
        .map(|level| ExperienceReading {
            level,
            percent: 0.0,
            ts_ms: machine.level_changed_at.unwrap_or_default(),
            active_ms: 0,
            level_deaths: 0,
        });
    let measured = last.and_then(|end| {
        let start = readings
            .iter()
            .rev()
            .filter(valid)
            .chain(level_up.as_ref())
            .find(|r| end.active_ms.saturating_sub(r.active_ms) >= 10 * 60_000)?;
        let duration = end.active_ms.saturating_sub(start.active_ms);
        let mut gain = amount(end) - amount(start);
        let mut after_floor = f64::INFINITY;
        let mut remaining = amount(end);
        for death in deaths()
            .rev()
            .filter(|d| d.after_reading(start) && !d.after_reading(end))
        {
            let since = end.active_ms - death.level_active_ms;
            if since > 0 {
                after_floor = after_floor.min(remaining / since as f64);
            } else if remaining <= 0.0 {
                after_floor = 0.0;
            }
            let lost = loss(death);
            gain += lost;
            remaining += lost;
        }
        let rate = (gain / duration as f64).min(after_floor);
        let hourly = (rate * 3_600_000.0).round() as u64;
        (hourly > 0 && hourly.saturating_mul(10) >= estimate).then_some(hourly)
    });
    let rate = measured.or((estimate > 0).then_some(estimate));
    let mut losses = BTreeMap::new();
    let projected = if last.is_some()
        || machine.level_start_certain
            && manual.is_none()
            && (rate.is_some() || active_ms == 0)
            && needed.is_some()
    {
        let mut xp = 0.0;
        let mut prev = 0;
        let mut anchored = false;
        let mut anchors = readings.iter().filter(valid).peekable();
        let per_ms = rate.unwrap_or_default() as f64 / 3_600_000.0;
        for death in deaths() {
            while let Some(r) = anchors.next_if(|r| death.after_reading(r)) {
                anchored = true;
                xp = amount(r);
                prev = r.active_ms.min(active_ms);
            }
            let at = death.level_active_ms.clamp(prev, active_ms);
            let available = (xp + (at - prev) as f64 * per_ms).min(limit);
            let penalty = loss(death);
            if anchored && penalty > 0.0 {
                let lost = available.min(penalty);
                losses.insert(
                    death_key(death.ts_ms, death.occurrence),
                    (lost.round() as u64, (100.0 * lost / limit).round() as u32),
                );
            }
            xp = (available - penalty).max(0.0);
            prev = at;
        }
        if let Some(r) = anchors.last() {
            xp = amount(r);
            prev = r.active_ms.min(active_ms);
        }
        Some((xp + (active_ms - prev) as f64 * per_ms).min(limit).round() as u64)
    } else {
        None
    };
    let ttl = match (rate, needed, projected) {
        (Some(rate), Some(needed), Some(have)) if rate > 0 && needed > have => {
            Some((needed - have) * 3600 / rate)
        }
        _ => None,
    };
    let risk = level
        .map_or(0, |lvl| game.death_xp_loss(lvl, penalty))
        .min(projected.unwrap_or(u64::MAX));
    Experience {
        losses,
        reading: last.cloned(),
        rate,
        measured: measured.is_some(),
        projected,
        needed,
        ttl,
        risk,
    }
}

fn manual_override_active(machine: &Machine<'_>, progress: &ProgressState) -> Option<u8> {
    let (level, stamp) = if let Some(name) = machine.target.as_ref()
        && progress
            .pinned_character
            .as_deref()
            .is_none_or(|pin| !pin.eq_ignore_ascii_case(name))
    {
        let profile = progress.characters.get(name)?;
        (profile.manual_level_override?, profile.manual_level_set_ms)
    } else {
        (
            progress.manual_level_override?,
            progress.manual_level_set_ms,
        )
    };
    let active = match stamp {
        Some(set_ms) => machine.last_own_levelup_ts.is_none_or(|ts| ts <= set_ms),
        None => !machine.level_from_log,
    };
    active.then_some(level.clamp(1, MAX_LEVEL))
}

pub fn death_key(ts_ms: i64, occurrence: u32) -> String {
    if occurrence == 0 {
        ts_ms.to_string()
    } else {
        format!("{ts_ms}#{occurrence}")
    }
}

pub struct ReduceOutput {
    pub run: RunState,
    pub attributed_passive_ops: Vec<(i64, String, bool)>,
    pub own_death_keys: HashSet<String>,
}

pub fn other_player_names(events: &[LogEvent]) -> HashSet<String> {
    let mut names = HashSet::new();
    for event in events {
        if let LogEventKind::PlayerPresence { name, .. } = &event.kind {
            names.insert(name.to_ascii_lowercase());
        }
    }
    names
}

pub fn is_other_player_name(other_players: &HashSet<String>, name: &str) -> bool {
    other_players.contains(&name.to_ascii_lowercase())
}

pub fn is_hidden_character(progress: &ProgressState, name: &str) -> bool {
    progress
        .hidden_characters
        .iter()
        .any(|hidden| hidden.eq_ignore_ascii_case(name))
}

fn profile_past_act_one_ci(game: &GameData, progress: &ProgressState, name: &str) -> bool {
    if let Some((_, profile)) = progress
        .characters
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(name))
    {
        if profile
            .manual_level_override
            .or(profile
                .level
                .filter(|_| profile.detected_in_journal_ms.is_none()))
            .is_some_and(|lvl| lvl >= PAST_ACT_ONE_LEVEL)
        {
            return true;
        }
        if profile.detected_in_journal_ms.is_none()
            && let Some(area_name) = profile.area_name.as_deref()
            && game.stops.iter().any(|stop| {
                stop.name.eq_ignore_ascii_case(area_name) && game.group_rank(&stop.group) > 1
            })
        {
            return true;
        }
    }
    progress
        .linked_characters
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(name))
        .is_some_and(|(_, linked)| linked.level >= PAST_ACT_ONE_LEVEL)
}

pub fn last_visible_profile<'a>(
    progress: &'a ProgressState,
    other_players: &HashSet<String>,
) -> Option<&'a str> {
    progress
        .characters
        .values()
        .filter(|profile| {
            !is_hidden_character(progress, &profile.name)
                && !is_other_player_name(other_players, &profile.name)
        })
        .max_by(|left, right| {
            left.last_seen_ms
                .cmp(&right.last_seen_ms)
                .then_with(|| left.name.cmp(&right.name))
        })
        .map(|profile| profile.name.as_str())
}

pub fn resolve_sessions_for_progress(
    events: &[LogEvent],
    other_players: &HashSet<String>,
    game: &GameData,
    progress: &ProgressState,
) -> Vec<SessionOwner> {
    let mut initial_known = Vec::new();
    let mut levels = HashMap::new();
    let hidden: HashSet<String> = progress
        .hidden_characters
        .iter()
        .map(|n| n.to_ascii_lowercase())
        .collect();
    for (name, profile) in &progress.characters {
        if is_other_player_name(other_players, name) {
            continue;
        }
        let key = name.to_ascii_lowercase();
        if progress
            .choices_from_gate
            .as_ref()
            .is_some_and(|gate| gate.name == *name)
            || profile
                .detected_in_journal_ms
                .is_some_and(|at| events.first().is_some_and(|first| first.ts_ms <= at))
                && (!profile.has_saved_choices()
                    || progress
                        .character_picks
                        .iter()
                        .any(|p| p.name.eq_ignore_ascii_case(name)))
        {
            continue;
        }
        if profile.has_saved_choices()
            || progress.claimed_bonuses.contains_key(name)
            || progress.manual_passive_nodes.contains_key(name)
        {
            initial_known.push(name.clone());
        }
        if let Some(level) = profile.level {
            levels.insert(key, level);
        }
    }
    for name in progress
        .linked_characters
        .keys()
        .chain(progress.picked_characters.iter().filter(|n| {
            !progress
                .character_picks
                .iter()
                .any(|p| p.name.eq_ignore_ascii_case(n))
        }))
    {
        if !is_other_player_name(other_players, name) {
            initial_known.push(name.clone());
        }
    }
    initial_known.retain(|n| n != "_default" && !hidden.contains(&n.to_ascii_lowercase()));
    initial_known.sort_by_key(|n| {
        (
            progress.characters.get(n).map_or(0, |p| p.last_seen_ms),
            n.clone(),
        )
    });
    initial_known.dedup();
    let linked_leagues: HashMap<String, String> = progress
        .linked_characters
        .iter()
        .filter_map(|(name, c)| {
            let key = name.to_ascii_lowercase();
            if c.level > 0 {
                levels.entry(key.clone()).or_insert(c.level);
            }
            (!c.league.trim().is_empty()).then(|| (key, c.league.clone()))
        })
        .collect();
    session_owner::resolve_sessions(ResolveInput {
        events,
        game,
        presence_names: other_players,
        picks: &progress.character_picks,
        initial_known: &initial_known,
        linked_leagues: &linked_leagues,
        levels: &levels,
        hidden: &hidden,
    })
}

pub fn reduce_full(
    events: &[LogEvent],
    game: &GameData,
    progress: &ProgressState,
    now_ms: i64,
) -> ReduceOutput {
    let other_players = other_player_names(events);
    reduce_full_with_others(events, &other_players, game, progress, now_ms)
}

struct AtlasProgress {
    counts: BTreeMap<String, u32>,
    key: String,
    unclear: BTreeMap<String, u32>,
}

fn atlas_for_character(
    events: &[LogEvent],
    sessions: &[SessionOwner],
    game: &GameData,
    target: Option<&str>,
    league: Option<&str>,
) -> AtlasProgress {
    let mut held = HashMap::new();
    let mut counts = BTreeMap::<String, u32>::new();
    let mut points = BTreeMap::<String, u32>::new();
    let mut key = league.unwrap_or("unknown").to_lowercase();
    let mut separate = HashSet::new();
    let own = |s: &SessionOwner| {
        s.owner
            .as_deref()
            .zip(target)
            .is_some_and(|(n, t)| n.eq_ignore_ascii_case(t))
    };
    let mut other_nodes = HashMap::new();
    let mut since = 0;
    if league.is_none()
        && let Some(first) = sessions.iter().find(|s| own(s))
        && events[first.start_idx..first.end_idx].iter().any(|e| matches!(&e.kind, LogEventKind::AreaEntered { area_id, .. } if area_id == FIRST_CAMPAIGN_AREA))
    {
        since = first.start_idx;
        key = format!("unknown:{}", first.start_ts_ms);
    }
    for session in sessions {
        if session.start_idx < since || session.owner.is_none() {
            continue;
        }
        let lines = &events[session.start_idx..session.end_idx];
        if league.is_none() && !own(session) {
            for event in lines {
                match &event.kind {
                    LogEventKind::PassiveAllocated { id, .. } => {
                        if let Some(node) = game.passives.get(id)
                            && node.notable
                            && let Some(tree) = &node.atlas_tree
                        {
                            other_nodes.insert(id, tree);
                        }
                    }
                    LogEventKind::PassiveUnallocated { id, .. } => {
                        other_nodes.remove(id);
                    }
                    _ => {}
                }
            }
        }
        match (league, session.league.as_deref()) {
            (Some(a), Some(b)) if a.eq_ignore_ascii_case(b) => {}
            (None, None) => {}
            _ => continue,
        }
        let owner = session.owner.as_deref().unwrap_or_default();
        if separate.contains(owner) {
            continue;
        }
        let mut refunded = HashSet::new();
        let duplicate = lines.iter().any(|event| match &event.kind {
            LogEventKind::PassiveUnallocated { id, .. } => {
                refunded.insert(id.as_str());
                false
            }
            LogEventKind::PassiveAllocated { id, .. } => {
                !refunded.contains(id.as_str())
                    && held
                        .get(id.as_str())
                        .is_some_and(|previous| *previous != owner)
            }
            _ => false,
        });
        if duplicate {
            if !own(session) {
                separate.insert(owner);
                continue;
            }
            held.clear();
            counts.clear();
            points.clear();
            key = format!("{key}:{}", session.start_ts_ms);
            if league.is_none() {
                separate.extend(
                    sessions
                        .iter()
                        .take_while(|s| s.start_idx < session.start_idx)
                        .filter(|s| !own(s))
                        .filter_map(|s| s.owner.as_deref()),
                );
            }
        }
        for event in lines {
            match &event.kind {
                LogEventKind::PassiveAllocated { id, .. }
                | LogEventKind::PassiveUnallocated { id, .. } => {
                    let Some(node) = game.passives.get(id) else {
                        continue;
                    };
                    let Some(tree) = &node.atlas_tree else {
                        continue;
                    };
                    let count = counts.entry(tree.clone()).or_default();
                    if matches!(event.kind, LogEventKind::PassiveAllocated { .. }) {
                        if held.insert(id.as_str(), owner).is_none() && node.notable {
                            *count += 1;
                        }
                    } else if held.remove(id.as_str()).is_some() && node.notable {
                        *count = count.saturating_sub(1);
                    }
                }
                LogEventKind::PointsReceived {
                    count,
                    points: text,
                } => {
                    let lower = text.to_ascii_lowercase();
                    if lower.contains("atlas") {
                        *points
                            .entry(atlas_tree_id_for_points(&lower).to_owned())
                            .or_default() += *count;
                    }
                }
                _ => {}
            }
        }
    }
    for (tree, value) in points {
        counts.entry(tree).or_insert(value);
    }
    let counts = game
        .atlas
        .iter()
        .filter_map(|t| {
            let n = counts
                .get(&t.id)
                .copied()
                .unwrap_or_default()
                .min(t.notables);
            (n > 0).then(|| (t.id.clone(), n))
        })
        .collect();
    let mut unclear = BTreeMap::new();
    for tree in other_nodes.into_values() {
        *unclear.entry(tree.clone()).or_default() += 1;
    }
    AtlasProgress {
        counts,
        key,
        unclear,
    }
}

pub fn reduce_full_with_others(
    events: &[LogEvent],
    other_players: &HashSet<String>,
    game: &GameData,
    progress: &ProgressState,
    now_ms: i64,
) -> ReduceOutput {
    let sessions = resolve_sessions_for_progress(events, other_players, game, progress);
    reduce_full_with_sessions(events, other_players, &sessions, game, progress, now_ms)
}

pub(crate) fn record_experience_losses(
    events: &[LogEvent],
    added: usize,
    other_players: &HashSet<String>,
    sessions: &[SessionOwner],
    game: &GameData,
    progress: &mut ProgressState,
) -> bool {
    let first = events.len().saturating_sub(added);
    let mut changed = false;
    let mut replayed = HashSet::new();
    for event in &events[first..] {
        let LogEventKind::Death { name } = &event.kind else {
            continue;
        };
        if !progress.experience.contains_key(name)
            || !replayed.insert(name)
            || is_hidden_character(progress, name)
            || is_other_player_name(other_players, name)
        {
            continue;
        }
        let mut machine = Machine::new(
            game,
            Some(name.clone()),
            other_players,
            profile_past_act_one_ci(game, progress, name),
        );
        machine.replay_character(name, events, sessions, false, |current, idx, death| {
            if idx < first || manual_override_active(current, progress).is_some() {
                return;
            }
            let key = death_key(death.ts_ms, death.occurrence);
            let xp = experience(
                current,
                progress,
                current.level,
                None,
                current.level_active_ms,
                death.penalty_pct,
            );
            if let Some(&loss) = xp.losses.get(&key) {
                progress
                    .experience_losses
                    .entry(name.clone())
                    .or_default()
                    .entry(key)
                    .or_insert_with(|| {
                        changed = true;
                        loss
                    });
            }
        });
    }
    changed
}

pub fn reduce_full_with_sessions(
    events: &[LogEvent],
    other_players: &HashSet<String>,
    sessions: &[SessionOwner],
    game: &GameData,
    progress: &ProgressState,
    now_ms: i64,
) -> ReduceOutput {
    let latest_session = sessions.last();
    let latest_session_ts_ms = latest_session.map_or(0, |s| {
        if s.has_explicit_start {
            s.start_ts_ms
        } else {
            0
        }
    });

    let (target_char, confidence, is_view_override) = if progress.waiting_for_character {
        (None, CharacterConfidence::None, false)
    } else if let Some(latest) = latest_session {
        if let Some(ref override_name) = latest.view_override {
            if is_other_player_name(other_players, override_name)
                || is_hidden_character(progress, override_name)
            {
                (None, CharacterConfidence::None, false)
            } else {
                (
                    Some(override_name.clone()),
                    CharacterConfidence::Assumed,
                    true,
                )
            }
        } else if let Some(ref owner) = latest.owner {
            if is_other_player_name(other_players, owner) || is_hidden_character(progress, owner) {
                (None, CharacterConfidence::None, false)
            } else {
                (Some(owner.clone()), latest.confidence, false)
            }
        } else {
            (None, CharacterConfidence::None, false)
        }
    } else if let Some(last) = progress
        .character_picks
        .iter()
        .rev()
        .map(|p| p.name.as_str())
        .find(|n| !is_hidden_character(progress, n) && !is_other_player_name(other_players, n))
        .or_else(|| last_visible_profile(progress, other_players))
    {
        (Some(last.to_owned()), CharacterConfidence::Assumed, false)
    } else {
        (None, CharacterConfidence::None, false)
    };
    let target_past_act_one = target_char
        .as_deref()
        .is_some_and(|name| profile_past_act_one_ci(game, progress, name));
    let mut machine = Machine::new(
        game,
        target_char.clone(),
        other_players,
        target_past_act_one,
    );

    let (mut unclear_history, possible_history) = if let Some(ref target) = target_char {
        machine.replay_character(target, events, sessions, is_view_override, |_, _, _| {})
    } else if let Some(latest) = latest_session {
        for event in &events[..latest.start_idx] {
            machine.apply_process_event(event);
        }
        for event in &events[latest.start_idx..latest.end_idx] {
            if matches!(
                event.kind,
                LogEventKind::SessionStart
                    | LogEventKind::PatchVersion { .. }
                    | LogEventKind::AreaEntered { .. }
                    | LogEventKind::SceneChanged { .. }
                    | LogEventKind::LoadingScreen { .. }
                    | LogEventKind::WindowFocus { .. }
                    | LogEventKind::BuildLoaded { .. }
                    | LogEventKind::FilterLoaded { .. }
                    | LogEventKind::ChatCommandReply {
                        command: ChatCommandKind::Remaining,
                        ..
                    }
            ) {
                machine.apply(event);
            }
        }
        machine.class = None;
        machine.level = None;
        Default::default()
    } else {
        Default::default()
    };

    let attributed_passive_ops = std::mem::take(&mut machine.attributed_passive_ops);

    let manual = if target_char.is_some() || progress.pinned_character.is_none() {
        manual_override_active(&machine, progress)
    } else {
        None
    };
    let level = manual.or(machine.level);
    let level_source = if manual.is_some() {
        LevelSource::Manual
    } else if machine.level_from_log && machine.level.is_some() {
        LevelSource::Log
    } else {
        LevelSource::Unknown
    };

    let tail_ms = if is_view_override {
        0
    } else {
        machine.live_tail_ms(now_ms)
    };
    if latest_session.is_some_and(|s| s.unclear_start || !s.alternatives.is_empty()) {
        unclear_history.seconds += (tail_ms / 1000) as u64;
    }
    let elapsed_in_level_ms = if manual.is_some() {
        None
    } else if machine.level_start_certain {
        Some(machine.level_active_ms + tail_ms)
    } else {
        None
    };

    let death_xp_penalty_pct = if level == Some(MAX_LEVEL) {
        0
    } else {
        game.death_xp_penalty_pct(machine.area_id.as_deref(), machine.area_level)
    };

    let xp_active_ms = machine.level_active_ms + tail_ms;
    let xp = experience(
        &machine,
        progress,
        level,
        manual,
        xp_active_ms,
        death_xp_penalty_pct,
    );
    let mut xp_lost_total: u64 = 0;
    let mut xp_lost_pct_total: u32 = 0;
    let mut xp_lost_session: u64 = 0;
    let mut xp_lost_pct_session: u32 = 0;
    let mut epoch_losses: HashMap<u32, (u64, u32)> = HashMap::new();
    let mut map_losses: HashMap<u32, (u64, u32)> = HashMap::new();
    let mut area_deaths: HashMap<String, (u32, u64)> = HashMap::new();
    let mut part_deaths: HashMap<String, u32> = HashMap::new();
    let mut death_log_all: Vec<DeathEntry> = Vec::new();
    let mut own_death_keys: HashSet<String> = HashSet::new();
    let mut prev_own_death_ms: Option<i64> = None;
    let saved_losses = machine
        .target
        .as_ref()
        .and_then(|name| progress.experience_losses.get(name));
    for record in &machine.death_records {
        let key = death_key(record.ts_ms, record.occurrence);
        let death_level = record.effective_level(machine.level_epoch, manual);
        let (lost, pct) = saved_losses
            .filter(|_| death_level == record.level)
            .and_then(|losses| losses.get(&key))
            .or_else(|| xp.losses.get(&key))
            .copied()
            .unwrap_or_else(|| resolved_death_loss(game, record, death_level));
        own_death_keys.insert(key);
        let secs_since_prev_death = prev_own_death_ms
            .map(|prev| (record.total_active_ms_at_death - prev).max(0) as u64 / 1000);
        prev_own_death_ms = Some(record.total_active_ms_at_death);
        death_log_all.push(DeathEntry {
            ts_ms: record.ts_ms,
            occurrence: record.occurrence,
            ts: record.ts.clone(),
            level: death_level,
            area_id: record.area_id.clone(),
            area_name: record.area_name.clone(),
            area_level: record.area_level,
            secs_in_area: record.secs_in_area,
            secs_since_prev_death,
            xp_lost: lost,
            xp_lost_pct: pct,
            cause: None,
        });
        xp_lost_total = xp_lost_total.saturating_add(lost);
        xp_lost_pct_total = xp_lost_pct_total.saturating_add(pct);
        if record.session_id == machine.session_id {
            xp_lost_session = xp_lost_session.saturating_add(lost);
            xp_lost_pct_session = xp_lost_pct_session.saturating_add(pct);
        }
        let epoch_entry = epoch_losses.entry(record.level_epoch).or_insert((0, 0));
        epoch_entry.0 = epoch_entry.0.saturating_add(lost);
        epoch_entry.1 = epoch_entry.1.saturating_add(pct);
        if let Some(seq) = record.map_seq {
            let map_entry = map_losses.entry(seq).or_insert((0, 0));
            map_entry.0 = map_entry.0.saturating_add(lost);
            map_entry.1 = map_entry.1.saturating_add(pct);
        }
        if let Some(area_name) = record.area_name.as_ref() {
            let area_entry = area_deaths.entry(area_name.clone()).or_insert((0, 0));
            area_entry.0 = area_entry.0.saturating_add(1);
            area_entry.1 = area_entry.1.saturating_add(lost);
        }
        if let Some(part_name) = record.area_part.as_ref() {
            *part_deaths.entry(part_name.clone()).or_insert(0) += 1;
        }
    }
    death_log_all.reverse();
    death_log_all.truncate(MAX_DEATH_LOG);

    let (xp_lost_level, xp_lost_pct_level) = epoch_losses
        .get(&machine.level_epoch)
        .copied()
        .unwrap_or((0, 0));
    let in_town = machine
        .area_id
        .as_deref()
        .is_some_and(|id| game.is_safe_area(id) || id.to_ascii_lowercase().ends_with("_town"));
    let xp_penalty = match (level, machine.area_level, in_town) {
        (Some(lvl), Some(area_level), false) => Some(xp_penalty_pct(lvl, area_level)),
        _ => None,
    };
    let (safe_min, safe_max) = match level {
        Some(lvl) => {
            let (min, max) = safe_band(lvl);
            (Some(min), Some(max))
        }
        None => (None, None),
    };

    let mut level_times: Vec<LevelTime> = machine
        .records
        .iter()
        .map(|record| {
            let (xp_lost, xp_lost_pct) = epoch_losses
                .get(&record.level_epoch)
                .copied()
                .unwrap_or((0, 0));
            LevelTime {
                level: record.level,
                secs: (record.active_ms / 1000).max(0) as u64,
                deaths: record.deaths,
                xp_lost,
                xp_lost_pct,
                done: true,
            }
        })
        .collect();
    if let (Some(lvl), Some(elapsed)) = (level, elapsed_in_level_ms) {
        let (xp_lost, xp_lost_pct) = epoch_losses
            .get(&machine.level_epoch)
            .copied()
            .unwrap_or((0, 0));
        level_times.push(LevelTime {
            level: lvl,
            secs: (elapsed / 1000).max(0) as u64,
            deaths: machine.level_deaths,
            xp_lost,
            xp_lost_pct,
            done: false,
        });
    }

    let area_name = machine
        .area_id
        .as_deref()
        .and_then(|id| game.area(id).map(|area| area.name.clone()))
        .or_else(|| machine.scene_name.clone());
    let area_part = machine
        .area_id
        .as_deref()
        .and_then(|id| game.area_part(id))
        .map(|part| part.name.clone());
    let area_art_key = machine
        .area_id
        .as_deref()
        .and_then(|id| game.area_art_key(id))
        .map(str::to_owned);
    let patch = machine
        .patch
        .clone()
        .or_else(|| (!game.patch.is_empty()).then(|| game.patch.clone()));

    let target_league = sessions
        .iter()
        .rev()
        .filter(|s| s.owner.as_ref() == target_char.as_ref())
        .find_map(|s| s.league.as_deref())
        .or_else(|| {
            target_char
                .as_ref()
                .and_then(|n| progress.linked_characters.get(n))
                .map(|c| c.league.as_str())
                .filter(|l| !l.is_empty())
        });
    let AtlasProgress {
        counts: auto_atlas_counts,
        key: atlas_key,
        unclear: unclear_atlas_counts,
    } = atlas_for_character(
        events,
        sessions,
        game,
        target_char.as_deref(),
        target_league,
    );
    let campaign_bonuses = build_campaign_bonuses(
        game,
        &machine,
        progress,
        target_char.as_deref(),
        area_part.as_deref(),
    );
    let ascension_trials = build_ascension_trials(game, &machine);

    let own_tail_ms = if target_char.is_some() { tail_ms } else { 0 };
    let mut map_runs = Vec::with_capacity(machine.completed_maps.len() + 1);
    if let Some(active) = &machine.active_map {
        let extra = if active.inside { own_tail_ms } else { 0 };
        let (xp_lost, xp_lost_pct) = map_losses.get(&active.seq).copied().unwrap_or((0, 0));
        map_runs.push(MapRun {
            area_id: active.area_id.clone(),
            area_name: active.area_name.clone(),
            area_level: active.area_level,
            tier: map_tier(active.area_level),
            started_ts: active.started_ts.clone(),
            secs: ((active.active_ms + extra) / 1000).max(0) as u64,
            deaths: active.deaths,
            xp_lost,
            xp_lost_pct,
            portals: active.portals,
            active: true,
        });
    }
    for (seq, run) in machine.completed_maps.iter().rev() {
        if map_runs.len() >= MAX_MAP_RUNS {
            break;
        }
        let (xp_lost, xp_lost_pct) = map_losses.get(seq).copied().unwrap_or((0, 0));
        let mut entry = run.clone();
        entry.xp_lost = xp_lost;
        entry.xp_lost_pct = xp_lost_pct;
        map_runs.push(entry);
    }
    let map_rollups = compute_map_rollups(&machine.char_stats.completed_map_summaries);
    let maps_completed = map_rollups.count;
    let map_avg_secs =
        (maps_completed > 0).then(|| map_rollups.secs_sum / u64::from(maps_completed));
    let session_secs = ((machine.session_active_ms + tail_ms) / 1000).max(0) as u64;
    let stats = build_run_stats(
        game,
        &machine,
        &StatsInput {
            area_part: area_part.as_deref(),
            tail_ms,
            own_tail_ms,
            session_secs,
            xp_per_hour: xp.rate,
            xp_lost_total,
            death_xp_at_risk: xp.risk,
            map_rollups,
            area_deaths,
            part_deaths,
        },
    );

    let run = RunState {
        has_real_events: !events.is_empty(),
        detected_in_session: confidence == CharacterConfidence::Confirmed,
        character_confidence: confidence,
        owner_reason: if is_view_override {
            session_owner::OwnerReason::Viewing
        } else {
            latest_session.map(|s| s.reason).unwrap_or_default()
        },
        game_closed: machine.closed,
        atlas_uncertain: target_league.is_none(),
        unclear_history,
        possible_history,
        unclear_atlas_counts,
        atlas_key,
        latest_session_ts_ms,
        patch,
        character_name: if confidence == CharacterConfidence::None {
            None
        } else {
            target_char
        },
        character_class: machine.class.clone(),
        level,
        level_source,
        area_id: machine.area_id.clone(),
        area_name,
        area_level: machine.area_level,
        area_part,
        area_art_key,
        visited_areas: machine.visited.clone(),
        in_town,
        game_focused: machine.focused,
        xp_per_hour: xp.rate,
        xp_rate_measured: xp.measured,
        xp_active_ms,
        xp_level_started_ms: machine.level_changed_at,
        xp_level_deaths: machine.level_deaths,
        death_in_current_area: machine.death_in_current_area,
        experience_age_secs: xp.reading.as_ref().map(|r| {
            now_ms
                .saturating_sub(r.ts_ms)
                .max(xp_active_ms.saturating_sub(r.active_ms))
                .max(0) as u64
                / 1000
        }),
        experience_reading: xp.reading,
        ttl_secs: xp.ttl,
        projected_xp_in_level: xp.projected,
        xp_needed_in_level: xp.needed,
        safe_range_min: safe_min,
        safe_range_max: safe_max,
        xp_penalty_pct: xp_penalty,
        session_secs,
        area_secs: ((machine.area_active_ms + tail_ms) / 1000).max(0) as u64,
        load_secs: machine.load_secs,
        deaths: machine.deaths_confirmed.then_some(machine.deaths),
        xp_lost_total,
        xp_lost_pct_total,
        xp_lost_session,
        xp_lost_pct_session,
        xp_lost_level,
        xp_lost_pct_level,
        death_xp_penalty_pct,
        death_log: death_log_all,
        death_causes: BTreeMap::new(),
        snapshot_offer: None,
        level_times,
        build_loaded_name: machine.build_loaded.clone(),
        filter_loaded_id: machine.filter_id.clone(),
        filter_loaded_ok: machine.filter_ok,
        rewards_earned: machine.rewards.clone(),
        auto_atlas_counts,
        campaign_bonuses,
        ascension_trials,
        map_runs,
        party: machine.party.clone(),
        chat_messages: machine.chat_messages.iter().cloned().collect(),
        maps_completed,
        map_avg_secs,
        stats,
        allocated_passive_ids: machine.passives.clone(),
        recent_log: machine.recent.iter().cloned().collect(),
    };
    ReduceOutput {
        run,
        attributed_passive_ops,
        own_death_keys,
    }
}

pub fn reduce(
    events: &[LogEvent],
    game: &GameData,
    progress: &ProgressState,
    now_ms: i64,
) -> RunState {
    reduce_full(events, game, progress, now_ms).run
}

pub fn reduce_with_others(
    events: &[LogEvent],
    other_players: &HashSet<String>,
    game: &GameData,
    progress: &ProgressState,
    now_ms: i64,
) -> RunState {
    reduce_full_with_others(events, other_players, game, progress, now_ms).run
}

struct StatsInput<'a> {
    area_part: Option<&'a str>,
    tail_ms: i64,
    own_tail_ms: i64,
    session_secs: u64,
    xp_per_hour: Option<u64>,
    xp_lost_total: u64,
    death_xp_at_risk: u64,
    map_rollups: MapRollups,
    area_deaths: HashMap<String, (u32, u64)>,
    part_deaths: HashMap<String, u32>,
}

fn build_run_stats(game: &GameData, machine: &Machine<'_>, input: &StatsInput<'_>) -> RunStats {
    let in_real_area = machine
        .area_id
        .as_deref()
        .is_some_and(|id| id != CHARACTER_SELECT_AREA);
    let in_town_tail = machine
        .area_id
        .as_deref()
        .is_some_and(|id| machine.is_town_or_hideout(id));
    let session_combat_ms = machine.session_stats.combat_ms
        + if in_real_area && !in_town_tail {
            input.tail_ms
        } else {
            0
        };
    let session_town_ms = machine.session_stats.town_ms
        + if in_real_area && in_town_tail {
            input.tail_ms
        } else {
            0
        };
    let session_kills = match (
        machine.session_stats.first_kills,
        machine.session_stats.latest_kills,
        machine.session_stats.kills_samples >= 2,
    ) {
        (Some(first), Some(latest), true) if latest >= first => Some(latest - first),
        _ => None,
    };
    let load_count = machine.session_stats.load_count;
    let load_avg_secs = (load_count > 0)
        .then(|| (machine.load_secs / f64::from(load_count) * 100.0).round() / 100.0);
    let load_max_secs = (load_count > 0).then_some(machine.session_stats.load_max_secs);
    let death_farming_secs_lost = (input.xp_lost_total > 0)
        .then_some(input.xp_per_hour)
        .flatten()
        .filter(|&rate| rate > 0)
        .map(|rate| input.xp_lost_total.saturating_mul(3600) / rate);
    let total_active_ms = machine.char_stats.total_active_ms + input.own_tail_ms;
    let secs_since_last_death = machine
        .death_records
        .last()
        .map(|last| ((total_active_ms - last.total_active_ms_at_death).max(0) / 1000) as u64);
    let deadliest_area = input
        .area_deaths
        .iter()
        .max_by(|(name_a, (deaths_a, xp_a)), (name_b, (deaths_b, xp_b))| {
            (*deaths_a, *xp_a, *name_a).cmp(&(*deaths_b, *xp_b, *name_b))
        })
        .map(|(area_name, (deaths, xp_lost))| AreaDeathSummary {
            area_name: area_name.clone(),
            deaths: *deaths,
            xp_lost: *xp_lost,
        });
    let session_maps_completed = machine.session_stats.maps_completed;
    let maps_per_hour = (session_maps_completed > 0 && input.session_secs > 0).then(|| {
        (f64::from(session_maps_completed) * 3600.0 / input.session_secs as f64 * 10.0).round()
            / 10.0
    });
    let visited_set: HashSet<&str> = machine.visited.iter().map(String::as_str).collect();
    let mut act_splits = Vec::new();
    let mut endgame_emitted = false;
    for part in &game.parts {
        if part.from >= game.atlas_from {
            if endgame_emitted {
                continue;
            }
            endgame_emitted = true;
        }
        let active = input.area_part == Some(part.name.as_str());
        let base_ms = machine
            .char_stats
            .act_active_ms
            .get(&part.name)
            .copied()
            .unwrap_or(0);
        let secs = ((base_ms + if active { input.own_tail_ms } else { 0 }) / 1000).max(0) as u64;
        let deaths = input.part_deaths.get(&part.name).copied().unwrap_or(0);
        let mut areas_total = 0_u32;
        let mut areas_visited = 0_u32;
        for stop in &game.stops {
            if stop.group == part.name {
                areas_total = areas_total.saturating_add(1);
                if part.name != "Maps" && visited_set.contains(stop.id.as_str()) {
                    areas_visited = areas_visited.saturating_add(1);
                }
            }
        }
        if part.name == "Maps" {
            areas_visited = machine.char_stats.visited_map_tiers.len() as u32;
        }
        act_splits.push(ActSplit {
            name: part.name.clone(),
            secs,
            deaths,
            areas_visited,
            areas_total,
            active,
        });
    }
    let session_count = if machine.char_stats.session_count == 0
        && machine.any_event
        && machine.target.is_none()
        && machine.area_id.is_some()
    {
        1
    } else {
        machine.char_stats.session_count
    };
    RunStats {
        league: machine.char_stats.league.clone(),
        kills: machine.char_stats.kills,
        session_kills,
        played_text: machine.char_stats.played_text.clone(),
        monsters_remaining: machine.session_stats.monsters_remaining,
        session_count,
        total_active_secs: (total_active_ms / 1000).max(0) as u64,
        levels_gained_session: machine.session_stats.levels_gained,
        session_combat_secs: (session_combat_ms / 1000).max(0) as u64,
        session_town_secs: (session_town_ms / 1000).max(0) as u64,
        session_unfocused_secs: (machine.session_stats.unfocused_ms / 1000).max(0) as u64,
        load_count,
        load_avg_secs,
        load_max_secs,
        load_max_area: machine.session_stats.load_max_area.clone(),
        death_xp_at_risk: input.death_xp_at_risk,
        death_farming_secs_lost,
        secs_since_last_death,
        deadliest_area,
        session_maps_completed,
        maps_per_hour,
        map_fastest_secs: input.map_rollups.fastest_secs,
        map_slowest_secs: input.map_rollups.slowest_secs,
        map_avg_tier: input.map_rollups.avg_tier,
        map_total_portals: input.map_rollups.total_portals,
        map_deathless_streak: input.map_rollups.deathless_streak,
        map_best_deathless_streak: input.map_rollups.best_deathless_streak,
        act_splits,
    }
}

fn build_ascension_trials(game: &GameData, machine: &Machine) -> Vec<AscensionTrial> {
    let Some(class) = machine.class.as_deref() else {
        return Vec::new();
    };
    if machine.trial_since_class || !game.is_base_class(class) {
        return Vec::new();
    }
    let furthest = machine
        .visited
        .iter()
        .filter_map(|id| game.stops.iter().find(|stop| &stop.id == id && !stop.trial))
        .map(|stop| stop.level)
        .max()
        .unwrap_or(0);
    let town_act = machine
        .area_id
        .as_deref()
        .and_then(|id| game.area(id))
        .filter(|area| area.is_town)
        .map_or(0, |area| area.act);
    game.trial_stops()
        .filter(|stop| {
            stop.level < furthest || game.area(&stop.id).is_some_and(|area| area.act < town_act)
        })
        .map(|stop| AscensionTrial {
            stop_id: stop.id.clone(),
            area_name: stop.name.clone(),
            group: stop.group.clone(),
            level: stop.level,
        })
        .collect()
}

pub fn discovered_characters(
    events: &[LogEvent],
    sessions: &[SessionOwner],
    game: &GameData,
) -> Vec<CharacterProfile> {
    let mut found: BTreeMap<String, CharacterProfile> = BTreeMap::new();
    for session in sessions {
        if session.confidence != CharacterConfidence::Confirmed && !session.provisional {
            continue;
        }
        let Some(owner) = &session.owner else {
            continue;
        };
        let entry = found
            .entry(owner.clone())
            .or_insert_with(|| CharacterProfile {
                name: owner.clone(),
                detected_in_journal_ms: Some(session.start_ts_ms),
                ..CharacterProfile::default()
            });
        entry.last_seen_ms = events[session.end_idx - 1].ts_ms;
        let mut area_id: Option<&str> = None;
        let mut scene_name: Option<&str> = None;
        for event in &events[session.start_idx..session.end_idx] {
            match &event.kind {
                LogEventKind::AreaEntered { area_id: id, .. } => {
                    area_id = Some(id.as_str());
                    scene_name = None;
                }
                LogEventKind::SceneChanged { name } => scene_name = Some(name.as_str()),
                LogEventKind::LevelUp { name, class, level }
                | LogEventKind::CharacterWhois {
                    name, class, level, ..
                } if name.eq_ignore_ascii_case(owner)
                    && !matches!(&event.kind, LogEventKind::CharacterWhois { area, .. }
                        if !area_matches(game, area_id, scene_name, area.as_deref())) =>
                {
                    let area_name = area_id
                        .and_then(|id| game.area(id).map(|area| area.name.clone()))
                        .or_else(|| scene_name.map(str::to_owned));
                    entry.class_name = Some(class.clone());
                    entry.level = Some(*level);
                    if area_name.is_some() {
                        entry.area_name = area_name;
                    }
                }
                _ => {}
            }
        }
    }
    found.into_values().collect()
}

fn atlas_tree_id_for_points(lower: &str) -> &'static str {
    if lower.contains("boss") {
        "Boss"
    } else if lower.contains("breach") {
        "Breach"
    } else if lower.contains("expedition") {
        "Expedition"
    } else if lower.contains("delirium") {
        "Delirium"
    } else if lower.contains("ritual") {
        "Ritual"
    } else if lower.contains("abyss") {
        "Abyss"
    } else if lower.contains("incursion") || lower.contains("atziri") || lower.contains("temple") {
        "Incursion"
    } else {
        "Generic"
    }
}

const SIMPLE_QUEST_REWARD_NODES: [(u32, &str); 9] = [
    (34570, "G1_2"),
    (46213, "G1_12"),
    (17386, "G1_15"),
    (49308, "G2_9_2"),
    (49123, "G3_6_1"),
    (14354, "G3_7"),
    (9654, "G4_4_1"),
    (48343, "G5_3_1"),
    (55625, "G5_8_2"),
];

type VariantChoice = (u32, &'static str);

const CHOICE_QUEST_REWARD_NODES: [(u32, &str, &[VariantChoice]); 4] = [
    (
        22820,
        "G2_6",
        &[
            (
                59392,
                "Kabala Clan Relic: 30% increased Charm Charges gained, +1 Charm Slot",
            ),
            (
                53229,
                "Sun Clan Relic: 30% increased Charm Effect Duration, +1 Charm Slot",
            ),
        ],
    ),
    (
        52660,
        "G3_4",
        &[
            (
                51539,
                "Venom Draught of Stone: 25% increased Stun Threshold",
            ),
            (
                1322,
                "Venom Draught of the Veil: 30% increased Elemental Ailment Threshold",
            ),
            (
                23584,
                "Venom Draught of Clarity: 25% increased Mana Regeneration Rate",
            ),
        ],
    ),
    (
        61963,
        "G4_3_1",
        &[
            (
                53541,
                "Kaom's Lesson: 30% increased Armour, Evasion and Energy Shield",
            ),
            (
                28333,
                "Rakiata's Lesson: +15% of Armour also applies to Elemental Damage, Gain Deflection Rating equal to 12% of Evasion Rating, 12% faster start of Energy Shield Recharge",
            ),
        ],
    ),
    (
        64768,
        "G4_5_1",
        &[
            (37114, "30% increased Life Recovery from Flasks"),
            (57480, "30% increased Mana Recovery from Flasks"),
        ],
    ),
];

const TATTOO_QUEST_REWARD_NODES: [(u32, &[VariantChoice]); 3] = [
    (
        7855,
        &[
            (28411, "+5 Strength (Ngamahu)"),
            (47471, "+5% Fire Res (Ngamahu)"),
        ],
    ),
    (
        30762,
        &[
            (27836, "+5 Dexterity (Tawhoa)"),
            (24890, "+5% Lightning Res (Tawhoa)"),
        ],
    ),
    (
        61559,
        &[
            (29191, "+5 Intelligence (Tasalio)"),
            (37405, "+5% Cold Res (Tasalio)"),
        ],
    ),
];

fn variant_label(
    overrides: &BTreeMap<u32, u32>,
    node_id: u32,
    choices: &[(u32, &'static str)],
) -> Option<&'static str> {
    let effect_id = overrides.get(&node_id).copied()?;
    choices
        .iter()
        .find_map(|&(id, label)| (id == effect_id).then_some(label))
}

fn detect_linked_campaign_bonuses(
    linked: &LinkedCharacter,
) -> (HashSet<&'static str>, HashMap<&'static str, String>) {
    let nodes: HashSet<u32> = linked.passive_graph_ids.iter().copied().collect();
    let mut earned = HashSet::new();
    let mut chosen = HashMap::new();
    for (node_id, stop_id) in SIMPLE_QUEST_REWARD_NODES {
        if nodes.contains(&node_id) {
            earned.insert(stop_id);
        }
    }
    for (node_id, stop_id, variants) in CHOICE_QUEST_REWARD_NODES {
        if nodes.contains(&node_id) {
            earned.insert(stop_id);
            if let Some(label) = variant_label(&linked.passive_variant_overrides, node_id, variants)
            {
                chosen.insert(stop_id, label.to_owned());
            }
        }
    }
    let mut tattoo_count = 0_usize;
    let mut tattoo_labels = Vec::new();
    for (node_id, variants) in TATTOO_QUEST_REWARD_NODES {
        if nodes.contains(&node_id) {
            tattoo_count += 1;
            if let Some(label) = variant_label(&linked.passive_variant_overrides, node_id, variants)
            {
                tattoo_labels.push(label);
            }
        }
    }
    if tattoo_count == TATTOO_QUEST_REWARD_NODES.len() {
        earned.insert("G4_4_2");
    }
    if !tattoo_labels.is_empty() {
        chosen.insert("G4_4_2", tattoo_labels.join(" · "));
    }
    (earned, chosen)
}

fn build_campaign_bonuses(
    game: &GameData,
    machine: &Machine<'_>,
    progress: &ProgressState,
    target_char: Option<&str>,
    area_part: Option<&str>,
) -> Vec<CampaignBonus> {
    let char_key = target_char.unwrap_or("_default");
    let overrides = progress.claimed_bonuses.get(char_key);
    let (linked_earned, linked_chosen) = progress
        .linked_characters
        .get(char_key)
        .map(detect_linked_campaign_bonuses)
        .unwrap_or_default();
    let visited_set: HashSet<&str> = machine.visited.iter().map(String::as_str).collect();
    let mut progress_rank = area_part.map_or(0, |part| game.group_rank(part));
    let mut earliest_rank: u8 = 0;
    let mut max_level_by_group: HashMap<&str, u8> = HashMap::new();
    for stop in &game.stops {
        if visited_set.contains(stop.id.as_str()) {
            let stop_rank = game.group_rank(&stop.group);
            progress_rank = progress_rank.max(stop_rank);
            if stop_rank > 0 {
                earliest_rank = if earliest_rank == 0 {
                    stop_rank
                } else {
                    earliest_rank.min(stop_rank)
                };
            }
            let entry = max_level_by_group.entry(stop.group.as_str()).or_insert(0);
            *entry = (*entry).max(stop.level);
        }
    }
    if machine.active_map.is_some() || !machine.char_stats.completed_map_summaries.is_empty() {
        progress_rank = progress_rank.max(game.endgame_rank());
        if earliest_rank == 0 {
            earliest_rank = game.endgame_rank();
        }
    }
    if let Some(rank) = area_part
        .map(|part| game.group_rank(part))
        .filter(|&r| r > 0)
        && earliest_rank == 0
    {
        earliest_rank = rank;
    }
    let current_area_id = machine.area_id.as_deref();
    let current_stop_group = current_area_id
        .and_then(|id| game.stops.iter().find(|stop| stop.id == id))
        .map(|stop| (stop.group.as_str(), stop.level));
    if let Some((group, lvl)) = current_stop_group {
        let entry = max_level_by_group.entry(group).or_insert(0);
        *entry = (*entry).max(lvl);
    }

    let has_progress = machine.any_event && earliest_rank > 0;
    game.stops
        .iter()
        .filter_map(|stop| {
            let reward = stop.reward.as_ref()?;
            let auto_detected =
                machine.auto_bonuses.contains(&stop.id) || linked_earned.contains(stop.id.as_str());
            let earned = match overrides.and_then(|map| map.get(&stop.id).copied()) {
                Some(explicit) => explicit,
                None => auto_detected,
            };
            let rank = game.group_rank(&stop.group);
            let standing_here = current_area_id == Some(stop.id.as_str());
            let status = if earned {
                CampaignBonusStatus::Earned
            } else if has_progress && !standing_here && rank >= earliest_rank {
                let passed_act = rank < progress_rank;
                let max_in_group = max_level_by_group
                    .get(stop.group.as_str())
                    .copied()
                    .unwrap_or(0);
                let passed_in_linear_act =
                    game.is_linear_group(&stop.group) && max_in_group > stop.level;
                if passed_act || passed_in_linear_act {
                    CampaignBonusStatus::Missed
                } else {
                    CampaignBonusStatus::Upcoming
                }
            } else {
                CampaignBonusStatus::Upcoming
            };
            let chosen = linked_chosen.get(stop.id.as_str()).cloned();
            Some(CampaignBonus {
                stop_id: stop.id.clone(),
                group: stop.group.clone(),
                area_name: stop.name.clone(),
                level: stop.level,
                reward: reward.clone(),
                boss: stop.boss.clone(),
                status,
                auto_detected: auto_detected && earned,
                chosen,
            })
        })
        .collect()
}

pub fn apply_death_causes(run: &mut RunState, causes: &BTreeMap<String, DeathCause>) {
    let mut counts: BTreeMap<String, u32> = BTreeMap::new();
    for entry in &mut run.death_log {
        let key = death_key(entry.ts_ms, entry.occurrence);
        if let Some(&cause) = causes.get(&key) {
            entry.cause = Some(cause);
            *counts.entry(cause.as_str().to_owned()).or_insert(0) += 1;
        } else {
            entry.cause = None;
        }
    }
    run.death_causes = counts;
}

pub fn build_vetting(events: &[LogEvent], unmatched: &[UnmatchedLine]) -> VettingReport {
    let empty = HashSet::new();
    build_vetting_with_names(events, unmatched, &empty)
}

pub fn build_vetting_with_names(
    events: &[LogEvent],
    unmatched: &[UnmatchedLine],
    known_other_names: &HashSet<String>,
) -> VettingReport {
    let mut counts: HashMap<&'static str, (u32, Option<String>)> = HashMap::new();
    let mut patch = None;
    for event in events {
        let (key, sample) = signal_of(&event.kind);
        let slot = counts.entry(key).or_insert((0, None));
        slot.0 += 1;
        if sample.is_some() {
            slot.1 = sample;
        }
        if let LogEventKind::PatchVersion { version } = &event.kind {
            patch = Some(version.clone());
        }
    }
    let signals = SIGNAL_TABLE
        .iter()
        .map(|(key, label)| {
            let (count, sample) = counts.remove(key).unwrap_or((0, None));
            VettingSignal {
                key: (*key).to_owned(),
                label: (*label).to_owned(),
                count,
                sample,
            }
        })
        .collect();
    let mut seen = HashSet::new();
    let unmatched_system_lines = unmatched
        .iter()
        .filter_map(|line| {
            crate::parser::redact_unmatched_system_line_with_names(&line.text, known_other_names)
                .map(|text| UnmatchedLine {
                    ts_ms: line.ts_ms,
                    ts: line.ts.clone(),
                    text,
                })
        })
        .filter(|line| seen.insert(line.text.clone()))
        .take(MAX_REPORT_UNMATCHED)
        .collect();
    VettingReport {
        redacted: true,
        patch,
        signals,
        unmatched_system_lines,
        cleanup_error: None,
    }
}

fn push_unique(list: &mut Vec<String>, area_id: String) {
    if !list.contains(&area_id) {
        list.push(area_id);
    }
}
