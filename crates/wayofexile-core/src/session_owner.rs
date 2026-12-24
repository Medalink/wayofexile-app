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
    candidates: Vec<String>,
    first_level_area: Option<String>,
    unnamed: bool,
    supported: bool,
    bank: bool,
    map: bool,
    campaign: Option<u8>,
    closed: bool,
    committed: bool,
    reload: Option<usize>,
    leagues: HashMap<String, String>,
}

impl Evidence {
    fn fits(&self, level: Option<u8>) -> bool {
        if self.bank {
            return false;
        }
        let Some(level) = level else { return true };
        if self.map {
            return level >= 60;
        }
        self.campaign
            .is_none_or(|area| level <= area.saturating_add(20))
    }
}

struct Replay<'a> {
    input: ResolveInput<'a>,
    known: HashMap<String, String>,
    levels: HashMap<String, u8>,
    recent: Vec<String>,
    first_level_areas: HashMap<String, String>,
    plans: Vec<SessionOwner>,
    new_start: Option<usize>,
    first_sessions: Vec<usize>,
    provisional: Option<String>,
    log_only: HashSet<String>,
}

impl Replay<'_> {
    fn remember(&mut self, name: &str) {
        if self.input.hidden.contains(&name.to_ascii_lowercase()) {
            return;
        }
        self.recent.retain(|prev| !prev.eq_ignore_ascii_case(name));
        self.recent.push(name.to_owned());
    }

    fn prove(&mut self, name: &str, reason: OwnerReason) {
        let key = name.to_ascii_lowercase();
        if self.new_start.is_some()
            && reason != OwnerReason::Pick
            && self.provisional.take().is_some()
        {
            self.first_sessions.clear();
        }
        let first = self.known.is_empty();
        if first || reason == OwnerReason::Pick && self.provisional.is_some() {
            for &idx in &self.first_sessions {
                let plan = &mut self.plans[idx];
                let lines = &self.input.events[plan.start_idx..plan.end_idx];
                if lines.iter().any(|e| match &e.kind {
                    LogEventKind::LevelUp { name: who, .. } | LogEventKind::Death { name: who } => {
                        !who.eq_ignore_ascii_case(name)
                            && !self
                                .input
                                .presence_names
                                .contains(&who.to_ascii_lowercase())
                    }
                    _ => false,
                }) {
                    continue;
                }
                plan.owner = Some(name.to_owned());
                if plan.reason != OwnerReason::Pick {
                    plan.confidence = CharacterConfidence::Assumed;
                }
                plan.unclear_start = true;
            }
            if first && reason == OwnerReason::Corroborated && self.new_start.is_none() {
                self.provisional = Some(key.clone());
            } else {
                self.provisional = None;
                self.first_sessions.clear();
            }
        }
        match reason {
            OwnerReason::Corroborated => {
                self.log_only.insert(key.clone());
            }
            OwnerReason::Pick => {
                self.log_only.remove(&key);
            }
            _ => {}
        }
        self.known.insert(key, name.to_owned());
        self.remember(name);
    }

    fn fits(&self, name: &str, facts: &Evidence) -> bool {
        let key = name.to_ascii_lowercase();
        !self.input.hidden.contains(&key) && facts.fits(self.levels.get(&key).copied())
    }

    fn collect(&mut self, start: usize, end: usize, picked: Option<&str>) -> Evidence {
        let mut facts = Evidence {
            unnamed: true,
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
                    if is_real_area(game, area_id) {
                        facts.committed |= facts.map;
                        facts.map |= game.area(area_id).map_or(
                            *level >= game.atlas_from && !is_campaign_area_id(area_id),
                            |a| a.is_map,
                        );
                        if is_campaign_area_id(area_id) {
                            facts.campaign = Some(*level);
                        }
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
                facts.unnamed = false;
                continue;
            }
            if let LogEventKind::CharacterWhois { league, level, .. } = &event.kind {
                if let Some(display) = self.known.get(&key) {
                    self.levels.insert(key.clone(), *level);
                    facts.leagues.insert(key, league.clone());
                    let reason = if facts.area.as_deref().is_some_and(|a| is_real_area(game, a)) {
                        OwnerReason::KnownEvent
                    } else {
                        OwnerReason::SafeWhois
                    };
                    facts.named.push((idx, display.clone(), reason));
                }
                continue;
            }
            facts.unnamed = false;
            if let LogEventKind::LevelUp { level, .. } = event.kind {
                self.levels.insert(key.clone(), level);
            }
            if let Some(display) = self.known.get(&key) {
                facts
                    .named
                    .push((idx, display.clone(), OwnerReason::KnownEvent));
            } else if matches!(event.kind, LogEventKind::LevelUp { .. })
                && let Some(id) = facts.area.as_ref().filter(|a| is_real_area(game, a))
                && (self.known.is_empty()
                    || facts.bank
                    || self.new_start.is_some()
                        && !facts.map
                        && facts
                            .campaign
                            .is_some_and(|level| level < PAST_ACT_ONE_LEVEL)
                        && self
                            .plans
                            .last()
                            .and_then(|p| p.owner.as_deref())
                            .is_none_or(|n| n.eq_ignore_ascii_case(name)))
            {
                if facts.supported {
                    continue;
                }
                if !facts
                    .candidates
                    .iter()
                    .any(|n| n.eq_ignore_ascii_case(name))
                {
                    facts.candidates.push(name.clone());
                }
                let first = facts
                    .first_level_area
                    .get_or_insert_with(|| self.first_level_areas.get(&key).unwrap_or(id).clone());
                facts.supported = facts.candidates.len() == 1 && first != id;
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
        let confidence = if owner.is_none() {
            CharacterConfidence::None
        } else if matches!(
            reason,
            OwnerReason::KnownEvent | OwnerReason::Pick | OwnerReason::Corroborated
        ) {
            CharacterConfidence::Confirmed
        } else {
            CharacterConfidence::Assumed
        };
        let league = owner
            .as_ref()
            .and_then(|n| facts.leagues.get(&n.to_ascii_lowercase()))
            .cloned();
        if let Some(name) = &owner
            && confidence == CharacterConfidence::Confirmed
        {
            self.prove(name, reason);
        }
        self.plans.push(SessionOwner {
            start_idx: start,
            end_idx: end,
            start_ts_ms: event.ts_ms,
            has_explicit_start: is_session_boundary(event),
            provisional: owner.as_ref().is_some_and(|n| {
                self.provisional
                    .as_ref()
                    .is_some_and(|p| p.eq_ignore_ascii_case(n))
            }),
            owner,
            alternatives: Vec::new(),
            picked_at: None,
            until_ms: None,
            unclear_start: false,
            confidence,
            reason,
            league,
            view_override: None,
        });
    }

    fn resolve(&mut self, start: usize, end: usize, mut facts: Evidence, pick: Option<String>) {
        if facts.bank {
            self.new_start = Some(self.plans.len());
            self.first_level_areas.clear();
        }
        if !facts.bank && (facts.map || facts.campaign.is_some_and(|a| a >= PAST_ACT_ONE_LEVEL)) {
            self.new_start = None;
        }
        if facts
            .named
            .iter()
            .any(|(_, _, reason)| *reason == OwnerReason::KnownEvent)
        {
            facts
                .named
                .retain(|(_, _, reason)| *reason == OwnerReason::KnownEvent);
        }
        if let Some((_, name, reason)) = facts.named.first()
            && (*reason == OwnerReason::KnownEvent || pick.is_none())
        {
            let mut from = start;
            let mut last = &facts.named[0];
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
            if *reason == OwnerReason::KnownEvent {
                self.finish_chain(name);
            }
            return;
        }
        if let Some(name) = pick {
            self.push(start, end, Some(name), OwnerReason::Pick, &facts);
            self.new_start = None;
            return;
        }
        let new_player = self.known.is_empty() || self.new_start.is_some();
        if new_player && let [name] = facts.candidates.as_slice() {
            if let Some(id) = &facts.first_level_area {
                self.first_level_areas
                    .entry(name.to_ascii_lowercase())
                    .or_insert_with(|| id.clone());
            }
            if facts.supported {
                self.push(
                    start,
                    end,
                    Some(name.clone()),
                    OwnerReason::Corroborated,
                    &facts,
                );
                self.finish_chain(name);
                return;
            }
        }
        if new_player && facts.candidates.len() > 1 {
            self.push(start, end, None, OwnerReason::Conflict, &facts);
            return;
        }
        if new_player {
            let name = if facts.candidates.len() == 1 {
                facts.candidates.first().cloned()
            } else {
                self.plans
                    .last()
                    .filter(|p| {
                        p.reason == OwnerReason::NewCharacter && !facts.bank && facts.unnamed
                    })
                    .and_then(|p| p.owner.clone())
                    .filter(|n| !self.input.hidden.contains(&n.to_ascii_lowercase()))
            };
            if let Some(n) = &name {
                let chain = self.new_start;
                self.finish_chain(n);
                self.new_start = chain;
            }
            self.push(start, end, name, OwnerReason::NewCharacter, &facts);
            if self.known.is_empty() && self.new_start.is_none() {
                self.first_sessions.push(self.plans.len() - 1);
            }
            return;
        }
        let mut possible: Vec<_> = self
            .recent
            .iter()
            .rev()
            .filter(|n| self.fits(n, &facts))
            .cloned()
            .collect();
        let matched = possible.first().cloned();
        let owner = matched.clone().or_else(|| self.recent.last().cloned());
        let fallback = matched.is_none();
        if facts.map && possible.len() == 1 {
            self.remember(&possible[0]);
        }
        if fallback || facts.campaign.is_some() && !facts.map {
            possible.clone_from(&self.recent);
        }
        self.push(start, end, owner.clone(), OwnerReason::Previous, &facts);
        if let Some(owner) = owner
            && let Some(plan) = self.plans.last_mut()
        {
            possible.retain(|n| n != &owner);
            plan.alternatives = possible;
            plan.unclear_start = true;
        }
    }

    fn finish_chain(&mut self, name: &str) {
        if let Some(start) = self.new_start.take() {
            for plan in &mut self.plans[start..] {
                if plan.owner.is_none() && plan.reason == OwnerReason::NewCharacter {
                    plan.owner = Some(name.to_owned());
                    plan.confidence = CharacterConfidence::Assumed;
                }
            }
        }
    }
}

pub fn resolve_sessions(input: ResolveInput<'_>) -> Vec<SessionOwner> {
    let events = input.events;
    let picks = input.picks;
    let mut replay = Replay {
        known: input
            .initial_known
            .iter()
            .map(|n| (n.to_ascii_lowercase(), n.clone()))
            .collect(),
        levels: input.levels.clone(),
        recent: input.initial_known.to_vec(),
        provisional: None,
        first_level_areas: HashMap::new(),
        plans: Vec::new(),
        new_start: None,
        first_sessions: Vec::new(),
        log_only: HashSet::new(),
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
        let end = (start + 1..events.len())
            .find(|&i| is_session_boundary(&events[i]))
            .unwrap_or(events.len());
        let mut active = None;
        let mut picked_at = None;
        while let Some(pick) = picks.next_if(|p| end == events.len() || p.ts_ms < events[end].ts_ms)
        {
            let key = pick.name.to_ascii_lowercase();
            let name = replay
                .known
                .get(&key)
                .cloned()
                .unwrap_or_else(|| pick.name.clone());
            let cut = start + events[start..end].partition_point(|e| e.ts_ms <= pick.ts_ms);
            if cut > start {
                let facts = replay.collect(start, cut, active.as_deref());
                let stale = pick.ts_ms > events[cut - 1].ts_ms.saturating_add(STALE_TAIL_MS);
                let outside = facts.closed || stale;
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
                if last.owner.as_ref() == Some(&name) {
                    last.reason = OwnerReason::Pick;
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
            replay.prove(&name, OwnerReason::Pick);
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
    for plan in &mut replay.plans {
        if let Some(name) = &plan.owner {
            let key = name.to_ascii_lowercase();
            if let Some(league) = &plan.league {
                leagues.insert(key, league.clone());
            } else {
                plan.league = leagues.get(&key).cloned();
            }
        }
    }
    for plan in replay.plans.iter_mut().rev() {
        if let Some(name) = &plan.owner {
            let key = name.to_ascii_lowercase();
            if let Some(league) = &plan.league {
                leagues.insert(key, league.clone());
            } else {
                plan.league = leagues.get(&key).cloned();
            }
        }
    }
    replay.plans
}
