use std::collections::{HashMap, HashSet};

use crate::game_data::GameData;
use crate::model::{CharacterConfidence, CharacterPick, LogEvent, LogEventKind};

pub const STALE_TAIL_MS: i64 = 30 * 60 * 1000;
pub const CHARACTER_SELECT_AREA: &str = "CharacterSelect";
pub const FIRST_CAMPAIGN_AREA: &str = "G1_1";
pub const PAST_ACT_ONE_LEVEL: u8 = 18;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum OwnerReason {
    KnownEvent,
    SafeWhois,
    Pick,
    Viewing,
    NewCharacter,
    Corroborated,
    Previous,
    Conflict,
    #[default]
    None,
}

#[derive(Debug, Clone)]
pub struct SessionOwner {
    pub start_idx: usize,
    pub end_idx: usize,
    pub start_ts_ms: i64,
    pub has_explicit_start: bool,
    pub owner: Option<String>,
    pub confidence: CharacterConfidence,
    pub alternatives: Vec<String>,
    pub unclear_start: bool,
    pub provisional: bool,
    pub picked_at: Option<i64>,
    pub until_ms: Option<i64>,
    pub reason: OwnerReason,
    pub league: Option<String>,
    pub view_override: Option<String>,
}

pub struct ResolveInput<'a> {
    pub events: &'a [LogEvent],
    pub game: &'a GameData,
    pub presence_names: &'a HashSet<String>,
    pub picks: &'a [CharacterPick],
    pub initial_known: &'a [String],
    pub linked_leagues: &'a HashMap<String, String>,
    pub levels: &'a HashMap<String, u8>,
    pub hidden: &'a HashSet<String>,
}

pub fn is_session_boundary(event: &LogEvent) -> bool {
    matches!(event.kind, LogEventKind::SessionStart)
        || matches!(
            &event.kind,
            LogEventKind::AreaEntered { area_id, .. } if area_id == CHARACTER_SELECT_AREA
        )
}

pub fn is_campaign_area_id(area_id: &str) -> bool {
    area_id
        .strip_prefix(['G', 'P'])
        .and_then(|rest| rest.split_once('_'))
        .is_some_and(|(act, _)| !act.is_empty() && act.bytes().all(|b| b.is_ascii_digit()))
}

pub fn area_matches(
    game: &GameData,
    area_id: Option<&str>,
    scene_name: Option<&str>,
    wanted: Option<&str>,
) -> bool {
    let Some(wanted) = wanted else {
        return false;
    };
    let current_area_name = area_id
        .and_then(|id| game.area(id))
        .map(|entry| entry.name.as_str());
    [current_area_name, scene_name]
        .into_iter()
        .flatten()
        .any(|known| known.eq_ignore_ascii_case(wanted))
}

fn is_real_area(game: &GameData, id: &str) -> bool {
    id != CHARACTER_SELECT_AREA
        && !matches!(id, "NULL" | "G_login")
        && !game
            .area(id)
            .is_some_and(|area| area.is_town || area.is_hideout || area.level == 0)
}

#[derive(Default)]
struct Evidence {
    area: Option<String>,
    scene: Option<String>,
    named: Vec<(usize, String, OwnerReason)>,
    levels: Vec<(String, String)>,
    previous_only: bool,
    leaves_act_one: bool,
    bank: bool,
    map: bool,
    unknown_actor: bool,
    campaign: Option<u8>,
    closed: bool,
    committed: bool,
    reload: Option<usize>,
    leagues: HashMap<String, String>,
}

fn actor(event: &LogEvent) -> Option<&str> {
    match &event.kind {
        LogEventKind::LevelUp { name, .. } | LogEventKind::Death { name } => Some(name),
        _ => None,
    }
}

fn map_area(game: &GameData, id: &str, level: u8) -> bool {
    id == "G_Endgame_Town"
        || game.area(id).map_or(
            level >= game.atlas_from && !is_campaign_area_id(id) && !id.starts_with("Hideout"),
            |a| a.is_map,
        )
}

struct Replay<'a> {
    input: ResolveInput<'a>,
    levels: HashMap<String, u8>,
    recent: Vec<String>,
    first_level_areas: HashMap<String, String>,
    plans: Vec<SessionOwner>,
    new_start: Option<usize>,
    provisional: Option<String>,
    log_only: HashSet<String>,
    map_owners: HashSet<String>,
    unowned_maps: bool,
}

