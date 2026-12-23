use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::Path;

use crate::game_data::{GameData, Stop, safe_band, xp_penalty_pct};
use crate::import::{self, ImportSource};
use crate::model::{
    ActSplit, AreaDeathSummary, AscensionTrial, CampaignBonus, CampaignBonusStatus,
    CharacterProfile, ChatChannel, ChatCommandKind, ChatMessage, LevelSource, LevelTime,
    LinkedCharacter, LogEvent, LogEventKind, MapRun, PartyMember, ProgressState, RecentLogLine,
    RunState, RunStats, UnmatchedLine, VettingReport, VettingSignal,
};

const STALE_TAIL_MS: i64 = 30 * 60 * 1000;
const MAX_RECENT_LINES: usize = 60;
const MAX_CHAT_MESSAGES: usize = 200;
const MAX_CHAT_LINKS: usize = 3;
const MAX_MAP_RUNS: usize = 50;
const RATE_WINDOW_LEVELS: usize = 3;
const MAX_REPORT_UNMATCHED: usize = 200;
const MAX_LEVEL: u8 = 100;
const CHARACTER_SELECT_AREA: &str = "CharacterSelect";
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
        LogEventKind::WindowFocus { focused } => (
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
        LogEventKind::WindowFocus { focused } => (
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
    name: String,
    level: Option<u8>,
    penalty_pct: u8,
    session_id: u32,
    level_epoch: u32,
    level_active_ms: i64,
    total_active_ms_at_death: i64,
    map_seq: Option<u32>,
    area_name: Option<String>,
    area_part: Option<String>,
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
    seq: u32,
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
struct PendingSessionCharStats {
    active_ms: i64,
    act_active_ms: HashMap<String, i64>,
    session_id: Option<u32>,
    kills: Option<u64>,
    played_text: Option<String>,
    completed_maps: Vec<(u32, MapRun)>,
    visited_map_tiers: HashSet<u8>,
    auto_atlas_counts: BTreeMap<String, u32>,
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
    auto_atlas_counts: BTreeMap<String, u32>,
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

fn is_campaign_area_id(area_id: &str) -> bool {
    area_id
        .strip_prefix(['G', 'P'])
        .and_then(|rest| rest.split_once('_'))
        .is_some_and(|(act, _)| !act.is_empty() && act.bytes().all(|b| b.is_ascii_digit()))
}

fn map_tier(area_level: u8) -> u8 {
    area_level.saturating_sub(64).clamp(1, 16)
}

struct Machine<'a> {
    game: &'a GameData,
    pinned: Option<String>,
    identified: bool,
    detected_in_session: bool,
    latest_session_ts_ms: i64,
    foreign_seen: bool,
    active_is_foreign: bool,
    any_event: bool,
    patch: Option<String>,
    character: Option<String>,
    class: Option<String>,
    trial_since_class: bool,
    level: Option<u8>,
    level_from_log: bool,
    level_start_certain: bool,
    own_levelups: u32,
    last_own_levelup_ts: Option<i64>,
    pending_reset: bool,
    focused: bool,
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
    session_visits: Vec<String>,
    session_own: bool,
    session_foreign: bool,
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
    records: Vec<LevelRecord>,
    rewards: Vec<String>,
    auto_bonuses: HashSet<String>,
    active_map: Option<ActiveMap>,
    completed_maps: VecDeque<(u32, MapRun)>,
    session_stats: SessionStats,
    pending_char_stats: PendingSessionCharStats,
    char_stats: CharStats,
    passives: Vec<String>,
    build_loaded: Option<String>,
    filter_id: Option<String>,
    filter_ok: Option<bool>,
    recent: VecDeque<RecentLogLine>,
}

impl<'a> Machine<'a> {
    fn new(game: &'a GameData, pinned: Option<&str>) -> Self {
        let pinned = pinned.map(str::to_owned);
        Self {
            game,
            character: pinned.clone(),
            pinned,
            identified: false,
            detected_in_session: false,
            latest_session_ts_ms: 0,
            foreign_seen: false,
            active_is_foreign: false,
            any_event: false,
            patch: None,
            class: None,
            trial_since_class: false,
            level: None,
            level_from_log: false,
            level_start_certain: false,
            own_levelups: 0,
            last_own_levelup_ts: None,
            pending_reset: false,
            focused: true,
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
            session_visits: Vec::new(),
            session_own: false,
            session_foreign: false,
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
            records: Vec::new(),
            rewards: Vec::new(),
            auto_bonuses: HashSet::new(),
            active_map: None,
            completed_maps: VecDeque::new(),
            session_stats: SessionStats::default(),
            pending_char_stats: PendingSessionCharStats::default(),
            char_stats: CharStats::default(),
            passives: Vec::new(),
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

    fn pending_stats_active(&self) -> bool {
        self.pinned.is_some() && !self.session_own
    }

    fn count_session(&mut self) {
        if self.pending_stats_active() {
            self.pending_char_stats.session_id = Some(self.session_id);
        } else if self.char_stats.last_session_counted != Some(self.session_id) {
            self.char_stats.last_session_counted = Some(self.session_id);
            self.char_stats.session_count = self.char_stats.session_count.saturating_add(1);
        }
    }

    fn advance(&mut self, ts_ms: i64) {
        if let Some(prev) = self.prev_ts {
            let elapsed = (ts_ms - prev).max(0);
            if self.focused {
                let pending = self.pending_stats_active();
                self.marker_active_ms += elapsed;
                self.level_active_ms += elapsed;
                self.session_active_ms += elapsed;
                self.area_active_ms += elapsed;
                if pending {
                    self.pending_char_stats.active_ms += elapsed;
                } else {
                    self.char_stats.total_active_ms += elapsed;
                }
                if let Some(area_id) = self.area_id.as_deref()
                    && area_id != CHARACTER_SELECT_AREA
                {
                    if self.is_town_or_hideout(area_id) {
                        self.session_stats.town_ms += elapsed;
                    } else {
                        self.session_stats.combat_ms += elapsed;
                    }
                    if let Some(part) = self.game.area_part(area_id) {
                        let act_map = if pending {
                            &mut self.pending_char_stats.act_active_ms
                        } else {
                            &mut self.char_stats.act_active_ms
                        };
                        *act_map.entry(part.name.clone()).or_insert(0) += elapsed;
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
        self.records.clear();
        if self.pinned.is_none() {
            self.death_records.clear();
            self.level_epoch = self.level_epoch.saturating_add(1);
            self.deaths = self.marker_deaths.unwrap_or(0);
            self.deaths_confirmed = self.marker_deaths.is_some();
            self.level_deaths = 0;
        } else {
            for record in &mut self.death_records {
                record.map_seq = None;
            }
        }
        self.rewards.clear();
        self.auto_bonuses.clear();
        self.trial_since_class = false;
        self.active_map = None;
        self.completed_maps.clear();
        self.load_secs = 0.0;
        self.session_stats = SessionStats::default();
        self.char_stats = CharStats::default();
        self.passives.clear();
        self.visited.clear();
        self.level_active_ms = self.marker_active_ms;
        if let Some(area) = self.area_id.clone()
            && !self.is_safe_or_blank_area(&area)
        {
            self.visited.push(area);
        }
    }

    fn apply(&mut self, event: &LogEvent) {
        self.any_event = true;
        if matches!(event.kind, LogEventKind::SessionStart) {
            self.prev_ts = Some(event.ts_ms);
            self.last_ts = self.last_ts.max(event.ts_ms);
        } else {
            self.advance(event.ts_ms);
        }
        let (recent_kind, recent_text) = describe(&event.kind);
        let mut show_recent = !matches!(
            event.kind,
            LogEventKind::SceneChanged { .. }
                | LogEventKind::WindowFocus { .. }
                | LogEventKind::LoadingScreen { .. }
        );
        match &event.kind {
            LogEventKind::SessionStart => self.start_session(event.ts_ms),
            LogEventKind::PatchVersion { version } => self.patch = Some(version.clone()),
            LogEventKind::AreaEntered {
                level,
                area_id,
                seed,
            } => self.enter_area(event.ts_ms, &event.ts, *level, area_id, *seed),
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
            LogEventKind::BuildLoaded { file_name } => self.build_loaded = Some(file_name.clone()),
            LogEventKind::FilterLoaded { id, ok } => {
                self.filter_id = Some(id.clone());
                self.filter_ok = Some(*ok);
            }
            LogEventKind::WindowFocus { focused } => self.focused = *focused,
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
                    && let Some(member) = self.party.iter_mut().find(|member| &member.name == name)
                {
                    member.class = Some(class.clone());
                    member.level = Some(*level);
                    member.last_seen_ts.clone_from(&event.ts);
                }
            }
            LogEventKind::Death { name } => {
                show_recent = self.death(name);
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
                    let own = self.pinned.as_deref().or(self.character.as_deref());
                    if own != Some(sender.as_str()) {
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
                if !self.passives.contains(id) {
                    self.passives.push(id.clone());
                }
            }
            LogEventKind::PassiveUnallocated { id, .. } => {
                self.passives.retain(|known| known != id)
            }
            LogEventKind::RewardReceived { name, bonus } => {
                show_recent = self.reward_received(name.as_deref(), bonus);
            }
            LogEventKind::PointsReceived { count, points } => {
                self.record_points_bonus(*count, points);
            }
            LogEventKind::ChatCommandReply { command, value } => {
                if !self.active_is_foreign {
                    match command {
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
                                if self.pending_stats_active() {
                                    self.pending_char_stats.kills = Some(kills);
                                } else {
                                    self.char_stats.kills = Some(kills);
                                }
                                self.session_stats.first_kills.get_or_insert(kills);
                                self.session_stats.latest_kills = Some(kills);
                                self.session_stats.kills_samples =
                                    self.session_stats.kills_samples.saturating_add(1);
                                self.count_session();
                            }
                        }
                        ChatCommandKind::Played => {
                            if self.pending_stats_active() {
                                self.pending_char_stats.played_text = Some(value.clone());
                            } else {
                                self.char_stats.played_text = Some(value.clone());
                            }
                            self.count_session();
                        }
                        ChatCommandKind::Remaining => {
                            if let Ok(remaining) = value.parse::<u32>() {
                                self.session_stats.monsters_remaining = Some(remaining);
                                self.count_session();
                            }
                        }
                    }
                }
            }
            LogEventKind::NpcDialogue { .. } => {}
        }
        if show_recent {
            self.push_recent(&event.ts, recent_kind, recent_text);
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
                seq,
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
        if self.pending_stats_active() {
            self.pending_char_stats.completed_maps.push((map.seq, run));
        } else {
            self.session_stats.maps_completed = self.session_stats.maps_completed.saturating_add(1);
            self.push_completed_map(map.seq, run);
        }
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

    fn reward_received(&mut self, name: Option<&str>, bonus: &str) -> bool {
        let expected = self.pinned.as_deref().or(self.character.as_deref());
        let ours = name.is_none_or(|who| expected.is_none_or(|own| own == who));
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
            if !self.active_is_foreign && count > 0 {
                let tree_id = atlas_tree_id_for_points(&lower);
                let counts = if self.pending_stats_active() {
                    &mut self.pending_char_stats.auto_atlas_counts
                } else {
                    &mut self.char_stats.auto_atlas_counts
                };
                let entry = counts.entry(tree_id.to_owned()).or_insert(0);
                *entry = entry.saturating_add(count);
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
        let index = match self.party.iter().position(|member| member.name == name) {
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

    fn start_session(&mut self, ts_ms: i64) {
        if self.session_foreign && !self.session_own {
            self.active_map = None;
        } else {
            self.finish_active_map();
        }
        self.settle_session_visits();
        self.party.clear();
        self.chat_messages.clear();
        self.session_id = self.session_id.saturating_add(1);
        self.session_active_ms = 0;
        self.marker_active_ms = 0;
        self.marker_deaths = None;
        self.active_is_foreign = false;
        self.detected_in_session = false;
        self.latest_session_ts_ms = self.latest_session_ts_ms.max(ts_ms);
        self.area_active_ms = 0;
        self.load_secs = 0.0;
        self.session_stats = SessionStats::default();
        self.focused = true;
        self.pending_reset = true;
        self.area_id = None;
        self.area_level = None;
        self.scene_name = None;
    }

    fn enter_area(&mut self, ts_ms: i64, ts: &str, level: u8, area_id: &str, seed: u64) {
        if self.is_endgame_map(area_id, level) {
            let tier = map_tier(level);
            if self.pending_stats_active() {
                self.pending_char_stats.visited_map_tiers.insert(tier);
            } else {
                self.char_stats.visited_map_tiers.insert(tier);
            }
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
        } else if self.is_safe_or_blank_area(area_id)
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
        if area_id == CHARACTER_SELECT_AREA {
            self.settle_session_visits();
            self.party.clear();
            self.pending_reset = true;
            self.detected_in_session = false;
            self.latest_session_ts_ms = self.latest_session_ts_ms.max(ts_ms);
            self.marker_active_ms = 0;
            self.marker_deaths = None;
            self.active_is_foreign = false;
        }
        if !self.is_safe_or_blank_area(area_id) && area_id != CHARACTER_SELECT_AREA {
            self.record_visit(area_id.to_owned());
        }
        if area_id != CHARACTER_SELECT_AREA && !matches!(area_id, "NULL" | "G_login") {
            self.count_session();
        }
    }

    fn record_visit(&mut self, area_id: String) {
        if self.pinned.is_some() && !self.session_own {
            push_unique(&mut self.session_visits, area_id);
        } else {
            push_unique(&mut self.visited, area_id);
        }
    }

    fn keep_session_visits(&mut self) {
        for area_id in std::mem::take(&mut self.session_visits) {
            push_unique(&mut self.visited, area_id);
        }
    }

    fn flush_pending_char_stats(&mut self, commit_atlas: bool) {
        let pending = std::mem::take(&mut self.pending_char_stats);
        self.char_stats.total_active_ms += pending.active_ms;
        for (part, ms) in pending.act_active_ms {
            *self.char_stats.act_active_ms.entry(part).or_insert(0) += ms;
        }
        if let Some(sid) = pending.session_id
            && self.char_stats.last_session_counted != Some(sid)
        {
            self.char_stats.last_session_counted = Some(sid);
            self.char_stats.session_count = self.char_stats.session_count.saturating_add(1);
        }
        if let Some(k) = pending.kills {
            self.char_stats.kills = Some(k);
        }
        if let Some(p) = pending.played_text {
            self.char_stats.played_text = Some(p);
        }
        for (seq, run) in pending.completed_maps {
            self.session_stats.maps_completed = self.session_stats.maps_completed.saturating_add(1);
            self.push_completed_map(seq, run);
        }
        self.char_stats
            .visited_map_tiers
            .extend(pending.visited_map_tiers);
        if commit_atlas {
            for (tree_id, count) in pending.auto_atlas_counts {
                let entry = self
                    .char_stats
                    .auto_atlas_counts
                    .entry(tree_id)
                    .or_insert(0);
                *entry = entry.saturating_add(count);
            }
        }
    }

    fn confirm_pinned_session(&mut self) {
        self.session_own = true;
        self.keep_session_visits();
        self.flush_pending_char_stats(true);
    }

    fn settle_session_visits(&mut self) {
        if self.session_foreign && !self.session_own {
            self.session_visits.clear();
            self.pending_char_stats = PendingSessionCharStats::default();
            self.active_map = None;
        } else {
            self.keep_session_visits();
            self.flush_pending_char_stats(self.session_own);
        }
        self.session_own = false;
        self.session_foreign = false;
    }

    fn visits(&self) -> impl DoubleEndedIterator<Item = &String> {
        self.visited.iter().chain(self.session_visits.iter())
    }

    fn retain_own_deaths(&mut self, own_name: &str) {
        let mut dropped_total = 0_u32;
        let mut dropped_level = 0_u32;
        let mut dropped_maps: HashMap<u32, u32> = HashMap::new();
        self.death_records.retain(|record| {
            if record.name == own_name {
                return true;
            }
            dropped_total = dropped_total.saturating_add(1);
            if record.level_epoch == self.level_epoch {
                dropped_level = dropped_level.saturating_add(1);
            }
            if let Some(seq) = record.map_seq {
                *dropped_maps.entry(seq).or_insert(0) += 1;
            }
            false
        });
        if dropped_total > 0 {
            if !self.deaths_confirmed {
                self.deaths = self.deaths.saturating_sub(dropped_total);
            }
            self.level_deaths = self.level_deaths.saturating_sub(dropped_level);
            for (seq, count) in dropped_maps {
                if let Some(map) = self.active_map.as_mut().filter(|m| m.seq == seq) {
                    map.deaths = map.deaths.saturating_sub(count);
                }
                if let Some((_, run)) = self.completed_maps.iter_mut().find(|(s, _)| *s == seq) {
                    run.deaths = run.deaths.saturating_sub(count);
                }
                if let Some(summary) = self
                    .char_stats
                    .completed_map_summaries
                    .iter_mut()
                    .find(|m| m.seq == seq)
                {
                    summary.deaths = summary.deaths.saturating_sub(count);
                }
                if let Some((_, run)) = self
                    .pending_char_stats
                    .completed_maps
                    .iter_mut()
                    .find(|(s, _)| *s == seq)
                {
                    run.deaths = run.deaths.saturating_sub(count);
                }
            }
        }
    }

    fn level_up(&mut self, ts_ms: i64, name: &str, class: &str, level: u8) -> bool {
        if let Some(pinned) = &self.pinned {
            if name != pinned {
                if !self.identified {
                    self.foreign_seen = true;
                }
                self.active_is_foreign = true;
                self.session_foreign = true;
                return false;
            }
            self.character = Some(pinned.clone());
            if !self.identified && self.foreign_seen {
                self.reset_character_stats();
            }
            self.confirm_pinned_session();
        } else {
            let known_name = self.character.as_deref() == Some(name);
            let ours = self.character.is_none() || known_name || self.pending_reset;
            if !ours {
                return false;
            }
            if !known_name {
                let switching = self.character.is_some();
                self.character = Some(name.to_owned());
                if switching {
                    self.reset_character_stats();
                } else {
                    self.retain_own_deaths(name);
                }
            }
        }
        self.identified = true;
        self.detected_in_session = true;
        self.active_is_foreign = false;
        self.pending_reset = false;
        self.class = Some(class.to_owned());
        self.trial_since_class = false;
        let finished = level.saturating_sub(1);
        let elapsed = if self.level_start_certain && self.level == Some(finished) {
            Some(self.level_active_ms)
        } else if level == 2 && self.own_levelups == 0 {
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
        if level > 1 {
            for record in &mut self.death_records {
                if record.name == name
                    && record.level.is_none()
                    && record.level_epoch == self.level_epoch
                    && record.session_id == self.session_id
                {
                    record.level = Some(level - 1);
                }
            }
        }
        if level <= 2 && self.own_levelups == 0 {
            self.deaths_confirmed = true;
        }
        self.level = Some(level.clamp(1, MAX_LEVEL));
        self.level_from_log = true;
        self.level_start_certain = true;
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
        let Some(area) = area else {
            return false;
        };
        let current_area_name = self
            .area_id
            .as_deref()
            .and_then(|id| self.game.area(id))
            .map(|entry| entry.name.as_str());
        [current_area_name, self.scene_name.as_deref()]
            .into_iter()
            .flatten()
            .any(|known| known.eq_ignore_ascii_case(area))
    }

    fn current_area_is_safe(&self) -> bool {
        self.area_id
            .as_deref()
            .is_some_and(|id| self.is_safe_or_blank_area(id))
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
        if let Some(pinned) = &self.pinned {
            if name != pinned {
                if !self.session_own && self.matches_current_area(area) {
                    if !self.identified {
                        self.foreign_seen = true;
                    }
                    self.active_is_foreign = true;
                    self.session_foreign = true;
                }
                return false;
            }
            self.character = Some(pinned.clone());
            if !self.identified && self.foreign_seen {
                self.reset_character_stats();
            }
            self.confirm_pinned_session();
        } else {
            let known_name = self.character.as_deref() == Some(name);
            let same_area = self.matches_current_area(area);
            let can_switch = self.pending_reset && same_area && !self.current_area_is_safe();
            let ours = known_name || (self.character.is_none() && same_area) || can_switch;
            if !ours {
                return false;
            }
            if !known_name {
                let switching = self.character.is_some();
                self.character = Some(name.to_owned());
                if switching {
                    self.reset_character_stats();
                } else {
                    self.retain_own_deaths(name);
                }
            }
        }
        let clamped = level.clamp(1, MAX_LEVEL);
        let prev_level = self.level;
        let same_level = prev_level == Some(clamped);
        if same_level || prev_level.is_none() {
            for record in &mut self.death_records {
                if record.name == name
                    && record.level.is_none()
                    && record.level_epoch == self.level_epoch
                    && record.session_id == self.session_id
                {
                    record.level = Some(clamped);
                }
            }
        }
        self.identified = true;
        self.detected_in_session = true;
        self.active_is_foreign = false;
        self.pending_reset = false;
        self.class = Some(class.to_owned());
        self.char_stats.league = Some(league.to_owned());
        self.count_session();
        self.trial_since_class = false;
        self.level = Some(clamped);
        self.level_from_log = true;
        if !same_level {
            if prev_level.is_some() {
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

    fn death(&mut self, name: &str) -> bool {
        let expected = self.pinned.as_deref().or(self.character.as_deref());
        let ours = expected.is_none_or(|own| own == name);
        if ours {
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
            let total_active_ms_at_death =
                self.char_stats.total_active_ms + self.pending_char_stats.active_ms;
            self.count_session();
            self.death_records.push(DeathRecord {
                name: name.to_owned(),
                level: self.level,
                penalty_pct,
                session_id: self.session_id,
                level_epoch: self.level_epoch,
                level_active_ms: self.level_active_ms,
                total_active_ms_at_death,
                map_seq,
                area_name,
                area_part,
            });
        }
        ours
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
    current_epoch: u32,
    current_session: u32,
    manual: Option<u8>,
) -> (u64, u32) {
    let effective_level = record.level.or_else(|| {
        (record.level_epoch == current_epoch && record.session_id == current_session)
            .then_some(manual)
            .flatten()
    });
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

fn manual_override_active(machine: &Machine<'_>, progress: &ProgressState) -> Option<u8> {
    let level = progress.manual_level_override?;
    let active = match progress.manual_level_set_ms {
        Some(set_ms) => machine.last_own_levelup_ts.is_none_or(|ts| ts <= set_ms),
        None => !machine.level_from_log,
    };
    active.then_some(level.clamp(1, MAX_LEVEL))
}

pub fn reduce(
    events: &[LogEvent],
    game: &GameData,
    progress: &ProgressState,
    now_ms: i64,
) -> RunState {
    let mut machine = Machine::new(game, progress.pinned_character.as_deref());
    for event in events {
        machine.apply(event);
    }
    machine.settle_session_visits();

    let manual = manual_override_active(&machine, progress);
    let level = manual.or(machine.level);
    let level_source = if manual.is_some() {
        LevelSource::Manual
    } else if machine.level_from_log && machine.level.is_some() {
        LevelSource::Log
    } else {
        LevelSource::Unknown
    };

    let tail_ms = machine.live_tail_ms(now_ms);
    let elapsed_in_level_ms = if manual.is_some() {
        None
    } else if machine.level_start_certain {
        Some(machine.level_active_ms + tail_ms)
    } else {
        None
    };

    let own_character = progress
        .pinned_character
        .as_deref()
        .or(machine.character.as_deref());
    let mut xp_lost_total: u64 = 0;
    let mut xp_lost_pct_total: u32 = 0;
    let mut xp_lost_session: u64 = 0;
    let mut xp_lost_pct_session: u32 = 0;
    let mut epoch_losses: HashMap<u32, (u64, u32)> = HashMap::new();
    let mut map_losses: HashMap<u32, (u64, u32)> = HashMap::new();
    let mut area_deaths: HashMap<String, (u32, u64)> = HashMap::new();
    let mut part_deaths: HashMap<String, u32> = HashMap::new();
    for record in &machine.death_records {
        if let Some(own) = own_character
            && record.name != own
        {
            continue;
        }
        let (lost, pct) = resolved_death_loss(
            game,
            record,
            machine.level_epoch,
            machine.session_id,
            manual,
        );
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
    let (xp_lost_level, xp_lost_pct_level) = epoch_losses
        .get(&machine.level_epoch)
        .copied()
        .unwrap_or((0, 0));
    let death_xp_penalty_pct = if level == Some(MAX_LEVEL) {
        0
    } else {
        game.death_xp_penalty_pct(machine.area_id.as_deref(), machine.area_level)
    };

    let rate = rate_from_records(game, &machine.records);
    let xp_per_hour = (rate > 0).then_some(rate);
    let xp_needed = level.map(|lvl| game.xp_to_next(lvl));
    let projected = match (elapsed_in_level_ms, xp_per_hour, xp_needed) {
        (Some(elapsed), Some(rate), Some(needed)) => {
            let needed_f = needed as f64;
            let mut xp = 0.0_f64;
            let mut last_ms = 0_i64;
            let rate_per_ms = rate as f64 / 3_600_000.0;
            for record in &machine.death_records {
                if record.level_epoch != machine.level_epoch {
                    continue;
                }
                if let Some(own) = own_character
                    && record.name != own
                {
                    continue;
                }
                let at_ms = record.level_active_ms.clamp(last_ms, elapsed);
                xp = (xp + (at_ms - last_ms) as f64 * rate_per_ms).min(needed_f);
                last_ms = at_ms;
                let (lost, _) = resolved_death_loss(
                    game,
                    record,
                    machine.level_epoch,
                    machine.session_id,
                    manual,
                );
                xp = (xp - lost as f64).max(0.0);
            }
            xp = (xp + (elapsed - last_ms) as f64 * rate_per_ms).min(needed_f);
            Some((xp.round() as u64).min(needed))
        }
        _ => None,
    };
    let ttl_secs = match (xp_per_hour, xp_needed, projected) {
        (Some(rate), Some(needed), Some(have)) if needed > have => {
            Some((needed - have) * 3600 / rate)
        }
        _ => None,
    };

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

    let auto_atlas_counts: BTreeMap<String, u32> = game
        .atlas
        .iter()
        .filter_map(|tree| {
            let raw = machine
                .char_stats
                .auto_atlas_counts
                .get(&tree.id)
                .copied()
                .unwrap_or(0);
            let clamped = raw.min(tree.notables);
            (clamped > 0).then(|| (tree.id.clone(), clamped))
        })
        .collect();
    let campaign_bonuses = build_campaign_bonuses(game, &machine, progress, area_part.as_deref());
    let ascension_trials = build_ascension_trials(game, &machine);

    let own_tail_ms = if machine.active_is_foreign {
        0
    } else {
        tail_ms
    };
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
            level,
            own_character,
            area_part: area_part.as_deref(),
            tail_ms,
            own_tail_ms,
            session_secs,
            xp_per_hour,
            xp_lost_total,
            death_xp_penalty_pct,
            map_rollups,
            area_deaths,
            part_deaths,
        },
    );

    RunState {
        has_real_events: machine.any_event,
        detected_in_session: machine.detected_in_session,
        latest_session_ts_ms: machine.latest_session_ts_ms,
        patch,
        character_name: machine.character.clone(),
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
        xp_per_hour,
        ttl_secs,
        projected_xp_in_level: projected,
        xp_needed_in_level: xp_needed,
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
    }
}

struct StatsInput<'a> {
    level: Option<u8>,
    own_character: Option<&'a str>,
    area_part: Option<&'a str>,
    tail_ms: i64,
    own_tail_ms: i64,
    session_secs: u64,
    xp_per_hour: Option<u64>,
    xp_lost_total: u64,
    death_xp_penalty_pct: u8,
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
    let death_xp_at_risk = input
        .level
        .map_or(0, |lvl| game.death_xp_loss(lvl, input.death_xp_penalty_pct));
    let death_farming_secs_lost = (input.xp_lost_total > 0)
        .then_some(input.xp_per_hour)
        .flatten()
        .filter(|&rate| rate > 0)
        .map(|rate| input.xp_lost_total.saturating_mul(3600) / rate);
    let total_active_ms = machine.char_stats.total_active_ms + input.own_tail_ms;
    let secs_since_last_death = machine
        .death_records
        .iter()
        .rev()
        .find(|record| input.own_character.is_none_or(|own| record.name == own))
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
        && machine.pinned.is_none()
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
        death_xp_at_risk,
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

pub fn resolve_loaded_character(
    pinned: Option<&str>,
    selected_character_session_ms: Option<i64>,
    detected_in_session: bool,
    character: Option<&str>,
    latest_session_ts_ms: i64,
) -> (String, bool) {
    let user_picked = pinned.is_some()
        && selected_character_session_ms.is_some_and(|ts| ts >= latest_session_ts_ms);
    let in_game_detected = detected_in_session && character.is_some();
    if in_game_detected || user_picked {
        let key = pinned
            .or(character)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or("_default")
            .to_owned();
        (key, true)
    } else {
        ("_default".to_owned(), false)
    }
}

pub fn discovered_characters(events: &[LogEvent], game: &GameData) -> Vec<CharacterProfile> {
    let mut machine = Machine::new(game, None);
    let mut found: std::collections::BTreeMap<String, CharacterProfile> =
        std::collections::BTreeMap::new();
    for event in events {
        machine.apply(event);
        if machine.detected_in_session
            && let Some(name) = machine.character.as_deref()
        {
            let area_name = machine
                .area_id
                .as_deref()
                .and_then(|id| game.area(id).map(|area| area.name.clone()))
                .or_else(|| machine.scene_name.clone());
            let entry = found
                .entry(name.to_owned())
                .or_insert_with(|| CharacterProfile {
                    name: name.to_owned(),
                    ..CharacterProfile::default()
                });
            if machine.class.is_some() {
                entry.class_name.clone_from(&machine.class);
            }
            if machine.level.is_some() {
                entry.level = machine.level;
            }
            if area_name.is_some() {
                entry.area_name = area_name;
            }
            entry.last_seen_ms = entry.last_seen_ms.max(event.ts_ms);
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
    area_part: Option<&str>,
) -> Vec<CampaignBonus> {
    let (char_key, _) = resolve_loaded_character(
        progress.pinned_character.as_deref(),
        progress.selected_character_session_ms,
        machine.detected_in_session,
        machine.character.as_deref(),
        machine.latest_session_ts_ms,
    );
    let overrides = progress.claimed_bonuses.get(&char_key);
    let (linked_earned, linked_chosen) = progress
        .linked_characters
        .get(&char_key)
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

pub fn build_vetting(events: &[LogEvent], unmatched: &[UnmatchedLine]) -> VettingReport {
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
        .filter(|line| seen.insert(line.text.clone()))
        .take(MAX_REPORT_UNMATCHED)
        .cloned()
        .collect();
    VettingReport {
        patch,
        signals,
        unmatched_system_lines,
    }
}

fn push_unique(list: &mut Vec<String>, area_id: String) {
    if !list.contains(&area_id) {
        list.push(area_id);
    }
}
