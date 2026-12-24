use std::collections::BTreeMap;
use std::fmt;
use std::str::FromStr;

use serde::{Deserialize, Serialize};

use crate::builds::resolve_gem_art_key;
use crate::error::{Error, Result};
use crate::game_data::GameData;
use crate::pob_calc::finite;

const NET_LOSS_EPSILON: f64 = 1e-6;
const MIN_TAGGED_DEATHS: u32 = 3;
const STALE_PRICE_SECS: i64 = 24 * 60 * 60;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AdviceSection {
    Passives,
    Refunds,
    Swaps,
    Anoints,
    Runes,
    Supports,
}

impl AdviceSection {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Passives => "passives",
            Self::Refunds => "refunds",
            Self::Swaps => "swaps",
            Self::Anoints => "anoints",
            Self::Runes => "runes",
            Self::Supports => "supports",
        }
    }

    pub const fn is_priced(self) -> bool {
        matches!(self, Self::Anoints | Self::Runes)
    }

    pub const fn is_per_point(self) -> bool {
        matches!(self, Self::Passives | Self::Refunds | Self::Swaps)
    }

    pub const fn all() -> [Self; 6] {
        [
            Self::Passives,
            Self::Refunds,
            Self::Swaps,
            Self::Anoints,
            Self::Runes,
            Self::Supports,
        ]
    }
}

impl fmt::Display for AdviceSection {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for AdviceSection {
    type Err = Error;

    fn from_str(s: &str) -> Result<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "passives" | "passive" => Ok(Self::Passives),
            "refunds" | "refund" => Ok(Self::Refunds),
            "swaps" | "swap" => Ok(Self::Swaps),
            "anoints" | "anoint" => Ok(Self::Anoints),
            "runes" | "rune" => Ok(Self::Runes),
            "supports" | "support" => Ok(Self::Supports),
            other => Err(Error::message(format!(
                "unknown advice section '{other}' (expected passives, refunds, swaps, anoints, runes, or supports)"
            ))),
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AdviceObjective {
    Damage,
    Survival,
    #[default]
    Balanced,
}

impl AdviceObjective {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Damage => "damage",
            Self::Survival => "survival",
            Self::Balanced => "balanced",
        }
    }
}

impl fmt::Display for AdviceObjective {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for AdviceObjective {
    type Err = Error;

    fn from_str(s: &str) -> Result<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "damage" | "dps" => Ok(Self::Damage),
            "survival" | "ehp" | "defence" | "defense" => Ok(Self::Survival),
            "balanced" | "" => Ok(Self::Balanced),
            other => Err(Error::message(format!(
                "unknown objective '{other}' (expected damage, survival, or balanced)"
            ))),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DamageType {
    Physical,
    Fire,
    Cold,
    Lightning,
    Chaos,
}

impl DamageType {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Physical => "physical",
            Self::Fire => "fire",
            Self::Cold => "cold",
            Self::Lightning => "lightning",
            Self::Chaos => "chaos",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "physical" | "phys" => Some(Self::Physical),
            "fire" => Some(Self::Fire),
            "cold" => Some(Self::Cold),
            "lightning" | "light" => Some(Self::Lightning),
            "chaos" => Some(Self::Chaos),
            _ => None,
        }
    }

