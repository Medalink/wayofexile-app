use std::collections::{BTreeMap, HashMap};
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};

const EMBEDDED_JSON: &str = include_str!("../data/poe2_data.json");
const MAX_CHARACTER_LEVEL: u8 = 100;
pub const ENDGAME_DEATH_XP_PENALTY_PCT: u8 = 10;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AtlasTree {
    pub id: String,
    pub name: String,
    pub notables: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Part {
    pub name: String,
    pub note: String,
    pub from: u8,
    pub to: u8,
    #[serde(alias = "art_key")]
    pub art_key: Option<String>,
    #[serde(default)]
    pub acts: Vec<u8>,
    #[serde(default)]
    pub linear: bool,
}

impl Part {
    fn holds_group(&self, group: &str) -> bool {
        group.eq_ignore_ascii_case(&self.name)
            || group
                .split_at_checked(self.name.len())
                .is_some_and(|(head, tail)| {
                    head.eq_ignore_ascii_case(&self.name) && tail.starts_with(' ')
                })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Stop {
    pub id: String,
    pub kind: String,
    pub name: String,
    pub level: u8,
    pub group: String,
    #[serde(alias = "art_key")]
    pub art_key: Option<String>,
    pub waypoint: bool,
    pub reward: Option<String>,
    #[serde(default)]
    pub choices: Vec<String>,
    pub boss: Option<String>,
    pub trial: bool,
    pub quest: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Area {
    pub name: String,
    pub level: u8,
    #[serde(default)]
    pub act: u8,
    pub is_town: bool,
    pub is_hideout: bool,
    pub is_map: bool,
    pub art_key: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Gem {
    pub id: String,
    pub name: String,
    pub min_level: u8,
    pub kind: String,
    pub art_key: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Passive {
    pub name: String,
    pub graph_id: u32,
    pub notable: bool,
    pub keystone: bool,
    pub ascendancy: Option<String>,
    pub art_key: Option<String>,
    #[serde(default)]
    pub atlas_tree: Option<String>,
    #[serde(default)]
    pub non_character: bool,
}

impl Passive {
    pub fn is_character_tree(&self) -> bool {
        self.atlas_tree.is_none() && !self.non_character
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct BaseItem {
    pub item_class: String,
    pub art_key: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct CurrencyItem {
    pub name: String,
    pub art_key: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub struct GameData {
    pub patch: String,
    pub xp: Vec<u64>,
    pub towns: BTreeMap<String, String>,
    pub hideout: String,
    pub atlas_from: u8,
    pub atlas: Vec<AtlasTree>,
    pub parts: Vec<Part>,
    pub stops: Vec<Stop>,
    pub areas: BTreeMap<String, Area>,
    pub gems: BTreeMap<String, Gem>,
    pub passives: BTreeMap<String, Passive>,
    pub ascendancies: BTreeMap<String, String>,
    pub base_items: BTreeMap<String, BaseItem>,
    pub currency: BTreeMap<String, CurrencyItem>,
    pub unique_base_variants: BTreeMap<String, BTreeMap<String, String>>,
    #[serde(skip)]
    pub passive_by_graph_id: HashMap<u32, String>,
    #[serde(skip)]
    pub gem_by_name_lower: HashMap<String, String>,
    #[serde(skip)]
    gem_by_normalized_id: HashMap<String, String>,
    #[serde(skip)]
    currency_id_by_name_lower: HashMap<String, String>,
    #[serde(skip)]
    unique_variant_art_by_pair: HashMap<(String, String), String>,
    #[serde(skip)]
    bundled_zone_art: std::collections::HashSet<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GameDataView {
    pub patch: String,
    pub xp: Vec<u64>,
    pub towns: BTreeMap<String, String>,
    pub hideout: String,
    pub atlas_from: u8,
    pub atlas: Vec<AtlasTree>,
    pub parts: Vec<Part>,
    pub stops: Vec<Stop>,
}

static EMBEDDED: OnceLock<GameData> = OnceLock::new();

fn rank_of(index: usize) -> u8 {
    u8::try_from(index + 1).unwrap_or(u8::MAX)
}

fn normalize_gem_id(id: &str) -> String {
    id.to_ascii_lowercase().replace("/gems/", "/gem/")
}

impl GameData {
    pub fn get() -> &'static GameData {
        EMBEDDED.get_or_init(|| Self::parse(EMBEDDED_JSON))
    }

    fn parse(raw: &str) -> Self {
        serde_json::from_str::<Self>(raw)
            .map(Self::with_indices)
            .unwrap_or_default()
    }

    fn with_indices(mut self) -> Self {
        for (id, passive) in &self.passives {
            let wanted = match self.passive_by_graph_id.get(&passive.graph_id) {
                None => true,
                Some(existing) => {
                    let existing_is_plain = self
                        .passives
                        .get(existing)
                        .is_some_and(|entry| !entry.notable && !entry.keystone);
                    existing_is_plain && (passive.notable || passive.keystone)
                }
            };
            if wanted {
                self.passive_by_graph_id
                    .insert(passive.graph_id, id.clone());
            }
        }
        for (id, gem) in &self.gems {
            self.gem_by_name_lower
                .entry(gem.name.to_lowercase())
                .or_insert_with(|| id.clone());
            self.gem_by_normalized_id
                .entry(normalize_gem_id(id))
                .or_insert_with(|| id.clone());
        }
        for (id, item) in &self.currency {
            self.currency_id_by_name_lower
                .entry(item.name.to_lowercase())
                .or_insert_with(|| id.clone());
        }
        for (name, variants) in &self.unique_base_variants {
            let name_key = name.to_lowercase();
            for (base, art_key) in variants {
                self.unique_variant_art_by_pair
                    .insert((name_key.clone(), base.to_lowercase()), art_key.clone());
            }
        }
        for key in self
            .parts
            .iter()
            .filter_map(|part| part.art_key.as_deref())
            .chain(self.stops.iter().filter_map(|stop| stop.art_key.as_deref()))
        {
            self.bundled_zone_art.insert(key.to_owned());
        }
        self
    }

    pub fn view(&self) -> GameDataView {
        GameDataView {
            patch: self.patch.clone(),
            xp: self.xp.clone(),
            towns: self.towns.clone(),
            hideout: self.hideout.clone(),
            atlas_from: self.atlas_from,
            atlas: self.atlas.clone(),
            parts: self.parts.clone(),
            stops: self.stops.clone(),
        }
    }

    pub fn xp_to_next(&self, level: u8) -> u64 {
        if level == 0 || level >= MAX_CHARACTER_LEVEL {
            return 0;
        }
        let index = usize::from(level);
        match (self.xp.get(index), self.xp.get(index - 1)) {
            (Some(upper), Some(lower)) => upper.saturating_sub(*lower),
            _ => 0,
        }
    }

    pub fn area(&self, id: &str) -> Option<&Area> {
        self.areas.get(id)
    }

    pub fn is_safe_area(&self, id: &str) -> bool {
        self.areas
            .get(id)
            .is_some_and(|area| area.is_town || area.is_hideout)
    }

    pub fn death_xp_penalty_pct(&self, area_id: Option<&str>, area_level: Option<u8>) -> u8 {
        let Some(id) = area_id else {
            return 0;
        };
        if matches!(
            id,
            "CharacterSelect"
                | "NULL"
                | "G_login"
                | "TN_WorldMap"
                | "Hideout"
                | "PersonalHideout"
                | "PlayerAtlasHideout"
                | "PlayerAtlasHideoutInert"
                | "Conquerors_Endgame_Recruit"
                | "G6_7"
        ) || id.ends_with("_WorldMap")
            || id.to_ascii_lowercase().ends_with("_town")
            || id.starts_with("Hideout")
            || self
                .area(id)
                .is_some_and(|area| area.is_town || area.is_hideout)
            || area_level.is_some_and(|lvl| lvl <= 1)
        {
            return 0;
        }
        if self
            .area(id)
            .is_some_and(|area| area.is_map || area.act == 10)
            || area_level.is_some_and(|lvl| lvl >= self.atlas_from)
        {
            return ENDGAME_DEATH_XP_PENALTY_PCT;
        }
        0
    }

    pub fn death_xp_loss(&self, level: u8, penalty_pct: u8) -> u64 {
        if penalty_pct == 0 || level == 0 || level >= MAX_CHARACTER_LEVEL {
            return 0;
        }
        (self
            .xp_to_next(level)
            .saturating_mul(u64::from(penalty_pct))
            + 50)
            / 100
    }

    pub fn area_part(&self, id: &str) -> Option<&Part> {
        if matches!(id, "CharacterSelect" | "NULL" | "G_login") || id.contains("Hideout") {
            return None;
        }
        let area = self.areas.get(id)?;
        if area.is_hideout || (area.level == 0 && !area.is_town && !area.is_map) {
            return None;
        }
        if area.is_map || area.act == 10 || area.level >= self.atlas_from {
            return self.endgame_index().map(|index| &self.parts[index]);
        }
        self.parts.iter().find(|part| part.acts.contains(&area.act))
    }

    pub fn group_rank(&self, group: &str) -> u8 {
        let Some(index) = self.parts.iter().position(|part| part.holds_group(group)) else {
            return 0;
        };
        rank_of(
            self.endgame_index()
                .map_or(index, |endgame| index.min(endgame)),
        )
    }

    pub fn endgame_rank(&self) -> u8 {
        self.endgame_index().map_or(0, rank_of)
    }

    pub fn is_linear_group(&self, group: &str) -> bool {
        self.parts
            .iter()
            .find(|part| part.holds_group(group))
            .is_some_and(|part| part.linear)
    }

    fn endgame_index(&self) -> Option<usize> {
        self.parts
            .iter()
            .position(|part| part.from >= self.atlas_from)
    }

    pub fn area_art_key(&self, id: &str) -> Option<&str> {
        let area = self.areas.get(id)?;
        let key = area.art_key.as_deref()?;
        self.bundled_zone_art.contains(key).then_some(key)
    }

    pub fn gem_by_id(&self, id: &str) -> Option<&Gem> {
        self.gems.get(id).or_else(|| {
            self.gem_by_normalized_id
                .get(&normalize_gem_id(id))
                .and_then(|key| self.gems.get(key))
        })
    }

    pub fn gem_by_name(&self, name: &str) -> Option<&Gem> {
        self.gem_by_name_lower
            .get(&name.trim().to_lowercase())
            .and_then(|key| self.gems.get(key))
    }

    pub fn currency_id_by_name(&self, name: &str) -> Option<&str> {
        self.currency_id_by_name_lower
            .get(&name.trim().to_lowercase())
            .map(String::as_str)
    }

    pub fn unique_variant_art_key(&self, name: &str, base: &str) -> Option<&str> {
        self.unique_variant_art_by_pair
            .get(&(name.trim().to_lowercase(), base.trim().to_lowercase()))
            .map(String::as_str)
    }

    pub fn passive_by_graph(&self, graph_id: u32) -> Option<(&str, &Passive)> {
        let key = self.passive_by_graph_id.get(&graph_id)?;
        self.passives
            .get(key)
            .map(|passive| (key.as_str(), passive))
    }

    pub fn trial_stops(&self) -> impl Iterator<Item = &Stop> {
        self.stops.iter().filter(|stop| stop.trial)
    }

    pub fn is_base_class(&self, class: &str) -> bool {
        let class = class.trim();
        self.ascendancies.keys().any(|id| {
            id.trim_end_matches(|c: char| c.is_ascii_digit())
                .eq_ignore_ascii_case(class)
        })
    }

    pub fn ascendancy_id_for_name(&self, display_name: &str) -> Option<&str> {
        self.ascendancies
            .iter()
            .find(|(_, name)| name.eq_ignore_ascii_case(display_name.trim()))
            .map(|(id, _)| id.as_str())
    }

    pub fn ascendancy_art_key(&self, ascendancy_id: &str) -> Option<String> {
        self.passives
            .get(&format!("Ascendancy{ascendancy_id}Start"))
            .and_then(|passive| passive.art_key.clone())
    }
}

pub fn xp_needed(level: u8) -> u64 {
    GameData::get().xp_to_next(level)
}

pub fn safe_band(level: u8) -> (u8, u8) {
    let band = 3 + level / 16;
    (
        level.saturating_sub(band).max(1),
        level.saturating_add(band),
    )
}

pub fn xp_penalty_pct(char_level: u8, area_level: u8) -> u8 {
    let safe = f64::from(3 + char_level / 16);
    let gap = f64::from(char_level.abs_diff(area_level));
    let effective = (gap - safe).max(0.0);
    let penalty = effective * effective * effective.sqrt();
    let base = f64::from(char_level) + 5.0;
    let ratio = base / (base + penalty);
    let multiplier = ratio * ratio.sqrt();
    let percent = (multiplier * 100.0).round().clamp(0.0, 100.0);
    percent as u8
}
