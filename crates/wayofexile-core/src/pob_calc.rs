use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::advice::{
    AdviceLoadMeta, AdviceLoadOptions, AdviceResponse, AdviceSection, PassiveDeltaInput,
};
use crate::builds::resolve_gem_art_key;
use crate::error::{Error, Result};
use crate::game_data::GameData;
use crate::import::decode_pob_code;
use crate::model::{ItemVerdict, PobCalcSummary, PobItemImpact, PobTip};

const ELE_RES_CAP: f64 = 75.0;
const LOW_HIT_CHANCE: f64 = 95.0;
const SPARE_SPIRIT_THRESHOLD: f64 = 30.0;
const UPGRADE_DPS_PCT: f64 = 2.0;
const UPGRADE_EHP_PCT: f64 = 3.0;
const MINOR_LOSS_PCT: f64 = -3.0;
const RESIST_EPSILON: f64 = 0.05;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RawItemDelta {
    pub slot: String,
    pub dps_metric_label: String,
    pub focus_names: Vec<String>,
    pub dps_delta: f64,
    pub dps_delta_pct: f64,
    pub ehp_delta: f64,
    pub ehp_delta_pct: f64,
    pub life_delta: f64,
    pub es_delta: f64,
    pub armour_delta: f64,
    pub evasion_delta: f64,
    pub spirit_delta: f64,
    pub fire_res_delta: f64,
    pub cold_res_delta: f64,
    pub lightning_res_delta: f64,
    pub chaos_res_delta: f64,
    pub fire_res_after: f64,
    pub cold_res_after: f64,
    pub lightning_res_after: f64,
    pub chaos_res_after: f64,
    pub fire_res_max_before: f64,
    pub cold_res_max_before: f64,
    pub lightning_res_max_before: f64,
    pub fire_res_max: f64,
    pub cold_res_max: f64,
    pub lightning_res_max: f64,
    pub missing_fire_res: f64,
    pub missing_cold_res: f64,
    pub missing_lightning_res: f64,
    pub str_delta: f64,
    pub dex_delta: f64,
    pub int_delta: f64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EquipmentLoad {
    pub options: crate::model::PobCalcOptions,
    pub needs_summary: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "cmd", rename_all = "snake_case")]
pub enum WorkerRequest {
    Ping,
    Load {
        xml: String,
        #[serde(default, alias = "characterLevel")]
        level: Option<serde_json::Value>,
        #[serde(default)]
        source: String,
        #[serde(default, alias = "weaponSet")]
        weapon_set: Option<u8>,
        #[serde(default, alias = "skillGroup")]
        skill_group: Option<usize>,
        #[serde(default, alias = "bossMode")]
        boss_mode: String,
        #[serde(default, alias = "adviceMode")]
        advice_mode: bool,
        #[serde(default)]
        equipment: Option<Box<EquipmentLoad>>,
        #[serde(default)]
        slow: bool,
        #[serde(default, alias = "focusSkills")]
        focus_skills: Vec<serde_json::Value>,
        #[serde(default)]
        conditions: std::collections::BTreeMap<String, serde_json::Value>,
        #[serde(default, alias = "passiveDelta")]
        passive_delta: Box<PassiveDeltaInput>,
    },
    CompareItem {
        #[serde(alias = "rawText")]
        raw_text: String,
    },
    Advise {
        section: AdviceSection,
        #[serde(default)]
        cursor: usize,
        #[serde(default, alias = "buildToken")]
        build_token: Option<String>,
        #[serde(default)]
        interactive: bool,
    },
    Quit,
}