impl Replay<'_> {
    fn known(&self, name: &str) -> Option<&String> {
        self.recent.iter().find(|n| n.eq_ignore_ascii_case(name))
    }

    fn remember(&mut self, name: &str) {
        self.recent.retain(|prev| !prev.eq_ignore_ascii_case(name));
        self.recent.push(name.to_owned());
    }

    fn prove(&mut self, name: &str, reason: OwnerReason, in_map: bool) {
        let key = name.to_ascii_lowercase();
        let first = self.recent.is_empty();
        let first_map = (first || self.unowned_maps) && (in_map || self.fits_map(name, 45));
        if first_map {
            self.unowned_maps = false;
        }
        if in_map {
            self.map_owners.insert(key.clone());
        }
        if first || first_map {
            for plan in &mut self.plans {
                let unassigned = plan.owner.is_none() && plan.reason != OwnerReason::Conflict;
                if !(first && plan.reason == OwnerReason::NewCharacter || first_map && unassigned) {
                    continue;
                }
                let lines = &self.input.events[plan.start_idx..plan.end_idx];
                let party = self.input.presence_names;
                let other = lines.iter().filter_map(actor).any(|who| {
                    !who.eq_ignore_ascii_case(name) && !party.contains(&who.to_ascii_lowercase())
                });
                let map = lines.iter().any(|e| match &e.kind {
                    LogEventKind::AreaEntered { area_id, level, .. } => {
                        map_area(self.input.game, area_id, *level)
                    }
                    _ => false,
                });
                let eligible = if map { first_map } else { first };
                if other || !eligible {
                    continue;
                }
                plan.owner = Some(name.to_owned());
                plan.confidence = CharacterConfidence::Assumed;
                plan.unclear_start = true;
            }
            if first && reason == OwnerReason::Corroborated && self.new_start.is_none() {
                self.provisional = Some(key.clone());
            }
        }
        if self.provisional.as_ref() == Some(&key)
            && (self.new_start.is_some() || reason == OwnerReason::Pick)
        {
            self.provisional = None;
        }
        if reason == OwnerReason::Corroborated {
            self.log_only.insert(key);
        } else if reason == OwnerReason::Pick {
            self.log_only.remove(&key);
        }
        self.remember(name);
    }

    fn collect(&mut self, start: usize, end: usize, picked: Option<&str>) -> Evidence {
        let mut facts = Evidence {
            previous_only: true,
            ..Evidence::default()
        };
        let mut reload = None;
        let game = self.input.game;
        for idx in start..end {
            let event = &self.input.events[idx];
            let name = match &event.kind {
                LogEventKind::WindowFocus { closed, .. } => {
                    facts.closed = *closed;
                    continue;
                }
                LogEventKind::BuildLoaded { .. } if facts.area.is_some() => {
                    reload = Some(idx);
                    continue;
                }
                LogEventKind::PassiveAllocated { .. } | LogEventKind::PassiveUnallocated { .. } => {
                    facts.committed = true;
                    continue;
                }
                LogEventKind::AreaEntered { area_id, level, .. } => {
                    if !facts.named.is_empty() && reload.is_some() {
                        facts.reload = reload;
                    }
                    reload = None;
                    facts.area = Some(area_id.clone());
                    facts.scene = None;
                    facts.bank |= area_id == FIRST_CAMPAIGN_AREA;
                    let campaign = is_campaign_area_id(area_id);
                    let meta = game.area(area_id);
                    facts.leaves_act_one |= area_id.starts_with("Hideout")
                        || meta.is_some_and(|a| a.is_hideout || a.is_town && area_id != "G1_town")
                        || campaign && !area_id.starts_with("G1_");
                    if map_area(game, area_id, *level) {
                        facts.committed |= facts.map;
                        facts.map = true;
                        facts.leaves_act_one = true;
                    } else if campaign
                        && (is_real_area(game, area_id)
                            || facts.campaign.is_none() && area_id != "G1_town")
                    {
                        facts.campaign = Some(*level);
                    }
                    continue;
                }
                LogEventKind::SceneChanged { name } => {
                    facts.scene = Some(name.clone());
                    continue;
                }
                LogEventKind::LevelUp { name, .. } | LogEventKind::Death { name } => name,
                LogEventKind::CharacterWhois { name, area, .. }
                    if area_matches(
                        game,
                        facts.area.as_deref(),
                        facts.scene.as_deref(),
                        area.as_deref(),
                    ) =>
                {
                    name
                }
                _ => continue,
            };
            let key = name.to_ascii_lowercase();
            if self.input.presence_names.contains(&key) {
                continue;
            }
            facts.committed = true;
            if self.input.hidden.contains(&key)
                || picked
                    .is_some_and(|n| !n.eq_ignore_ascii_case(name) && self.log_only.contains(&key))
            {
                facts.previous_only = false;
                continue;
            }
            if let LogEventKind::CharacterWhois { league, level, .. } = &event.kind {
                if let Some(display) = self.known(name).cloned() {
                    self.levels.insert(key.clone(), *level);
                    facts.leagues.insert(key, league.clone());
                    let reason = if facts.area.as_deref().is_some_and(|a| is_real_area(game, a)) {
                        OwnerReason::KnownEvent
                    } else {
                        OwnerReason::SafeWhois
                    };
                    facts.named.push((idx, display, reason));
                }
                continue;
            }
            facts.previous_only &= self
                .plans
                .last()
                .and_then(|p| p.owner.as_deref())
                .is_some_and(|n| n.eq_ignore_ascii_case(name));
            if let LogEventKind::LevelUp { level, .. } = event.kind {
                self.levels.insert(key, level);
            }
            if let Some(display) = self.known(name).cloned() {
                facts.named.push((idx, display, OwnerReason::KnownEvent));
            } else {
                facts.unknown_actor = true;
                if matches!(event.kind, LogEventKind::LevelUp { .. })
                    && let Some(id) = facts.area.as_ref().filter(|a| is_real_area(game, a))
                {
                    facts.levels.push((name.clone(), id.clone()));
                }
            }
        }
        facts
    }

    fn push(
        &mut self,
        start: usize,
        end: usize,
        owner: Option<String>,
        reason: OwnerReason,
        facts: &Evidence,
    ) {
        if end <= start {
            return;
        }
        let event = &self.input.events[start];
        let mut alternatives = Vec::new();
        let mut confidence = CharacterConfidence::None;
        let mut league = None;
        let mut provisional = false;
        if let Some(name) = &owner {
            let key = name.to_ascii_lowercase();
            let proof = matches!(
                reason,
                OwnerReason::KnownEvent | OwnerReason::Pick | OwnerReason::Corroborated
            );
            if proof {
                self.prove(name, reason, facts.map);
            } else if reason == OwnerReason::Previous {
                let minimum = self.map_minimum(facts);
                if facts.map {
                    self.remember(name);
                }
                alternatives = self
                    .recent
                    .iter()
                    .filter(|n| *n != name && self.fits_map(n, minimum))
                    .cloned()
                    .collect();
            }
            if let Some(chain) = self.new_start {
                for plan in &mut self.plans[chain..] {
                    if plan.owner.is_none() && plan.reason == OwnerReason::NewCharacter {
                        plan.owner = Some(name.to_owned());
                        plan.confidence = CharacterConfidence::Assumed;
                    }
                }
                if proof {
                    self.new_start = None;
                }
            }
            provisional = self.provisional.as_ref() == Some(&key);
            confidence = if proof && !provisional {
                CharacterConfidence::Confirmed
            } else {
                CharacterConfidence::Assumed
            };
            league = facts.leagues.get(&key).cloned();
        }
        self.unowned_maps |= facts.map && owner.is_none() && reason != OwnerReason::Conflict;
        self.plans.push(SessionOwner {
            start_idx: start,
            end_idx: end,
            start_ts_ms: event.ts_ms,
            has_explicit_start: is_session_boundary(event),
            provisional,
            owner,
            alternatives,
            picked_at: None,
            until_ms: None,
            unclear_start: reason == OwnerReason::Previous,
            confidence,
            reason,
            league,
            view_override: None,
        });
    }

    fn newcomer(&mut self, facts: &Evidence) -> (Option<String>, OwnerReason) {
        let previous = self
            .plans
            .last()
            .filter(|p| !facts.bank && p.reason == OwnerReason::NewCharacter)
            .and_then(|p| p.owner.as_ref());
        let mut candidate: Option<&String> = None;
        for (name, area) in &facts.levels {
            if self.new_start.is_some() && previous.is_some_and(|p| !p.eq_ignore_ascii_case(name)) {
                continue;
            }
            if candidate.is_some_and(|first| !first.eq_ignore_ascii_case(name)) {
                return (None, OwnerReason::Conflict);
            }
            candidate = Some(name);
            let first = self
                .first_level_areas
                .entry(name.to_ascii_lowercase())
                .or_insert_with(|| area.clone());
            if first != area {
                return (Some(name.clone()), OwnerReason::Corroborated);
            }
        }
        (
            candidate
                .or(previous.filter(|n| {
                    facts.previous_only
                        && (!facts.map || facts.unknown_actor || self.fits_map(n, 45))
                }))
                .cloned(),
            OwnerReason::NewCharacter,
        )
    }

    fn resolve(&mut self, start: usize, end: usize, mut facts: Evidence, pick: Option<String>) {
        if facts.bank {
            if self.new_start.is_none() || self.plans.last().is_some_and(|p| p.owner.is_some()) {
                self.new_start = Some(self.plans.len());
                self.first_level_areas.clear();
            }
        } else if facts.leaves_act_one {
            self.new_start = None;
        }
        if pick.is_some() || facts.named.iter().any(|e| e.2 == OwnerReason::KnownEvent) {
            facts.named.retain(|e| e.2 == OwnerReason::KnownEvent);
        }
        if let Some(mut last) = facts.named.first() {
            let mut from = start;
            for next in &facts.named[1..] {
                if next.1 != last.1 {
                    let cut = facts.reload.filter(|i| *i > last.0 && *i <= next.0);
                    let left = cut.unwrap_or(last.0 + 1);
                    self.push(from, left, Some(last.1.clone()), last.2, &facts);
                    from = cut.unwrap_or(next.0);
                    self.push(left, from, None, OwnerReason::Conflict, &facts);
                }
                last = next;
            }
            self.push(from, end, Some(last.1.clone()), last.2, &facts);
            return;
        }
        let (owner, reason) = if pick.is_some() {
            (pick, OwnerReason::Pick)
        } else if self.recent.is_empty() || self.new_start.is_some() {
            self.newcomer(&facts)
        } else {
            let mut recent = self.recent.iter().rev();
            let owner = if facts.map {
                let minimum = self.map_minimum(&facts);
                recent.find(|name| self.fits_map(name, minimum))
            } else if let Some(area) = facts.campaign {
                recent.min_by_key(|name| {
                    self.levels
                        .get(&name.to_ascii_lowercase())
                        .filter(|&&level| level <= area.saturating_add(20))
                        .map_or(u8::MAX, |level| level.abs_diff(area))
                })
            } else {
                recent.next()
            };
            (owner.cloned(), OwnerReason::Previous)
        };
        self.push(start, end, owner, reason, &facts);
    }

    fn map_minimum(&self, facts: &Evidence) -> u8 {
        if !facts.map {
            0
        } else if self.recent.iter().any(|name| {
            self.levels
                .get(&name.to_ascii_lowercase())
                .is_some_and(|lvl| *lvl >= 60)
        }) {
            60
        } else {
            45
        }
    }

    fn fits_map(&self, name: &str, level: u8) -> bool {
        let key = name.to_ascii_lowercase();
        self.map_owners.contains(&key) || self.levels.get(&key).is_none_or(|lvl| *lvl >= level)
    }
}

