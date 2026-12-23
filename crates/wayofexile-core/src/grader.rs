use crate::model::{
    ActiveBuild, BuildFormat, BuildStep, ItemGrade, ItemRarity, ItemVerdict, ModMatch, StepKind,
};

const SECTION_SEPARATOR: &str = "--------";
const BASE_WEIGHT: f64 = 0.5;
const UPGRADE_MIN_PCT: u8 = 75;
const SIDEGRADE_MIN_PCT: u8 = 50;
const KEEP_MIN_PCT: u8 = 25;
const SKIPPED_PREFIXES: [&str; 8] = [
    "Requires",
    "Place into",
    "Right click",
    "Shift click",
    "Can be used",
    "Travel to",
    "Note:",
    "Grants Skill",
];
const SKIPPED_LINES: [&str; 8] = [
    "Corrupted",
    "Mirrored",
    "Unidentified",
    "Fractured Item",
    "Synthesised Item",
    "Split",
    "Twice Divined",
    "Desecrated Item",
];
const QUALIFIERS: [&str; 5] = ["pct", "increased", "reduced", "more", "less"];
const STOPWORDS: [&str; 12] = [
    "to", "of", "the", "a", "an", "and", "in", "your", "you", "per", "with", "for",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedItem {
    pub item_class: String,
    pub rarity: ItemRarity,
    pub name: String,
    pub base: String,
    pub item_level: Option<u8>,
    pub mods: Vec<String>,
}

pub fn looks_like_item(raw: &str) -> bool {
    raw.lines()
        .take(3)
        .any(|line| line.trim_start().starts_with("Item Class:"))
}

fn parse_rarity(value: &str) -> Option<ItemRarity> {
    match value.trim() {
        "Normal" => Some(ItemRarity::Normal),
        "Magic" => Some(ItemRarity::Magic),
        "Rare" => Some(ItemRarity::Rare),
        "Unique" => Some(ItemRarity::Unique),
        _ => None,
    }
}

fn strip_annotation(line: &str) -> &str {
    let trimmed = line.trim();
    if let Some(head) = trimmed.strip_suffix(')')
        && let Some((body, note)) = head.rsplit_once(" (")
        && !note.is_empty()
        && note.chars().all(|ch| ch.is_ascii_lowercase() || ch == ' ')
    {
        return body.trim_end();
    }
    trimmed
}

fn is_mod_line(line: &str) -> bool {
    !line.is_empty()
        && !line.starts_with('{')
        && !line.contains(": ")
        && !line.ends_with(':')
        && !SKIPPED_LINES.contains(&line)
        && !SKIPPED_PREFIXES
            .iter()
            .any(|prefix| line.starts_with(prefix))
        && line.chars().any(|ch| ch.is_ascii_alphabetic())
}

pub fn parse_item(raw: &str) -> Option<ParsedItem> {
    if !looks_like_item(raw) {
        return None;
    }
    let normalized = raw.replace("\r\n", "\n");
    let mut sections: Vec<Vec<&str>> = vec![Vec::new()];
    for line in normalized.lines().map(str::trim) {
        if line == SECTION_SEPARATOR {
            sections.push(Vec::new());
        } else if !line.is_empty()
            && let Some(current) = sections.last_mut()
        {
            current.push(line);
        }
    }
    let header = sections.first()?;
    let item_class = header
        .iter()
        .find_map(|line| line.strip_prefix("Item Class:"))?
        .trim()
        .to_owned();
    let rarity = header
        .iter()
        .find_map(|line| line.strip_prefix("Rarity:"))
        .and_then(parse_rarity)?;
    let names: Vec<&str> = header
        .iter()
        .copied()
        .skip_while(|line| !line.starts_with("Rarity:"))
        .skip(1)
        .collect();
    let name = (*names.first()?).to_owned();
    let base = match (rarity, names.get(1)) {
        (ItemRarity::Rare | ItemRarity::Unique, Some(base)) => (*base).to_owned(),
        _ => name.clone(),
    };
    let item_level = sections
        .iter()
        .flatten()
        .find_map(|line| line.strip_prefix("Item Level:"))
        .and_then(|value| value.trim().parse::<u8>().ok());
    let mods = sections
        .iter()
        .skip(1)
        .flatten()
        .filter(|line| is_mod_line(line))
        .map(|line| strip_annotation(line).to_owned())
        .collect();
    Some(ParsedItem {
        item_class,
        rarity,
        name,
        base,
        item_level,
        mods,
    })
}

fn first_number(line: &str) -> Option<f64> {
    let start = line.find(|ch: char| ch.is_ascii_digit())?;
    let tail = &line[start..];
    let end = tail
        .find(|ch: char| !(ch.is_ascii_digit() || ch == '.'))
        .unwrap_or(tail.len());
    tail[..end].trim_end_matches('.').parse().ok()
}

fn stem(word: &str) -> String {
    if word.len() > 3 && word.ends_with('s') && !word.ends_with("ss") {
        word[..word.len() - 1].to_owned()
    } else {
        word.to_owned()
    }
}

struct ModTokens {
    qualifiers: Vec<String>,
    core: Vec<String>,
}

fn tokens(line: &str) -> ModTokens {
    let lowered = line.to_lowercase().replace('%', " pct ");
    let mut words: Vec<String> = lowered
        .split(|ch: char| !ch.is_alphanumeric())
        .filter(|word| {
            !word.is_empty()
                && !word.bytes().all(|byte| byte.is_ascii_digit())
                && !STOPWORDS.contains(word)
        })
        .map(stem)
        .collect();
    words.sort_unstable();
    words.dedup();
    let (qualifiers, core) = words
        .into_iter()
        .partition(|word| QUALIFIERS.contains(&word.as_str()));
    ModTokens { qualifiers, core }
}

fn tokens_match(target: &ModTokens, actual: &ModTokens) -> bool {
    if target.core.is_empty() || actual.core.is_empty() || target.qualifiers != actual.qualifiers {
        return false;
    }
    let shared = target
        .core
        .iter()
        .filter(|token| actual.core.contains(token))
        .count();
    shared == target.core.len() || (shared == actual.core.len() && actual.core.len() >= 3)
}

fn value_credit(target: &str, actual: &str) -> f64 {
    match (first_number(target), first_number(actual)) {
        (Some(wanted), Some(found)) if wanted > 0.0 => (found / wanted).clamp(0.0, 1.0),
        _ => 1.0,
    }
}

fn normalize_label(text: &str) -> String {
    text.chars()
        .filter(char::is_ascii_alphanumeric)
        .collect::<String>()
        .to_ascii_lowercase()
}

fn slot_prefixes(item_class: &str) -> &'static [&'static str] {
    match normalize_label(item_class).as_str() {
        "bodyarmours" | "bodyarmour" => &["bodyarmour"],
        "helmets" | "helmet" => &["helm"],
        "gloves" => &["glove"],
        "boots" => &["boot"],
        "belts" | "belt" => &["belt"],
        "amulets" | "amulet" => &["amulet"],
        "rings" | "ring" => &["ring"],
        "lifeflasks" | "manaflasks" | "flasks" => &["flask"],
        "charms" => &["charm"],
        "foci" | "focus" | "quivers" | "bucklers" | "targes" => &["offhand", "weapon2"],
        class if class.ends_with("shields") => &["offhand", "weapon2"],
        "sceptres" | "wands" | "staves" | "bows" | "daggers" | "spears" | "flails"
        | "crossbows" | "talismans" | "quarterstaves" | "warstaves" | "claws" | "traps" => {
            &["weapon"]
        }
        class
            if ["swords", "axes", "maces"]
                .iter()
                .any(|kind| class.ends_with(kind)) =>
        {
            &["weapon"]
        }
        _ => &[],
    }
}