impl WorkerRequest {
    pub fn advice_options(
        advice_mode: bool,
        level: Option<serde_json::Value>,
        slow: bool,
        focus_skills: Vec<serde_json::Value>,
        conditions: std::collections::BTreeMap<String, serde_json::Value>,
        passive_delta: PassiveDeltaInput,
    ) -> AdviceLoadOptions {
        let mut opts = AdviceLoadOptions {
            advice_mode,
            slow,
            passive_delta,
            ..AdviceLoadOptions::default()
        };
        if let Some(value) = level {
            opts.level = value
                .as_u64()
                .and_then(|n| u32::try_from(n).ok())
                .filter(|n| (1..=100).contains(n));
            if opts.level.is_none() {
                opts.rejected_conditions.push("level".into());
            }
        }
        for value in focus_skills {
            if let Some(index) = value.as_u64().and_then(|n| usize::try_from(n).ok()) {
                opts.focus_skills.push(index);
            } else {
                opts.rejected_focus_skills.push(value);
            }
        }
        for (key, value) in conditions {
            if let Ok(condition) = serde_json::from_value(value) {
                opts.conditions.insert(key, condition);
            } else {
                opts.rejected_conditions.push(key);
            }
        }
        opts
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerResponse {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub calc: Option<PobCalcSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compare: Option<PobItemImpact>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub advice_meta: Option<AdviceLoadMeta>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub advice: Option<AdviceResponse>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub boot_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub elapsed_ms: Option<u64>,
}

impl WorkerResponse {
    pub fn err(message: impl Into<String>) -> Self {
        Self {
            ok: false,
            error: Some(message.into()),
            runtime_version: None,
            calc: None,
            compare: None,
            advice_meta: None,
            advice: None,
            boot_ms: None,
            elapsed_ms: None,
        }
    }
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| {
            i64::try_from(duration.as_millis()).unwrap_or(i64::MAX)
        })
}

pub fn finite(value: f64) -> f64 {
    if value.is_finite() { value } else { 0.0 }
}

fn finite_non_neg(value: f64) -> f64 {
    finite(value).max(0.0)
}

pub fn normalize_boss_mode(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "" => "",
        "none" => "None",
        "boss" => "Boss",
        "pinnacle" => "Pinnacle",
        "uber" => "Uber",
        _ => "",
    }
}

pub fn decode_build_input(raw: &str) -> Result<String> {
    let trimmed = raw.trim_start_matches('\u{feff}').trim();
    if trimmed.is_empty() {
        return Err(Error::message("PoB2 build input is empty."));
    }
    if trimmed.starts_with("<PathOfBuilding2")
        || (trimmed.starts_with("<?xml") && trimmed.contains("<PathOfBuilding2"))
    {
        return Ok(trimmed.to_owned());
    }
    decode_pob_code(trimmed)
}

pub fn runtime_version(dir: &std::path::Path) -> Option<String> {
    let text = std::fs::read_to_string(dir.join("manifest.xml"))
        .or_else(|_| std::fs::read_to_string(dir.parent().unwrap_or(dir).join("manifest.xml")))
        .ok()?;
    let doc = roxmltree::Document::parse(&text).ok()?;
    doc.descendants()
        .find(|n| n.has_tag_name("Version"))?
        .attribute("number")
        .map(str::to_owned)
}