pub fn resolve_sessions(input: ResolveInput<'_>) -> Vec<SessionOwner> {
    let events = input.events;
    let picks = input.picks;
    let mut replay = Replay {
        levels: input.levels.clone(),
        recent: input.initial_known.to_vec(),
        provisional: None,
        first_level_areas: HashMap::new(),
        plans: Vec::new(),
        new_start: None,
        log_only: HashSet::new(),
        map_owners: HashSet::new(),
        unowned_maps: false,
        input,
    };
    let mut picks = picks
        .iter()
        .filter(|p| {
            !p.name.is_empty()
                && !replay.input.hidden.contains(&p.name.to_ascii_lowercase())
                && !replay
                    .input
                    .presence_names
                    .contains(&p.name.to_ascii_lowercase())
        })
        .collect::<Vec<_>>();
    picks.sort_by_key(|p| p.ts_ms);
    let mut picks = picks.into_iter().peekable();
    let mut start = 0;
    while start < events.len() {
        let mut opening = matches!(events[start].kind, LogEventKind::SessionStart);
        let mut mapped = false;
        let end = (start..events.len())
            .find(|&i| {
                if i > start
                    && is_session_boundary(&events[i])
                    && (!opening || matches!(events[i].kind, LogEventKind::SessionStart))
                {
                    return true;
                }
                if let LogEventKind::AreaEntered { area_id, level, .. } = &events[i].kind {
                    opening &= matches!(area_id.as_str(), "NULL" | "G_login");
                    if mapped && area_id == FIRST_CAMPAIGN_AREA {
                        return true;
                    }
                    mapped |= map_area(replay.input.game, area_id, *level);
                }
                false
            })
            .unwrap_or(events.len());
        let mut active = None;
        let mut picked_at = None;
        let mut picked_in_map = false;
        while let Some(pick) = picks.next_if(|p| end == events.len() || p.ts_ms < events[end].ts_ms)
        {
            let known = replay.known(&pick.name);
            let unproven = known.is_none();
            let name = known.unwrap_or(&pick.name).clone();
            let cut = start + events[start..end].partition_point(|e| e.ts_ms <= pick.ts_ms);
            if cut > start {
                let stale = pick.ts_ms > events[cut - 1].ts_ms.saturating_add(STALE_TAIL_MS);
                let mut facts = replay.collect(start, cut, active.as_deref());
                let outside = facts.closed || stale;
                picked_in_map |= facts.map;
                if !outside
                    && unproven
                    && let Some(offset) = events[start..cut]
                        .iter()
                        .position(|e| actor(e).is_some_and(|n| n.eq_ignore_ascii_case(&name)))
                {
                    if offset > 0 {
                        let prefix = replay.collect(start, start + offset, active.as_deref());
                        if active.is_none()
                            && !prefix.committed
                            && !prefix.map
                            && prefix.campaign.is_some()
                            && !replay.recent.is_empty()
                            && replay.levels.contains_key(&name.to_ascii_lowercase())
                        {
                            replay.remember(&name);
                        }
                        replay.resolve(start, start + offset, prefix, active.take());
                        start += offset;
                        let boundary = events[start].ts_ms;
                        if let Some(last) = replay.plans.last_mut() {
                            last.until_ms = Some(boundary);
                            last.picked_at = picked_at.take();
                        }
                        picked_at = Some(boundary);
                        facts = replay.collect(start, cut, Some(&name));
                    }
                    active = Some(name.clone());
                }
                let early = !facts.committed && pick.ts_ms - events[start].ts_ms < 300_000;
                if outside || !early {
                    let idx = replay.plans.len();
                    replay.resolve(start, cut, facts, active.take());
                    replay.plans[idx].picked_at = picked_at.take();
                    start = cut;
                }
                if !outside {
                    active = Some(name.clone());
                }
            } else if active.is_some()
                && pick.ts_ms <= events[cut - 1].ts_ms.saturating_add(STALE_TAIL_MS)
            {
                active = Some(name.clone());
            } else {
                active = None;
            }
            if start == cut
                && active.is_some()
                && let Some(last) = replay.plans.last_mut()
            {
                picked_at = Some(pick.ts_ms);
                last.until_ms = picked_at;
                if last.owner.is_none() && last.reason == OwnerReason::Previous {
                    last.owner = Some(name.clone());
                }
                if last.owner.as_ref() == Some(&name) {
                    last.reason = OwnerReason::Pick;
                    last.provisional = false;
                    last.confidence = CharacterConfidence::Confirmed;
                }
            }
            if start == end
                && let Some(last) = replay.plans.last_mut()
            {
                if active.is_some() && last.owner.as_ref() == Some(&name) {
                    last.view_override = None;
                } else {
                    last.view_override = Some(name.clone());
                }
            }
            replay.prove(&name, OwnerReason::Pick, picked_in_map && active.is_some());
            replay.new_start = None;
        }
        if start < end {
            let facts = replay.collect(start, end, active.as_deref());
            let idx = replay.plans.len();
            replay.resolve(start, end, facts, active);
            replay.plans[idx].picked_at = picked_at;
        }
        start = end;
    }
    let mut leagues = replay.input.linked_leagues.clone();
    for value in leagues.values_mut() {
        if let Some(label) = replay
            .plans
            .iter()
            .filter_map(|s| s.league.as_ref())
            .find(|label| {
                label
                    .split_whitespace()
                    .next()
                    .is_some_and(|word| word.eq_ignore_ascii_case(value))
            })
        {
            value.clone_from(label);
        }
    }
    let mut apply_league = |plan: &mut SessionOwner| {
        if let Some(name) = &plan.owner {
            let key = name.to_ascii_lowercase();
            if let Some(league) = &plan.league {
                leagues.insert(key, league.clone());
            } else {
                plan.league = leagues.get(&key).cloned();
            }
        }
    };
    replay.plans.iter_mut().for_each(&mut apply_league);
    replay.plans.iter_mut().rev().for_each(apply_league);
    replay.plans
}