    pub const fn all() -> [Self; 5] {
        [
            Self::Physical,
            Self::Fire,
            Self::Cold,
            Self::Lightning,
            Self::Chaos,
        ]
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MaxHitValues {
    pub physical: f64,
    pub fire: f64,
    pub cold: f64,
    pub lightning: f64,
    pub chaos: f64,
}

impl MaxHitValues {
    pub fn get(&self, kind: DamageType) -> f64 {
        finite(match kind {
            DamageType::Physical => self.physical,
            DamageType::Fire => self.fire,
            DamageType::Cold => self.cold,
            DamageType::Lightning => self.lightning,
            DamageType::Chaos => self.chaos,
        })
    }

    pub fn sanitize(&mut self) {
        self.physical = finite(self.physical);
        self.fire = finite(self.fire);
        self.cold = finite(self.cold);
        self.lightning = finite(self.lightning);
        self.chaos = finite(self.chaos);
    }

    pub fn weakest(&self) -> (DamageType, f64) {
        let mut best = (DamageType::Physical, self.get(DamageType::Physical));
        for kind in DamageType::all().into_iter().skip(1) {
            let val = self.get(kind);
            if val < best.1 {
                best = (kind, val);
            }
        }
        best
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DeathTypeCounts {
    pub physical: u32,
    pub fire: u32,
    pub cold: u32,
    pub lightning: u32,
    pub chaos: u32,
}

impl DeathTypeCounts {
    pub fn total(&self) -> u32 {
        self.physical
            .saturating_add(self.fire)
            .saturating_add(self.cold)
            .saturating_add(self.lightning)
            .saturating_add(self.chaos)
    }

    pub fn dominant_death_type(&self) -> Option<DamageType> {
        if self.total() < MIN_TAGGED_DEATHS {
            return None;
        }
        let entries = [
            (DamageType::Physical, self.physical),
            (DamageType::Fire, self.fire),
            (DamageType::Cold, self.cold),
            (DamageType::Lightning, self.lightning),
            (DamageType::Chaos, self.chaos),
        ];
        let mut best: Option<(DamageType, u32)> = None;
        let mut tied = false;
        for (kind, count) in entries {
            match best {
                None if count > 0 => {
                    best = Some((kind, count));
                    tied = false;
                }
                Some((_, best_count)) if count > best_count => {
                    best = Some((kind, count));
                    tied = false;
                }
                Some((_, best_count)) if count == best_count && count > 0 => {
                    tied = true;
                }
                _ => {}
            }
        }
        if tied {
            None
        } else {
            best.map(|(kind, _)| kind)
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ConditionValue {
    Bool(bool),
    Number(f64),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdviceCondition {
    pub id: String,
    pub label: String,
    pub value: ConditionValue,
    pub kind: String,
    pub is_default: bool,
    #[serde(default)]
    pub explicit: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PassiveDeltaInput {
    pub added: Vec<u32>,
    pub removed: Vec<u32>,
    pub attributes: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PassiveDeltaReport {
    pub applied: Vec<u32>,
    pub ignored: Vec<u32>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AdviceLoadOptions {
    pub level: Option<u32>,
    pub advice_mode: bool,
    pub slow: bool,
    pub focus_skills: Vec<usize>,
    pub conditions: BTreeMap<String, ConditionValue>,
    pub passive_delta: PassiveDeltaInput,
    pub rejected_conditions: Vec<String>,
    pub rejected_focus_skills: Vec<serde_json::Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AdviceCost {
    pub item_id: String,
    pub qty: u32,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AdviceAssumption {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<serde_json::Value>,
    pub kind: String,
    pub text: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AdviceGain {
    pub dps_pct: f64,
    pub ehp_pct: f64,
    pub max_hit: MaxHitValues,
    pub weakest_hit_pct: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AdviceRow {
    #[serde(skip_serializing_if = "String::is_empty")]
    pub item_key: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub gives_up: Vec<String>,
    pub lineage: bool,
    pub stat_losses: BTreeMap<String, f64>,
    pub id: String,
    pub kind: AdviceSection,
    pub title: String,
    pub detail: String,
    pub add_nodes: Vec<u32>,
    pub remove_nodes: Vec<u32>,
    pub points: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub weapon_set: Option<u8>,
    #[serde(default)]
    pub needs_points: u32,
    pub slot: Option<String>,
    pub replaces: Option<String>,
    pub art_key: Option<String>,
    pub dps_pct: f64,
    pub ehp_pct: f64,
    pub max_hit: MaxHitValues,
    pub weakest_hit_pct: f64,
    #[serde(default)]
    pub conditional: bool,
    #[serde(default)]
    pub assumes: Vec<AdviceAssumption>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub checked_options: Vec<AdviceAssumption>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub original: Option<AdviceGain>,
    #[serde(default = "default_true")]
    pub measured: bool,
    #[serde(default)]
    pub immunity_lost: Vec<String>,
    #[serde(default)]
    pub immunity_gained: Vec<String>,
    pub cost: Vec<AdviceCost>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub price_ex: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub price_note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub price_hour: Option<String>,
    #[serde(default)]
    pub price_stale: bool,
    #[serde(default)]
    pub price_thin: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub score: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub score_unit: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub alternatives: Vec<AdviceRow>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extends: Option<String>,
}

impl Default for AdviceRow {
    fn default() -> Self {
        Self {
            lineage: false,
            item_key: String::new(),
            gives_up: Vec::new(),
            stat_losses: BTreeMap::new(),
            id: String::new(),
            kind: AdviceSection::Passives,
            title: String::new(),
            detail: String::new(),
            add_nodes: Vec::new(),
            remove_nodes: Vec::new(),
            points: 0,
            weapon_set: None,
            needs_points: 0,
            slot: None,
            replaces: None,
            art_key: None,
            dps_pct: 0.0,
            ehp_pct: 0.0,
            max_hit: MaxHitValues::default(),
            weakest_hit_pct: 0.0,
            conditional: false,
            assumes: Vec::new(),
            checked_options: Vec::new(),
            original: None,
            measured: true,
            immunity_lost: Vec::new(),
            immunity_gained: Vec::new(),
            cost: Vec::new(),
            price_ex: None,
            price_note: None,
            price_hour: None,
            price_stale: false,
            price_thin: false,
            score: None,
            score_unit: None,
            alternatives: Vec::new(),
            extends: None,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AdviceBaseline {
    pub survival_weapon_set: u8,
    pub dps: f64,
    pub dps_metric_label: String,
    pub dps_unavailable: bool,
    pub ehp: f64,
    pub max_hits: MaxHitValues,
    pub immune: Vec<String>,
    pub weakest: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PointsSummary {
    pub used: i32,
    pub available: i32,
    pub ascendancy_used: i32,
    pub ascendancy_available: i32,
    pub secondary_ascendancy_used: i32,
    pub secondary_ascendancy_available: i32,
    pub weapon_set_count: u8,
    pub weapon_set1_used: i32,
    pub weapon_set2_used: i32,
    pub weapon_set3_used: i32,
    pub weapon_set_available: i32,
    pub weapon_set1_free: i32,
    pub weapon_set2_free: i32,
    pub weapon_set3_free: i32,
    pub estimated: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AdviceLoadMeta {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub baseline: Option<AdviceBaseline>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plain_summary: Option<Box<crate::model::PobCalcSummary>>,
    pub weapon_sets_with_items: Vec<u8>,
    pub character_level: u32,
    pub passive_delta: PassiveDeltaReport,
    pub rejected_conditions: Vec<String>,
    pub baseline_problems: Vec<String>,
    pub focus_names: Vec<String>,
    pub allocated_nodes: BTreeMap<u32, u8>,
    pub requirements: BTreeMap<String, i32>,
    pub warnings: Vec<String>,
    pub mana_unreserved: f64,
    pub life_unreserved: f64,
    pub build_token: String,
    pub tree_version: String,
    pub focus_skills: Vec<usize>,
    pub rejected_focus_skills: Vec<serde_json::Value>,
    pub unknown_attribute_nodes: Vec<u32>,
    pub conditions: Vec<AdviceCondition>,
    pub points_available: i32,
    pub points: PointsSummary,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdviceResponse {
    pub character_level: u32,
    pub passive_delta: PassiveDeltaReport,
    pub rejected_conditions: Vec<String>,
    pub baseline_problems: Vec<String>,
    pub focus_names: Vec<String>,
    pub runtime_version: String,
    pub tree_version: String,
    #[serde(default)]
    pub build_token: String,
    pub section: AdviceSection,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub objective: Option<AdviceObjective>,
    pub focus_skills: Vec<usize>,
    #[serde(default)]
    pub rejected_focus_skills: Vec<serde_json::Value>,
    pub unknown_attribute_nodes: Vec<u32>,
    pub conditions: Vec<AdviceCondition>,
    pub rows: Vec<AdviceRow>,
    #[serde(default)]
    pub conditional_rows: Vec<AdviceRow>,
    #[serde(default)]
    pub unmeasured_rows: Vec<AdviceRow>,
    pub next_cursor: Option<usize>,
    pub done: bool,
    pub baseline: AdviceBaseline,
    pub points_available: i32,
    pub points: PointsSummary,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub section_note: Option<String>,
    #[serde(default)]
    pub dropped_legality: usize,
    pub calcs: usize,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PriceItem {
    pub ex: f64,
    pub low: f64,
    pub high: f64,
    pub volume: f64,
    pub thin: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hour: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PriceSnapshot {
    pub league: String,
    pub slug: String,
    pub hour: String,
    pub divine_in_exalts: f64,
    pub items: BTreeMap<String, PriceItem>,
}

pub fn sanitize_baseline(mut baseline: AdviceBaseline) -> AdviceBaseline {
    baseline.dps = finite(baseline.dps).max(0.0);
    baseline.ehp = finite(baseline.ehp).max(0.0);
    baseline.max_hits.sanitize();
    if baseline.dps_metric_label.trim().is_empty() {
        baseline.dps_metric_label = "Full DPS".to_owned();
    }
    if DamageType::parse(&baseline.weakest).is_none()
        || baseline
            .immune
            .iter()
            .any(|name| name.eq_ignore_ascii_case(&baseline.weakest))
    {
        let mut best: Option<(DamageType, f64)> = None;
        for kind in DamageType::all() {
            if baseline
                .immune
                .iter()
                .any(|name| name.eq_ignore_ascii_case(kind.as_str()))
            {
                continue;
            }
            let val = baseline.max_hits.get(kind);
            if best.is_none_or(|(_, cur)| val < cur) {
                best = Some((kind, val));
            }
        }
        baseline.weakest = best
            .map(|(k, _)| k)
            .unwrap_or_else(|| baseline.max_hits.weakest().0)
            .as_str()
            .to_owned();
    }
    baseline
}

pub fn sanitize_row(mut row: AdviceRow) -> AdviceRow {
    row.dps_pct = finite(row.dps_pct);
    row.ehp_pct = finite(row.ehp_pct);
    row.max_hit.sanitize();
    row.weakest_hit_pct = finite(row.weakest_hit_pct);
    let game = GameData::get();
    if row.kind == AdviceSection::Runes && row.art_key.is_none() {
        row.art_key = crate::builds::art_slug("item", &row.title, "png");
    }
    if row.kind == AdviceSection::Supports && row.art_key.is_none() {
        row.art_key = resolve_gem_art_key(game, &row.title);
    }
    if row.kind.is_priced() {
        for cost in &mut row.cost {
            if !cost.item_id.is_empty()
                && !cost.item_id.starts_with("Metadata/")
                && let Some(meta_id) = game.currency_id_by_name(&cost.item_id)
            {
                cost.item_id = meta_id.to_owned();
            }
        }
        if row.kind == AdviceSection::Runes
            && row.cost.is_empty()
            && let Some(meta_id) = game.currency_id_by_name(&row.title)
        {
            row.cost.push(AdviceCost {
                item_id: meta_id.to_owned(),
                qty: 1,
            });
        }
    }
    row
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = year - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = month + if month > 2 { -3 } else { 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn parse_iso_unix_secs(raw: &str) -> Option<i64> {
    let s = raw.trim();
    if s.len() < 19 || !s.is_ascii() {
        return None;
    }
    let bytes = s.as_bytes();
    if bytes[4] != b'-'
        || bytes[7] != b'-'
        || (bytes[10] != b'T' && bytes[10] != b' ')
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return None;
    }
    let year: i64 = s[0..4].parse().ok()?;
    let month: i64 = s[5..7].parse().ok()?;
    let day: i64 = s[8..10].parse().ok()?;
    let hour: i64 = s[11..13].parse().ok()?;
    let minute: i64 = s[14..16].parse().ok()?;
    let second: i64 = s[17..19].parse().ok()?;
    if !(1..=12).contains(&month)
        || day < 1
        || day > days_from_civil(year, month + 1, 1) - days_from_civil(year, month, 1)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=60).contains(&second)
    {
        return None;
    }
    let mut rest = &s[19..];
    if let Some(after_dot) = rest.strip_prefix('.') {
        let digits = after_dot.bytes().take_while(u8::is_ascii_digit).count();
        if digits == 0 {
            return None;
        }
        rest = &after_dot[digits..];
    }
    let offset_secs = if rest.is_empty() || rest.eq_ignore_ascii_case("Z") {
        0_i64
    } else if (rest.starts_with('+') || rest.starts_with('-')) && rest.len() == 6 {
        let sign = if rest.starts_with('-') { -1_i64 } else { 1_i64 };
        let oh: i64 = rest[1..3].parse().ok()?;
        let om: i64 = rest[4..6].parse().ok()?;
        if rest.as_bytes()[3] != b':' || !(0..=23).contains(&oh) || !(0..=59).contains(&om) {
            return None;
        }
        sign * (oh * 3600 + om * 60)
    } else {
        return None;
    };
    let days = days_from_civil(year, month, day);
    Some(days * 86_400 + hour * 3600 + minute * 60 + second - offset_secs)
}

fn resolve_price_ex(
    row: &mut AdviceRow,
    section: AdviceSection,
    prices: Option<&PriceSnapshot>,
    now_secs: i64,
) {
    row.price_hour = None;
    row.price_stale = false;
    row.price_thin = false;
    if !section.is_priced() {
        row.price_ex = None;
        row.price_note = None;
        return;
    }
    if row.cost.is_empty() {
        row.price_ex = None;
        row.price_note = Some("No price".to_owned());
        return;
    }
    let Some(snapshot) = prices else {
        row.price_ex = None;
        row.price_note = Some("No price".to_owned());
        return;
    };
    let mut total = 0.0_f64;
    let mut thin = false;
    let mut stale = false;
    let mut unknown_age = false;
    let mut oldest_ts: Option<i64> = None;
    let mut oldest_hour: Option<String> = None;
    for item in &row.cost {
        if item.qty == 0 {
            continue;
        }
        let Some(entry) = snapshot.items.get(&item.item_id) else {
            row.price_ex = None;
            row.price_note = Some("No price".to_owned());
            return;
        };
        let ex = finite(entry.ex);
        if ex <= 0.0 {
            row.price_ex = None;
            row.price_note = Some("No price".to_owned());
            return;
        }
        total += ex * f64::from(item.qty);
        if entry.thin {
            thin = true;
        }
        let hour_str = entry
            .hour
            .as_deref()
            .filter(|h| !h.trim().is_empty())
            .or_else(|| (!snapshot.hour.trim().is_empty()).then_some(snapshot.hour.as_str()));
        if let Some(h) = hour_str
            && let Some(ts) = parse_iso_unix_secs(h)
        {
            if now_secs.saturating_sub(ts) > STALE_PRICE_SECS {
                stale = true;
            }
            if oldest_ts.is_none_or(|prev| ts < prev) {
                oldest_ts = Some(ts);
                oldest_hour = Some(h.to_owned());
            }
        } else {
            unknown_age = true;
            stale = true;
        }
    }
    if total > 0.0 && total.is_finite() {
        row.price_ex = Some(total);
        row.price_hour = oldest_hour;
        row.price_stale = stale;
        row.price_thin = thin;
        row.price_note = match (stale, thin) {
            _ if unknown_age => Some("Price age unknown".to_owned()),
            (true, true) => Some("Old price (>24h), thin market".to_owned()),
            (true, false) => Some("Old price (>24h)".to_owned()),
            (false, true) => Some("Thin market".to_owned()),
            (false, false) => None,
        };
    } else {
        row.price_ex = None;
        row.price_note = Some("No price".to_owned());
    }
}

fn rune_family(row: &AdviceRow) -> (&str, &str) {
    let socket = row.id.rsplit_once(':').map_or("", |(socket, _)| socket);
    let name = ["Lesser ", "Greater ", "Perfect "]
        .into_iter()
        .find_map(|prefix| row.title.strip_prefix(prefix))
        .unwrap_or(&row.title);
    (socket, name)
}

fn extra_gain(short: f64, long: f64) -> f64 {
    finite((long - short) * 100.0 / (100.0 + short))
}

fn sort_scored(mut scored: Vec<(f64, f64, AdviceRow)>) -> Vec<AdviceRow> {
    scored.sort_by(|(score, gain, a), (other_score, other_gain, b)| {
        a.needs_points
            .cmp(&b.needs_points)
            .then_with(|| other_score.total_cmp(score))
            .then_with(|| other_gain.total_cmp(gain))
            .then_with(|| a.points.cmp(&b.points))
            .then_with(|| a.title.cmp(&b.title))
            .then_with(|| a.id.cmp(&b.id))
    });
    let mut rows: Vec<AdviceRow> = Vec::new();
    for (_, _, mut row) in scored {
        match row.kind {
            AdviceSection::Runes => {
                if let Some(best) = rows
                    .iter_mut()
                    .find(|r| rune_family(r) == rune_family(&row))
                {
                    best.alternatives.push(row);
                    continue;
                }
            }
            AdviceSection::Refunds => {
                if rows.iter().any(|r| {
                    row.remove_nodes
                        .iter()
                        .any(|id| r.remove_nodes.contains(id))
                }) {
                    continue;
                }
            }
            AdviceSection::Passives => {
                if let Some(short) = rows
                    .iter()
                    .filter(|r| {
                        r.weapon_set == row.weapon_set
                            && r.add_nodes.len() < row.add_nodes.len()
                            && r.add_nodes.iter().all(|id| row.add_nodes.contains(id))
                    })
                    .max_by_key(|r| r.add_nodes.len())
                {
                    row.extends = Some(short.id.clone());
                    row.detail.push_str(&format!(
                        " · Beyond {} ({} more {}) DPS {:+.2}%, EHP {:+.2}%, weakest hit {:+.2}%",
                        short.title,
                        row.add_nodes.len() - short.add_nodes.len(),
                        if row.add_nodes.len() == short.add_nodes.len() + 1 {
                            "node"
                        } else {
                            "nodes"
                        },
                        extra_gain(short.dps_pct, row.dps_pct),
                        extra_gain(short.ehp_pct, row.ehp_pct),
                        extra_gain(short.weakest_hit_pct, row.weakest_hit_pct)
                    ));
                }
            }
            _ => {}
        }
        rows.push(row);
    }
    rows
}

pub fn survival_target_type(
    baseline: &AdviceBaseline,
    death_counts: &DeathTypeCounts,
) -> DamageType {
    death_counts
        .dominant_death_type()
        .or_else(|| DamageType::parse(&baseline.weakest))
        .unwrap_or_else(|| baseline.max_hits.weakest().0)
}

pub fn objective_gain(
    row: &AdviceRow,
    objective: AdviceObjective,
    target: Option<DamageType>,
) -> f64 {
    let survival = row.ehp_pct + target.map_or(row.weakest_hit_pct, |kind| row.max_hit.get(kind));
    match objective {
        AdviceObjective::Damage => row.dps_pct,
        AdviceObjective::Survival => survival,
        AdviceObjective::Balanced => row.dps_pct + 0.5 * survival,
    }
}

pub fn partition_and_rank_rows_at(
    section: AdviceSection,
    rows: Vec<AdviceRow>,
    objective: AdviceObjective,
    _baseline: &AdviceBaseline,
    death_counts: &DeathTypeCounts,
    prices: Option<&PriceSnapshot>,
    now_secs: i64,
) -> (Vec<AdviceRow>, Vec<AdviceRow>, Vec<AdviceRow>) {
    let target = death_counts.dominant_death_type();
    let mut main_scored: Vec<(f64, f64, AdviceRow)> = Vec::new();
    let mut conditional_scored: Vec<(f64, f64, AdviceRow)> = Vec::new();
    let mut unmeasured: Vec<AdviceRow> = Vec::new();
    for raw in rows {
        let mut row = sanitize_row(raw);
        if !row.measured {
            unmeasured.push(row);
            continue;
        }
        let is_conditional = row.conditional || !row.assumes.is_empty();
        if !row.immunity_lost.is_empty()
            && section != AdviceSection::Refunds
            && objective != AdviceObjective::Damage
        {
            continue;
        }
        let gain = objective_gain(&row, objective, target);
        if section != AdviceSection::Refunds && gain <= NET_LOSS_EPSILON {
            continue;
        }
        resolve_price_ex(&mut row, section, prices, now_secs);
        let (score, unit) = if section.is_per_point() {
            (gain / f64::from(row.points.max(1)), "pct_per_point")
        } else {
            let confidence = if row.price_stale || row.price_thin {
                0.95
            } else {
                1.0
            };
            (confidence * gain, "pct")
        };
        row.score = Some(score);
        row.score_unit = Some(unit.to_owned());
        if is_conditional {
            conditional_scored.push((score, gain, row));
        } else {
            main_scored.push((score, gain, row));
        }
    }
    (
        sort_scored(main_scored),
        sort_scored(conditional_scored),
        unmeasured,
    )
}

pub fn partition_and_rank_rows(
    section: AdviceSection,
    rows: Vec<AdviceRow>,
    objective: AdviceObjective,
    baseline: &AdviceBaseline,
    death_counts: &DeathTypeCounts,
    prices: Option<&PriceSnapshot>,
) -> (Vec<AdviceRow>, Vec<AdviceRow>, Vec<AdviceRow>) {
    let now_secs = crate::pob_calc::now_ms() / 1000;
    partition_and_rank_rows_at(
        section,
        rows,
        objective,
        baseline,
        death_counts,
        prices,
        now_secs,
    )
}

pub fn rank_rows(
    section: AdviceSection,
    rows: Vec<AdviceRow>,
    objective: AdviceObjective,
    baseline: &AdviceBaseline,
    death_counts: &DeathTypeCounts,
    prices: Option<&PriceSnapshot>,
) -> Vec<AdviceRow> {
    partition_and_rank_rows(section, rows, objective, baseline, death_counts, prices).0
}