pub fn sanitize_summary(mut summary: PobCalcSummary) -> PobCalcSummary {
    summary.combined_dps = finite(summary.combined_dps);
    summary.total_dps = finite(summary.total_dps);
    let game = GameData::get();
    let mut total_gem_dps = 0.0_f64;
    for skill in &mut summary.skills_dps {
        skill.combined_dps = finite_non_neg(skill.combined_dps);
        skill.hit_dps = finite_non_neg(skill.hit_dps);
        skill.dot_dps = finite_non_neg(skill.dot_dps);
        skill.minion_dps = finite_non_neg(skill.minion_dps);
        skill.average_damage = finite_non_neg(skill.average_damage);
        skill.speed = finite_non_neg(skill.speed);
        skill.crit_chance = finite_non_neg(skill.crit_chance);
        skill.hit_chance = finite_non_neg(skill.hit_chance);
        skill.mana_cost = finite_non_neg(skill.mana_cost);
        if skill.art_key.is_none() {
            skill.art_key = resolve_gem_art_key(game, &skill.name)
                .or_else(|| resolve_gem_art_key(game, &skill.label));
        }
        if skill.enabled && skill.calculated && skill.combined_dps > 0.0 {
            total_gem_dps += skill.combined_dps;
        }
    }
    summary.total_gem_dps = total_gem_dps;
    summary.total_gem_dps_incomplete = summary
        .skills_dps
        .iter()
        .any(|skill| skill.enabled && !skill.calculated);
    for skill in &mut summary.skills_dps {
        skill.dps_share_pct =
            if skill.enabled && skill.calculated && total_gem_dps > 0.0 && skill.combined_dps > 0.0
            {
                (skill.combined_dps / total_gem_dps * 100.0).clamp(0.0, 100.0)
            } else {
                0.0
            };
    }
    summary.hit_dps = finite(summary.hit_dps);
    summary.dot_dps = finite(summary.dot_dps);
    summary.full_dps = finite(summary.full_dps);
    if summary.dps_metric_label.trim().is_empty() {
        summary.dps_metric_label = if summary.full_dps > 0.0 {
            "Full DPS".to_owned()
        } else {
            "Combined DPS".to_owned()
        };
    }
    summary.average_damage = finite(summary.average_damage);
    summary.speed = finite(summary.speed);
    summary.crit_chance = finite(summary.crit_chance);
    summary.crit_multiplier = finite(summary.crit_multiplier);
    summary.hit_chance = finite(summary.hit_chance);
    summary.accuracy_hit_chance = finite(summary.accuracy_hit_chance);
    summary.mana_cost = finite(summary.mana_cost);
    summary.minion_dps = finite(summary.minion_dps);
    summary.life = finite(summary.life);
    summary.energy_shield = finite(summary.energy_shield);
    summary.mana = finite(summary.mana);
    summary.spirit = finite(summary.spirit);
    summary.spirit_unreserved = finite(summary.spirit_unreserved);
    summary.armour = finite(summary.armour);
    summary.evasion = finite(summary.evasion);
    summary.block_chance = finite(summary.block_chance);
    summary.ehp = finite(summary.ehp);
    summary.phys_max_hit = finite(summary.phys_max_hit);
    summary.fire_max_hit = finite(summary.fire_max_hit);
    summary.cold_max_hit = finite(summary.cold_max_hit);
    summary.lightning_max_hit = finite(summary.lightning_max_hit);
    summary.chaos_max_hit = finite(summary.chaos_max_hit);
    summary.fire_res = finite(summary.fire_res);
    summary.fire_res_over_cap = finite(summary.fire_res_over_cap);
    summary.fire_res_max = normalize_res_cap(summary.fire_res_max);
    summary.missing_fire_res = finite(summary.missing_fire_res).max(0.0);
    summary.cold_res = finite(summary.cold_res);
    summary.cold_res_over_cap = finite(summary.cold_res_over_cap);
    summary.cold_res_max = normalize_res_cap(summary.cold_res_max);
    summary.missing_cold_res = finite(summary.missing_cold_res).max(0.0);
    summary.lightning_res = finite(summary.lightning_res);
    summary.lightning_res_over_cap = finite(summary.lightning_res_over_cap);
    summary.lightning_res_max = normalize_res_cap(summary.lightning_res_max);
    summary.missing_lightning_res = finite(summary.missing_lightning_res).max(0.0);
    summary.chaos_res = finite(summary.chaos_res);
    summary.chaos_res_over_cap = finite(summary.chaos_res_over_cap);
    summary.chaos_res_max = normalize_res_cap(summary.chaos_res_max);
    summary.strength = finite(summary.strength);
    summary.dexterity = finite(summary.dexterity);
    summary.intelligence = finite(summary.intelligence);
    summary.movement_speed_mod = finite(summary.movement_speed_mod);
    if summary.computed_ts_ms <= 0 {
        summary.computed_ts_ms = now_ms();
    }
    summary.tips = build_character_tips(&summary);
    summary
}

fn normalize_res_cap(raw: f64) -> f64 {
    let val = finite(raw);
    if val > 0.0 { val } else { ELE_RES_CAP }
}