fn default_slot(item_class: &str) -> &'static str {
    match slot_prefixes(item_class).first() {
        Some(&"bodyarmour") => "BodyArmour",
        Some(&"helm") => "Helm",
        Some(&"glove") => "Gloves",
        Some(&"boot") => "Boots",
        Some(&"belt") => "Belt",
        Some(&"amulet") => "Amulet",
        Some(&"ring") => "Ring",
        Some(&"flask") => "Flask",
        Some(&"charm") => "Charm",
        Some(&"offhand") => "Offhand",
        Some(&"weapon") => "Weapon1",
        _ => "",
    }
}

fn step_fits_slot(step: &BuildStep, prefixes: &[&str]) -> bool {
    if step.kind != StepKind::Item {
        return false;
    }
    let label = normalize_label(&step.label);
    prefixes.is_empty() || prefixes.iter().any(|prefix| label.starts_with(prefix))
}

struct StepScore {
    percent: u8,
    matches: Vec<ModMatch>,
}

fn score_step(item: &ParsedItem, step: &BuildStep) -> StepScore {
    let item_tokens: Vec<(&String, ModTokens)> =
        item.mods.iter().map(|line| (line, tokens(line))).collect();
    let mut used = vec![false; item_tokens.len()];
    let base_matched =
        step.title.eq_ignore_ascii_case(&item.name) || step.title.eq_ignore_ascii_case(&item.base);
    let mut matches = vec![ModMatch {
        target: format!("Base: {}", step.title),
        actual: if base_matched {
            step.title.clone()
        } else {
            item.base.clone()
        },
        matched: base_matched,
    }];
    let mut earned = if base_matched { BASE_WEIGHT } else { 0.0 };
    let mut available = BASE_WEIGHT;
    for target in &step.mods {
        let target_tokens = tokens(target);
        let best = item_tokens
            .iter()
            .enumerate()
            .filter(|(index, (_, actual))| !used[*index] && tokens_match(&target_tokens, actual))
            .map(|(index, (line, _))| (index, *line, value_credit(target, line)))
            .max_by(|left, right| left.2.total_cmp(&right.2));
        available += 1.0;
        match best {
            Some((index, line, credit)) => {
                used[index] = true;
                earned += credit;
                matches.push(ModMatch {
                    target: target.clone(),
                    actual: line.clone(),
                    matched: true,
                });
            }
            None => matches.push(ModMatch {
                target: target.clone(),
                actual: String::new(),
                matched: false,
            }),
        }
    }
    let percent = (earned / available * 100.0).round().clamp(0.0, 100.0) as u8;
    StepScore { percent, matches }
}