pub fn build_character_tips(summary: &PobCalcSummary) -> Vec<PobTip> {
    let mut tips = Vec::new();
    let ele_resists = [
        (
            "Fire",
            summary.fire_res,
            normalize_res_cap(summary.fire_res_max),
            summary.missing_fire_res,
        ),
        (
            "Cold",
            summary.cold_res,
            normalize_res_cap(summary.cold_res_max),
            summary.missing_cold_res,
        ),
        (
            "Lightning",
            summary.lightning_res,
            normalize_res_cap(summary.lightning_res_max),
            summary.missing_lightning_res,
        ),
    ];
    let mut uncapped = 0_u8;
    for (name, value, cap, missing_raw) in ele_resists {
        if value + RESIST_EPSILON < cap {
            uncapped += 1;
            let missing = if missing_raw > 0.0 {
                missing_raw.ceil()
            } else {
                (cap - value).ceil()
            };
            tips.push(PobTip {
                tone: "danger".to_owned(),
                title: format!("{name} resistance uncapped"),
                detail: format!(
                    "{value:.0}% / {cap:.0}% — needs +{missing:.0}% {name} resistance."
                ),
                slot: None,
            });
        }
    }
    if uncapped == 0 {
        tips.push(PobTip {
            tone: "success".to_owned(),
            title: "Elemental resistances capped".to_owned(),
            detail: format!(
                "Fire {:.0}% / Cold {:.0}% / Lightning {:.0}%.",
                summary.fire_res, summary.cold_res, summary.lightning_res
            ),
            slot: None,
        });
    }
    if summary.chaos_res < 0.0 || (summary.ehp >= 12_000.0 && summary.chaos_res < 30.0) {
        tips.push(PobTip {
            tone: "pending".to_owned(),
            title: "Low Chaos resistance".to_owned(),
            detail: format!("Chaos resistance is {:.0}%.", summary.chaos_res),
            slot: None,
        });
    }
    if summary.is_attack
        && summary.accuracy_hit_chance > 0.0
        && summary.accuracy_hit_chance < LOW_HIT_CHANCE
    {
        let missing = 100.0 - summary.accuracy_hit_chance;
        tips.push(PobTip {
            tone: "pending".to_owned(),
            title: "Accuracy below 95%".to_owned(),
            detail: format!(
                "{:.1}% accuracy hit chance — missing {missing:.1}% of attacks.",
                summary.accuracy_hit_chance
            ),
            slot: None,
        });
    }
    if summary.spirit_unreserved < 0.0 {
        tips.push(PobTip {
            tone: "danger".to_owned(),
            title: "Spirit over-reserved".to_owned(),
            detail: format!(
                "{:.0} unreserved Spirit ({:.0} total).",
                summary.spirit_unreserved, summary.spirit
            ),
            slot: None,
        });
    } else if summary.spirit_unreserved >= SPARE_SPIRIT_THRESHOLD {
        tips.push(PobTip {
            tone: "accent".to_owned(),
            title: "Unreserved Spirit available".to_owned(),
            detail: format!(
                "{:.0} unreserved Spirit available for an aura or meta gem.",
                summary.spirit_unreserved
            ),
            slot: None,
        });
    }
    let pool = summary.life + summary.energy_shield;
    if pool > 0.0 && summary.phys_max_hit > 0.0 && summary.phys_max_hit < pool * 1.15 {
        tips.push(PobTip {
            tone: "pending".to_owned(),
            title: "Low physical max hit".to_owned(),
            detail: format!(
                "Phys max hit {} vs {} Life+ES pool.",
                format_abs(summary.phys_max_hit),
                format_abs(pool)
            ),
            slot: None,
        });
    }
    tips
}

fn format_abs(value: f64) -> String {
    let abs = value.abs();
    if abs >= 1_000_000.0 {
        format!("{:.2}M", abs / 1_000_000.0)
    } else if abs >= 10_000.0 {
        format!("{:.1}K", abs / 1_000.0)
    } else if abs >= 1_000.0 {
        format!("{:.2}K", abs / 1_000.0)
    } else {
        format!("{abs:.0}")
    }
}

fn format_compact(value: f64) -> String {
    let sign = if value < 0.0 { "-" } else { "+" };
    format!("{sign}{}", format_abs(value))
}

struct ResistChange {
    name: &'static str,
    before: f64,
    before_cap: f64,
    after: f64,
    after_cap: f64,
    delta: f64,
}

fn push_resist_tip(tips: &mut Vec<String>, change: ResistChange, breaks_cap: &mut bool) {
    let name = change.name;
    let after = change.after;
    let after_cap = change.after_cap;
    let delta = change.delta;
    let was_capped = change.before + RESIST_EPSILON >= change.before_cap;
    let now_capped = after + RESIST_EPSILON >= after_cap;
    if was_capped && !now_capped {
        if after + RESIST_EPSILON < change.before {
            *breaks_cap = true;
            tips.push(format!(
                "Drops {name} Res below {after_cap:.0}% (to {after:.0}%)"
            ));
        } else {
            tips.push(format!(
                "Max {name} Res {after_cap:.0}% (you have {after:.0}%)"
            ));
        }
    } else if !was_capped && now_capped {
        if delta.abs() >= 1.0 {
            tips.push(format!("Caps {name} Res ({delta:+.0}%)"));
        } else {
            tips.push(format!("Caps {name} Res (at {after:.0}%)"));
        }
    } else if delta.abs() >= 1.0 {
        tips.push(format!("{delta:+.0}% {name} Res (to {after:.0}%)"));
    }
}

pub fn classify_item_impact(raw: RawItemDelta) -> PobItemImpact {
    let dps_metric_label = if !raw.dps_metric_label.trim().is_empty() {
        raw.dps_metric_label
    } else {
        "Combined DPS".to_owned()
    };
    let dps_delta = finite(raw.dps_delta);
    let dps_delta_pct = finite(raw.dps_delta_pct);
    let ehp_delta = finite(raw.ehp_delta);
    let ehp_delta_pct = finite(raw.ehp_delta_pct);
    let life_delta = finite(raw.life_delta);
    let es_delta = finite(raw.es_delta);
    let armour_delta = finite(raw.armour_delta);
    let evasion_delta = finite(raw.evasion_delta);
    let spirit_delta = finite(raw.spirit_delta);
    let fire_res_delta = finite(raw.fire_res_delta);
    let cold_res_delta = finite(raw.cold_res_delta);
    let lightning_res_delta = finite(raw.lightning_res_delta);
    let chaos_res_delta = finite(raw.chaos_res_delta);
    let str_delta = finite(raw.str_delta);
    let dex_delta = finite(raw.dex_delta);
    let int_delta = finite(raw.int_delta);

    let mut tips = Vec::new();
    if !raw.focus_names.is_empty() {
        tips.push(format!(
            "{} for {}",
            dps_metric_label,
            raw.focus_names.join(", ")
        ));
    }
    if dps_delta.abs() >= 1.0 {
        tips.push(format!(
            "{dps_delta_pct:+.1}% {dps_metric_label} ({})",
            format_compact(dps_delta)
        ));
    }
    if ehp_delta.abs() >= 10.0 {
        tips.push(format!(
            "{} EHP ({ehp_delta_pct:+.1}%)",
            format_compact(ehp_delta)
        ));
    }
    if life_delta.abs() >= 1.0 {
        tips.push(format!("{life_delta:+.0} Life"));
    }
    if es_delta.abs() >= 1.0 {
        tips.push(format!("{es_delta:+.0} ES"));
    }
    if spirit_delta.abs() >= 1.0 {
        tips.push(format!("{spirit_delta:+.0} Spirit"));
    }

    let mut breaks_cap = false;
    push_resist_tip(
        &mut tips,
        ResistChange {
            name: "Fire",
            before: finite(raw.fire_res_after) - fire_res_delta,
            before_cap: normalize_res_cap(raw.fire_res_max_before),
            after: finite(raw.fire_res_after),
            after_cap: normalize_res_cap(raw.fire_res_max),
            delta: fire_res_delta,
        },
        &mut breaks_cap,
    );
    push_resist_tip(
        &mut tips,
        ResistChange {
            name: "Cold",
            before: finite(raw.cold_res_after) - cold_res_delta,
            before_cap: normalize_res_cap(raw.cold_res_max_before),
            after: finite(raw.cold_res_after),
            after_cap: normalize_res_cap(raw.cold_res_max),
            delta: cold_res_delta,
        },
        &mut breaks_cap,
    );
    push_resist_tip(
        &mut tips,
        ResistChange {
            name: "Lightning",
            before: finite(raw.lightning_res_after) - lightning_res_delta,
            before_cap: normalize_res_cap(raw.lightning_res_max_before),
            after: finite(raw.lightning_res_after),
            after_cap: normalize_res_cap(raw.lightning_res_max),
            delta: lightning_res_delta,
        },
        &mut breaks_cap,
    );
    if chaos_res_delta.abs() >= 1.0 {
        tips.push(format!(
            "{chaos_res_delta:+.0}% Chaos Res (to {:.0}%)",
            finite(raw.chaos_res_after)
        ));
    }

    let strong_dps_win = dps_delta_pct >= UPGRADE_DPS_PCT;
    let strong_ehp_win = ehp_delta_pct >= UPGRADE_EHP_PCT;
    let verdict = if (!breaks_cap && (strong_dps_win && ehp_delta_pct >= MINOR_LOSS_PCT))
        || (!breaks_cap && strong_ehp_win && dps_delta_pct >= MINOR_LOSS_PCT)
    {
        ItemVerdict::Upgrade
    } else if (dps_delta_pct < MINOR_LOSS_PCT && ehp_delta_pct <= 0.0)
        || (breaks_cap && dps_delta_pct < 10.0)
    {
        ItemVerdict::LowMatch
    } else if dps_delta_pct.abs() >= 0.5 || ehp_delta_pct.abs() >= 0.5 || breaks_cap {
        ItemVerdict::Sidegrade
    } else {
        ItemVerdict::Keep
    };

    PobItemImpact {
        slot: raw.slot,
        dps_metric_label,
        dps_delta,
        dps_delta_pct,
        ehp_delta,
        ehp_delta_pct,
        life_delta,
        es_delta,
        armour_delta,
        evasion_delta,
        spirit_delta,
        fire_res_delta,
        cold_res_delta,
        lightning_res_delta,
        chaos_res_delta,
        str_delta,
        dex_delta,
        int_delta,
        verdict,
        tips,
    }
}