fn verdict_for(percent: u8) -> ItemVerdict {
    if percent >= UPGRADE_MIN_PCT {
        ItemVerdict::Upgrade
    } else if percent >= SIDEGRADE_MIN_PCT {
        ItemVerdict::Sidegrade
    } else if percent >= KEEP_MIN_PCT {
        ItemVerdict::Keep
    } else {
        ItemVerdict::LowMatch
    }
}

fn equipped_slot_targets(equipped_slot: &str, format: BuildFormat) -> &'static [&'static str] {
    match equipped_slot {
        "Weapon 1" => &["weapon1", "weapon"],
        "Weapon 2" => {
            if format == BuildFormat::Pob2 {
                &["weapon2"]
            } else {
                &["offhand", "offhand1"]
            }
        }
        "Weapon 1 (Set 2)" => {
            if format == BuildFormat::Pob2 {
                &["weapon1swap"]
            } else {
                &["weapon2"]
            }
        }
        "Weapon 2 (Set 2)" => {
            if format == BuildFormat::Pob2 {
                &["weapon2swap"]
            } else {
                &["offhand2"]
            }
        }
        "Weapon 1 (Set 3)" => {
            if format == BuildFormat::Pob2 {
                &["weapon1set3"]
            } else {
                &["weapon3"]
            }
        }
        "Weapon 2 (Set 3)" => {
            if format == BuildFormat::Pob2 {
                &["weapon2set3"]
            } else {
                &["offhand3"]
            }
        }
        _ => &[],
    }
}

fn finish_grade(item: &ParsedItem, best: Option<(&BuildStep, StepScore)>) -> ItemGrade {
    let (slot, percent, matched_mods) = match best {
        Some((step, score)) => (step.label.clone(), score.percent, score.matches),
        None => (default_slot(&item.item_class).to_owned(), 0, Vec::new()),
    };
    ItemGrade {
        name: item.name.clone(),
        base: item.base.clone(),
        item_class: item.item_class.clone(),
        rarity: item.rarity,
        item_level: item.item_level,
        slot,
        score_pct: percent,
        verdict: verdict_for(percent),
        matched_mods,
    }
}

fn best_class_match<'a>(
    item: &ParsedItem,
    active: &'a ActiveBuild,
) -> Option<(&'a BuildStep, StepScore)> {
    let prefixes = slot_prefixes(&item.item_class);
    active
        .steps
        .iter()
        .filter(|step| step_fits_slot(step, prefixes))
        .map(|step| (step, score_step(item, step)))
        .max_by_key(|(_, score)| score.percent)
}

pub fn grade_equipped(
    item: &ParsedItem,
    build: Option<&ActiveBuild>,
    equipped_slot: &str,
) -> Option<ItemGrade> {
    let active = build?;
    let targets = equipped_slot_targets(equipped_slot, active.format);
    let best = if !targets.is_empty() {
        Some(
            active
                .steps
                .iter()
                .filter(|step| {
                    step.kind == StepKind::Item
                        && targets.contains(&normalize_label(&step.label).as_str())
                })
                .map(|step| (step, score_step(item, step)))
                .max_by_key(|(_, score)| score.percent)?,
        )
    } else {
        best_class_match(item, active)
    };
    Some(finish_grade(item, best))
}

pub fn grade(item: &ParsedItem, build: Option<&ActiveBuild>) -> ItemGrade {
    finish_grade(
        item,
        build.and_then(|active| best_class_match(item, active)),
    )
}

pub fn grade_text(raw: &str, build: Option<&ActiveBuild>) -> Option<ItemGrade> {
    parse_item(raw).map(|item| grade(&item, build))
}
