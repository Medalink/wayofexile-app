use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use roxmltree::{Document, Node};
use serde::{Deserialize, Deserializer};
use serde_json::Value;

use crate::error::{Error, Result};
use crate::game_data::{GameData, Gem};
use crate::grader;
use crate::import::{
    ImportedMaxrollBuild, extract_text_resources, format_maxroll_stat, maxroll_item_title,
    maxroll_slot_label, parse_level_range_hint, parse_pob_weapon_sets, suggest_vendor_regex,
    variant_family_key,
};
use crate::model::{
    ActiveBuild, BuildFormat, BuildStep, BuildSummary, GemGuide, GemProgression, LinkedCharacter,
    LinkedSkillGroup, PassiveAttribute, ReplacedStep, StepKind, SupportGemRef,
};

const MAX_WALK_DEPTH: u8 = 2;
const MAX_PASSIVE_PLAN_LEVEL: u8 = 80;
const ASCENDANCY_POINT_LEVELS: [u8; 8] = [20, 20, 30, 30, 45, 45, 60, 60];
const BUILD_PLANNER_FOLDER: &str = "BuildPlanner";
const GENERIC_ATTRIBUTE_NAME: &str = "Attribute";

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct RawBuild {
    author: Option<String>,
    link: Option<String>,
    ascendancy: Option<String>,
    name: Option<String>,
    inventory_slots: Vec<RawSlot>,
    #[serde(deserialize_with = "id_or_object")]
    passives: Vec<RawPassive>,
    #[serde(deserialize_with = "id_or_object")]
    skills: Vec<RawSkill>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct RawSlot {
    additional_text: Option<String>,
    inventory_id: Option<String>,
    #[serde(deserialize_with = "one_or_many")]
    level_interval: Vec<u32>,
    unique_name: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct RawPassive {
    id: String,
    additional_text: Option<Value>,
    #[serde(alias = "weaponSet")]
    weapon_set: Option<u8>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct RawSkill {
    id: String,
    #[serde(deserialize_with = "one_or_many")]
    level_interval: Vec<u32>,
    #[serde(deserialize_with = "id_or_object")]
    support_skills: Vec<RawSupport>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct RawSupport {
    id: String,
}

impl From<String> for RawPassive {
    fn from(id: String) -> Self {
        Self {
            id,
            ..Self::default()
        }
    }
}

impl From<String> for RawSkill {
    fn from(id: String) -> Self {
        Self {
            id,
            ..Self::default()
        }
    }
}

impl From<String> for RawSupport {
    fn from(id: String) -> Self {
        Self { id }
    }
}

#[derive(Deserialize)]
#[serde(untagged, expecting = "an id string or an object with an id")]
enum IdOrObject<T> {
    Id(String),
    Object(T),
}

fn id_or_object<'de, D, T>(deserializer: D) -> std::result::Result<Vec<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de> + From<String>,
{
    Ok(Vec::<IdOrObject<T>>::deserialize(deserializer)?
        .into_iter()
        .map(|entry| match entry {
            IdOrObject::Id(id) => T::from(id),
            IdOrObject::Object(value) => value,
        })
        .collect())
}

#[derive(Deserialize)]
#[serde(untagged, expecting = "a level number or a list of level numbers")]
enum OneOrMany {
    One(u32),
    Many(Vec<u32>),
}

fn one_or_many<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Vec<u32>, D::Error> {
    Ok(match OneOrMany::deserialize(deserializer)? {
        OneOrMany::One(level) => vec![level],
        OneOrMany::Many(levels) => levels,
    })
}

fn attribute_named(text: &str) -> Option<PassiveAttribute> {
    let mut found = None;
    for word in text.split(|ch: char| !ch.is_ascii_alphabetic()) {
        let choice = match word.to_ascii_lowercase().as_str() {
            "strength" | "str" => PassiveAttribute::Strength,
            "dexterity" | "dex" => PassiveAttribute::Dexterity,
            "intelligence" | "int" => PassiveAttribute::Intelligence,
            _ => continue,
        };
        if found.is_some_and(|seen| seen != choice) {
            return None;
        }
        found = Some(choice);
    }
    found
}

struct ItemDraft {
    label: String,
    title: String,
    sub: String,
    art_key: Option<String>,
    mods: Vec<String>,
    level: u8,
}

pub struct LoadedBuild {
    pub summary: BuildSummary,
    pub active: ActiveBuild,
}

struct CatalogEntry {
    stamp: (u64, i64),
    summary: BuildSummary,
    active: ActiveBuild,
}

#[derive(Default)]
pub struct BuildCatalog {
    entries: HashMap<PathBuf, CatalogEntry>,
}

impl BuildCatalog {
    pub fn refresh(
        &mut self,
        game: &GameData,
        docs_dir: Option<&Path>,
        pob_dir: Option<&Path>,
        imported_dir: Option<&Path>,
    ) -> Vec<BuildSummary> {
        let files = discover_build_files(docs_dir, pob_dir, imported_dir);
        let present: HashSet<&PathBuf> = files.iter().map(|(path, _)| path).collect();
        self.entries.retain(|path, _| present.contains(path));
        for (path, imported) in &files {
            let stamp = file_stamp(path);
            if let Some(existing) = self.entries.get_mut(path)
                && existing.stamp == stamp
            {
                existing.summary.imported = *imported;
                continue;
            }
            match load_build(game, path) {
                Ok(mut loaded) => {
                    loaded.summary.imported = *imported;
                    self.entries.insert(
                        path.clone(),
                        CatalogEntry {
                            stamp,
                            summary: loaded.summary,
                            active: loaded.active,
                        },
                    );
                }
                Err(_) => {
                    self.entries.remove(path);
                }
            }
        }
        let mut summaries: Vec<BuildSummary> = self
            .entries
            .values()
            .map(|entry| entry.summary.clone())
            .collect();
        summaries.sort_by(|left, right| {
            left.name
                .to_lowercase()
                .cmp(&right.name.to_lowercase())
                .then_with(|| left.path.cmp(&right.path))
        });
        summaries
    }

    pub fn active(&self, build_id: &str) -> Option<ActiveBuild> {
        self.entries
            .values()
            .find(|entry| entry.summary.id == build_id)
            .map(|entry| entry.active.clone())
    }

    pub fn path_for(&self, build_id: &str) -> Option<PathBuf> {
        self.entries
            .iter()
            .find(|(_, entry)| entry.summary.id == build_id)
            .map(|(path, _)| path.clone())
    }

    pub fn gem_progression(
        &self,
        active: &ActiveBuild,
        builds: &[BuildSummary],
    ) -> Option<GemProgression> {
        let current = builds.iter().find(|build| build.id == active.id)?;
        let (lo, hi) = parse_level_range_hint(&current.name)?;
        let family = variant_family_key(&current.name, current.source_url.as_deref());
        let mut guides = GemProgression {
            from: lo,
            to: hi,
            previous: None,
            next: None,
        };
        for candidate in builds {
            let Some((from, to)) = parse_level_range_hint(&candidate.name) else {
                continue;
            };
            let adjacent = if to.checked_add(1) == Some(lo) {
                &mut guides.previous
            } else if hi.checked_add(1) == Some(from) {
                &mut guides.next
            } else {
                continue;
            };
            if adjacent.is_some()
                || family.is_none()
                || variant_family_key(&candidate.name, candidate.source_url.as_deref()) != family
            {
                continue;
            }
            if let Some(entry) = self.entries.values().find(|e| e.summary.id == candidate.id) {
                let skills = entry
                    .active
                    .steps
                    .iter()
                    .filter(|s| s.kind == StepKind::Skill)
                    .cloned()
                    .collect();
                *adjacent = Some(GemGuide { from, to, skills });
            }
        }
        Some(guides)
    }
}

pub fn scan_builds(
    game: &GameData,
    docs_dir: Option<&Path>,
    pob_dir: Option<&Path>,
) -> Vec<BuildSummary> {
    BuildCatalog::default().refresh(game, docs_dir, pob_dir, None)
}

fn file_stamp(path: &Path) -> (u64, i64) {
    let Ok(meta) = fs::metadata(path) else {
        return (0, 0);
    };
    let modified = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .and_then(|elapsed| i64::try_from(elapsed.as_millis()).ok())
        .unwrap_or(0);
    (meta.len(), modified)
}

fn has_extension(path: &Path, wanted: &str) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case(wanted))
}

fn collect_xml_files(dir: &Path, depth: u8, out: &mut Vec<PathBuf>) {
    let Ok(read) = fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<PathBuf> = read
        .filter_map(|entry| entry.ok().map(|e| e.path()))
        .collect();
    entries.sort();
    for path in entries {
        if path.is_dir() {
            if depth < MAX_WALK_DEPTH {
                collect_xml_files(&path, depth + 1, out);
            }
        } else if has_extension(&path, "xml") {
            out.push(path);
        }
    }
}

fn is_maxroll_file(path: &Path) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.to_ascii_lowercase().ends_with(".maxroll.json"))
}

fn discover_build_files(
    docs_dir: Option<&Path>,
    pob_dir: Option<&Path>,
    imported_dir: Option<&Path>,
) -> Vec<(PathBuf, bool)> {
    let mut files = Vec::new();
    if let Some(docs) = docs_dir {
        let planner = docs.join(BUILD_PLANNER_FOLDER);
        if let Ok(read) = fs::read_dir(planner) {
            let mut found: Vec<PathBuf> = read
                .filter_map(|entry| entry.ok().map(|e| e.path()))
                .filter(|path| path.is_file() && has_extension(path, "build"))
                .collect();
            found.sort();
            files.extend(found.into_iter().map(|path| (path, false)));
        }
    }
    if let Some(pob) = pob_dir {
        let mut found = Vec::new();
        collect_xml_files(pob, 0, &mut found);
        files.extend(found.into_iter().map(|path| (path, false)));
    }
    if let Some(imported) = imported_dir
        && let Ok(read) = fs::read_dir(imported)
    {
        let mut found: Vec<PathBuf> = read
            .filter_map(|entry| entry.ok().map(|e| e.path()))
            .filter(|path| {
                path.is_file()
                    && (has_extension(path, "build")
                        || has_extension(path, "xml")
                        || is_maxroll_file(path))
            })
            .collect();
        found.sort();
        files.extend(found.into_iter().map(|path| (path, true)));
    }
    files
}

fn fnv1a(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

pub fn build_id(path: &Path) -> String {
    let canonical = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let normalized = canonical
        .to_string_lossy()
        .replace('\\', "/")
        .to_lowercase();
    format!("{:016x}", fnv1a(&normalized))
}

fn read_text(path: &Path) -> Result<String> {
    let bytes =
        fs::read(path).map_err(|err| Error::io(format!("reading {}", path.display()), err))?;
    let text = String::from_utf8_lossy(&bytes);
    Ok(text.trim_start_matches('\u{feff}').to_owned())
}

pub fn short_hash(text: &str) -> String {
    format!("{:08x}", fnv1a(text) & 0xffff_ffff)
}

fn strip_hash_suffix(stem: &str) -> &str {
    let Some((head, tail)) = stem.rsplit_once("--") else {
        return stem;
    };
    if !head.is_empty()
        && tail.len() == 8
        && tail
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    {
        head
    } else {
        stem
    }
}

pub fn load_build(game: &GameData, path: &Path) -> Result<LoadedBuild> {
    let text = read_text(path)?;
    let id = build_id(path);
    let raw_stem = path
        .file_stem()
        .map(|stem| stem.to_string_lossy().into_owned())
        .unwrap_or_default();
    let fallback_name = strip_hash_suffix(&raw_stem).to_owned();
    let path_text = path.to_string_lossy().into_owned();
    let loaded = if has_extension(path, "xml") {
        load_pob_text(game, &text, id, path_text, fallback_name)?
    } else if is_maxroll_file(path) {
        let imported: ImportedMaxrollBuild = serde_json::from_str(&text)
            .map_err(|err| Error::json(format!("parsing {path_text}"), err))?;
        load_maxroll_value(game, &imported, id, path_text)?
    } else {
        load_planner_text(game, &text, id, path_text, fallback_name)?
    };
    Ok(loaded)
}

fn humanize_gem_id(id: &str) -> String {
    let tail = id.rsplit('/').next().unwrap_or(id);
    let tail = tail
        .strip_prefix("SkillGem")
        .or_else(|| tail.strip_prefix("SupportGem"))
        .unwrap_or(tail);
    let mut out = String::new();
    for (index, ch) in tail.chars().enumerate() {
        if index > 0 && ch.is_uppercase() {
            out.push(' ');
        }
        out.push(ch);
    }
    out
}

fn clamp_level(value: u32) -> u8 {
    u8::try_from(value.clamp(1, 100)).unwrap_or(100)
}

fn passive_plan_level(index: usize, total: usize, cap: u32) -> u8 {
    if total <= 1 {
        return 1;
    }
    let span = u64::from(cap.saturating_sub(1));
    let level = 1 + (index as u64 * span) / (total as u64 - 1);
    clamp_level(u32::try_from(level).unwrap_or(cap))
}

pub fn art_slug(prefix: &str, name: &str, ext: &str) -> Option<String> {
    let mut slug = String::new();
    let mut dash = false;
    for ch in name.chars() {
        if ch.is_ascii_alphanumeric() {
            if dash && !slug.is_empty() {
                slug.push('-');
            }
            slug.push(ch.to_ascii_lowercase());
            dash = false;
        } else {
            dash = true;
        }
    }
    (!slug.is_empty()).then(|| format!("{prefix}-{slug}.{ext}"))
}

fn gem_ref(game: &GameData, id: Option<&str>, name: Option<&str>) -> SupportGemRef {
    let gem: Option<&Gem> = id
        .and_then(|gem_id| game.gem_by_id(gem_id))
        .or_else(|| name.and_then(|gem_name| game.gem_by_name(gem_name)));
    match gem {
        Some(found) => SupportGemRef {
            art_key: found
                .art_key
                .clone()
                .or_else(|| art_slug("gem", &found.name, "png")),
            name: found.name.clone(),
        },
        None => {
            let display = name
                .map(str::to_owned)
                .unwrap_or_else(|| humanize_gem_id(id.unwrap_or_default()));
            SupportGemRef {
                art_key: art_slug("gem", &display, "png"),
                name: display,
            }
        }
    }
}

fn skill_step(
    game: &GameData,
    index: usize,
    gem_id: Option<&str>,
    gem_name: Option<&str>,
    planned_level: u32,
    supports: Vec<SupportGemRef>,
) -> BuildStep {
    let gem = gem_id
        .and_then(|id| game.gem_by_id(id))
        .or_else(|| gem_name.and_then(|name| game.gem_by_name(name)));
    let min_level = gem.map_or(1, |found| u32::from(found.min_level));
    let reference = gem_ref(game, gem_id, gem_name);
    let level = clamp_level(planned_level.max(min_level));
    BuildStep {
        id: format!("skill-{index}"),
        kind: StepKind::Skill,
        label: "Skill".to_owned(),
        level,
        title: reference.name,
        sub: if min_level > 1 {
            format!("Level {min_level} gem")
        } else {
            String::new()
        },
        art_key: reference.art_key,
        supports,
        mods: Vec::new(),
        passive_id: None,
        passive_graph_id: None,
        auto_ticked: false,
        auto_tick_reason: None,
        replaces: None,
    }
}

fn item_step(game: &GameData, index: usize, draft: ItemDraft) -> BuildStep {
    let base = game.base_items.get(&draft.title);
    let art_key = draft
        .art_key
        .or_else(|| base.and_then(|item| item.art_key.clone()))
        .or_else(|| art_slug("item", &draft.title, "png"));
    BuildStep {
        id: format!("item-{index}"),
        kind: StepKind::Item,
        label: draft.label,
        level: draft.level,
        title: draft.title,
        sub: if draft.sub.is_empty() {
            base.map(|item| item.item_class.clone()).unwrap_or_default()
        } else {
            draft.sub
        },
        art_key,
        supports: Vec::new(),
        mods: draft.mods,
        passive_id: None,
        passive_graph_id: None,
        auto_ticked: false,
        auto_tick_reason: None,
        replaces: None,
    }
}

struct PassivePlan<'a> {
    game: &'a GameData,
    total: usize,
    cap: u32,
    ascendancy_taken: usize,
}

impl PassivePlan<'_> {
    fn step(&mut self, index: usize, passive_id: &str) -> Option<BuildStep> {
        let passive = self.game.passives.get(passive_id)?;
        let is_ascendancy = passive.ascendancy.is_some();
        if !(passive.notable || passive.keystone) || passive_id.ends_with("Start") {
            return None;
        }
        let (label, level, sub) = if is_ascendancy {
            let slot = self.ascendancy_taken;
            self.ascendancy_taken += 1;
            let level = ASCENDANCY_POINT_LEVELS
                .get(slot)
                .copied()
                .unwrap_or(MAX_PASSIVE_PLAN_LEVEL);
            let sub = passive
                .ascendancy
                .as_deref()
                .and_then(|id| self.game.ascendancies.get(id))
                .cloned()
                .unwrap_or_default();
            ("Ascendancy", level, sub)
        } else {
            let label = if passive.keystone {
                "Keystone"
            } else {
                "Notable"
            };
            (
                label,
                passive_plan_level(index, self.total, self.cap),
                String::new(),
            )
        };
        Some(BuildStep {
            id: format!("passive-{index}"),
            kind: StepKind::Passive,
            label: label.to_owned(),
            level,
            title: passive.name.clone(),
            sub,
            art_key: passive
                .art_key
                .clone()
                .or_else(|| art_slug("pas", passive_id, "png")),
            supports: Vec::new(),
            mods: Vec::new(),
            passive_id: Some(passive_id.to_owned()),
            passive_graph_id: Some(passive.graph_id),
            auto_ticked: false,
            auto_tick_reason: None,
            replaces: None,
        })
    }
}

fn passive_steps(game: &GameData, ids: &[String], cap: u32) -> Vec<BuildStep> {
    let mut plan = PassivePlan {
        game,
        total: ids.len(),
        cap,
        ascendancy_taken: 0,
    };
    ids.iter()
        .enumerate()
        .filter_map(|(index, id)| plan.step(index, id))
        .collect()
}

fn order_steps(steps: &mut [BuildStep]) {
    let rank = |kind: StepKind| match kind {
        StepKind::Skill => 0_u8,
        StepKind::Item => 1,
        StepKind::Passive => 2,
    };
    steps.sort_by_key(|step| (step.level, rank(step.kind)));
}

fn strip_numbering(line: &str) -> &str {
    let trimmed = line.trim();
    match trimmed.split_once(". ") {
        Some((number, rest))
            if !number.is_empty() && number.bytes().all(|b| b.is_ascii_digit()) =>
        {
            rest.trim()
        }
        _ => trimmed,
    }
}

fn first_interval_level(interval: &[u32]) -> u32 {
    interval.first().copied().unwrap_or(1)
}

struct StepSpan {
    group: Option<String>,
    from: u32,
    to: Option<u32>,
}

impl StepSpan {
    fn new(group: Option<String>, interval: &[u32]) -> Self {
        Self {
            group,
            from: first_interval_level(interval),
            to: interval.get(1).copied(),
        }
    }
}

fn link_swaps(steps: &mut [BuildStep], spans: &[StepSpan]) {
    let links: Vec<(usize, usize)> = spans
        .iter()
        .enumerate()
        .filter_map(|(next, span)| {
            spans
                .iter()
                .enumerate()
                .filter(|(prev, earlier)| {
                    *prev != next
                        && earlier.group == span.group
                        && earlier.to.is_some_and(|to| {
                            (span.from.saturating_sub(1)..=span.from).contains(&to)
                        })
                })
                .max_by_key(|(_, earlier)| earlier.to)
                .map(|(prev, _)| (next, prev))
        })
        .collect();
    for (next, prev) in links {
        let replaced = ReplacedStep {
            title: steps[prev].title.clone(),
            art_key: steps[prev].art_key.clone(),
        };
        steps[next].replaces = Some(replaced);
    }
}

pub fn load_planner_text(
    game: &GameData,
    text: &str,
    id: String,
    path: String,
    fallback_name: String,
) -> Result<LoadedBuild> {
    let raw: RawBuild =
        serde_json::from_str(text).map_err(|err| Error::json(format!("parsing {path}"), err))?;
    if raw.skills.is_empty() && raw.passives.is_empty() && raw.inventory_slots.is_empty() {
        return Err(Error::message(format!(
            "{path} is not a Build Planner file"
        )));
    }
    let mut steps = Vec::new();
    let mut spans = Vec::new();
    for (index, skill) in raw.skills.iter().enumerate() {
        let supports = skill
            .support_skills
            .iter()
            .map(|support| gem_ref(game, Some(&support.id), None))
            .collect();
        steps.push(skill_step(
            game,
            index,
            Some(&skill.id),
            None,
            first_interval_level(&skill.level_interval),
            supports,
        ));
        spans.push(StepSpan::new(None, &skill.level_interval));
    }
    for (index, slot) in raw.inventory_slots.iter().enumerate() {
        let mut lines = slot
            .additional_text
            .as_deref()
            .unwrap_or_default()
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty());
        let first_line = lines.next().map(str::to_owned);
        let mods: Vec<String> = lines.map(|line| strip_numbering(line).to_owned()).collect();
        let (title, sub, base_name) = match (&slot.unique_name, first_line) {
            (Some(unique), base) => (unique.clone(), "Unique".to_owned(), base),
            (None, Some(line)) => (line, String::new(), None),
            (None, None) => continue,
        };
        let art_key = base_name
            .as_deref()
            .and_then(|base| game.unique_variant_art_key(&title, base))
            .map(str::to_owned);
        steps.push(item_step(
            game,
            index,
            ItemDraft {
                label: slot
                    .inventory_id
                    .clone()
                    .unwrap_or_else(|| "Item".to_owned()),
                title,
                sub,
                art_key,
                mods,
                level: clamp_level(first_interval_level(&slot.level_interval)),
            },
        ));
        spans.push(StepSpan::new(
            Some(slot.inventory_id.clone().unwrap_or_default()),
            &slot.level_interval,
        ));
    }
    link_swaps(&mut steps, &spans);
    let mut seen = HashSet::new();
    let passive_ids: Vec<String> = raw
        .passives
        .iter()
        .filter(|passive| !passive.id.is_empty() && seen.insert(passive.id.clone()))
        .map(|passive| passive.id.clone())
        .collect();
    let mut passive_attributes = BTreeMap::new();
    for passive in &raw.passives {
        let Some(node) = game.passives.get(&passive.id) else {
            continue;
        };
        if node.name != GENERIC_ATTRIBUTE_NAME {
            continue;
        }
        if let Some(choice) = passive
            .additional_text
            .as_ref()
            .and_then(Value::as_str)
            .and_then(attribute_named)
        {
            passive_attributes.entry(node.graph_id).or_insert(choice);
        }
    }
    let mut seen_graphs = HashSet::new();
    let passive_graph_ids: Vec<u32> = passive_ids
        .iter()
        .filter_map(|pid| game.passives.get(pid).map(|p| p.graph_id))
        .filter(|gid| seen_graphs.insert(*gid))
        .collect();
    let mut passive_weapon_sets = BTreeMap::new();
    for passive in &raw.passives {
        if let Some(ws) = passive.weapon_set
            && (1..=3).contains(&ws)
            && let Some(node) = game.passives.get(&passive.id)
        {
            passive_weapon_sets.insert(node.graph_id, ws);
        }
    }
    steps.extend(passive_steps(
        game,
        &passive_ids,
        u32::from(MAX_PASSIVE_PLAN_LEVEL),
    ));
    order_steps(&mut steps);

    let ascendancy_id = raw.ascendancy.clone().unwrap_or_default();
    let ascendancy = game
        .ascendancies
        .get(&ascendancy_id)
        .cloned()
        .unwrap_or_else(|| ascendancy_id.clone());
    let name = raw
        .name
        .clone()
        .filter(|name| !name.trim().is_empty())
        .unwrap_or(fallback_name);
    let author = raw.author.clone().unwrap_or_default();
    let source_url = raw
        .link
        .clone()
        .filter(|link| link.trim().to_ascii_lowercase().starts_with("https://"));
    let vendor_regexes = suggest_vendor_regex(game, &steps).into_iter().collect();
    Ok(LoadedBuild {
        summary: BuildSummary {
            id: id.clone(),
            path,
            name: name.clone(),
            author: author.clone(),
            format: BuildFormat::Build,
            ascendancy: ascendancy.clone(),
            skill_count: raw.skills.len() as u32,
            item_count: raw.inventory_slots.len() as u32,
            passive_count: passive_ids.len() as u32,
            imported: false,
            source_url,
        },
        active: ActiveBuild {
            id,
            name,
            author,
            format: BuildFormat::Build,
            ascendancy_art_key: game
                .ascendancy_art_key(&ascendancy_id)
                .or_else(|| art_slug("asc", &ascendancy, "webp")),
            ascendancy,
            steps,
            passive_graph_ids,
            passive_plan_cap: MAX_PASSIVE_PLAN_LEVEL,
            passive_attributes,
            passive_weapon_sets,
            vendor_regexes,
            loot_filters: Vec::new(),
        },
    })
}

fn attr<'a>(node: Node<'a, '_>, name: &str) -> Option<&'a str> {
    node.attribute(name)
}

fn child<'a, 'input>(node: Node<'a, 'input>, name: &str) -> Option<Node<'a, 'input>> {
    node.children().find(|child| child.has_tag_name(name))
}

fn pob_item_text(item: Node<'_, '_>) -> String {
    item.children()
        .filter(Node::is_text)
        .filter_map(|node| node.text())
        .collect::<Vec<_>>()
        .join("\n")
}

fn strip_braced_prefixes(line: &str) -> &str {
    let mut rest = line.trim();
    while rest.starts_with('{') {
        match rest.split_once('}') {
            Some((_, tail)) => rest = tail.trim_start(),
            None => break,
        }
    }
    rest
}

struct PobItem {
    title: String,
    base: String,
    sub: String,
    level: u8,
    mods: Vec<String>,
}

fn parse_pob_item(text: &str) -> Option<PobItem> {
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    let rarity_index = lines.iter().position(|line| line.starts_with("Rarity:"))?;
    let rarity = lines[rarity_index]
        .strip_prefix("Rarity:")?
        .trim()
        .to_uppercase();
    let name = *lines.get(rarity_index + 1)?;
    let second = lines.get(rarity_index + 2).copied();
    let named_rarity = matches!(rarity.as_str(), "UNIQUE" | "RARE");
    let base = match (named_rarity, second) {
        (true, Some(line)) if !line.contains(": ") && line != "--------" => line,
        _ => name,
    };
    let title = if rarity == "UNIQUE" { name } else { base };
    let level = lines
        .iter()
        .find_map(|line| line.strip_prefix("LevelReq:"))
        .and_then(|value| value.trim().parse::<u32>().ok())
        .map_or(1, clamp_level);
    let implicit_index = lines
        .iter()
        .position(|line| line.starts_with("Implicits:"))
        .map_or(lines.len(), |index| index + 1);
    let mods = lines
        .iter()
        .skip(implicit_index)
        .map(|line| strip_braced_prefixes(line))
        .filter(|line| !line.is_empty() && *line != "Corrupted" && !line.starts_with('<'))
        .map(str::to_owned)
        .collect();
    let sub = if rarity == "UNIQUE" {
        "Unique".to_owned()
    } else {
        base.to_owned()
    };
    Some(PobItem {
        title: title.to_owned(),
        base: base.to_owned(),
        sub: if rarity == "UNIQUE" || rarity == "RARE" {
            sub
        } else {
            String::new()
        },
        level,
        mods,
    })
}

fn active_spec<'a, 'input>(root: Node<'a, 'input>) -> Option<Node<'a, 'input>> {
    let tree = child(root, "Tree")?;
    let wanted: usize = attr(tree, "activeSpec")
        .and_then(|value| value.parse().ok())
        .unwrap_or(1);
    let specs: Vec<Node<'a, 'input>> = tree
        .children()
        .filter(|node| node.has_tag_name("Spec"))
        .collect();
    specs
        .get(wanted.saturating_sub(1))
        .or_else(|| specs.first())
        .copied()
}

fn pob_skill_steps(game: &GameData, root: Node<'_, '_>) -> Vec<BuildStep> {
    let Some(skills) = child(root, "Skills") else {
        return Vec::new();
    };
    let wanted = attr(skills, "activeSkillSet");
    let set = skills
        .children()
        .filter(|node| node.has_tag_name("SkillSet"))
        .find(|node| wanted.is_none_or(|id| attr(*node, "id") == Some(id)))
        .unwrap_or(skills);
    let mut steps = Vec::new();
    for group in set.children().filter(|node| node.has_tag_name("Skill")) {
        if attr(group, "enabled") == Some("false") {
            continue;
        }
        let gems: Vec<(Option<&str>, Option<&str>)> = group
            .children()
            .filter(|node| node.has_tag_name("Gem") && attr(*node, "enabled") != Some("false"))
            .map(|node| (attr(node, "gemId"), attr(node, "nameSpec")))
            .collect();
        let is_support = |gem: &(Option<&str>, Option<&str>)| -> bool {
            let found = gem
                .0
                .and_then(|id| game.gem_by_id(id))
                .or_else(|| gem.1.and_then(|name| game.gem_by_name(name)));
            match found {
                Some(known) => known.kind == "support",
                None => gem.0.is_some_and(|id| id.contains("SupportGem")),
            }
        };
        let supports: Vec<SupportGemRef> = gems
            .iter()
            .filter(|gem| is_support(gem))
            .map(|gem| gem_ref(game, gem.0, gem.1))
            .collect();
        for gem in gems.iter().filter(|gem| !is_support(gem)) {
            steps.push(skill_step(
                game,
                steps.len(),
                gem.0,
                gem.1,
                1,
                supports.clone(),
            ));
        }
    }
    steps
}

fn compact_slot_label(name: &str) -> String {
    name.chars().filter(|ch| !ch.is_whitespace()).collect()
}

fn pob_item_steps(game: &GameData, root: Node<'_, '_>) -> Vec<BuildStep> {
    let Some(items) = child(root, "Items") else {
        return Vec::new();
    };
    let mut by_id: HashMap<&str, Node<'_, '_>> = HashMap::new();
    for item in items.children().filter(|node| node.has_tag_name("Item")) {
        if let Some(id) = attr(item, "id") {
            by_id.insert(id, item);
        }
    }
    let wanted = attr(items, "activeItemSet");
    let set = items
        .children()
        .filter(|node| node.has_tag_name("ItemSet"))
        .find(|node| wanted.is_none_or(|id| attr(*node, "id") == Some(id)));
    let Some(set) = set else {
        return Vec::new();
    };
    let mut steps = Vec::new();
    for slot in set.children().filter(|node| node.has_tag_name("Slot")) {
        let (Some(name), Some(item_id)) = (attr(slot, "name"), attr(slot, "itemId")) else {
            continue;
        };
        if item_id == "0" {
            continue;
        }
        let Some(item) = by_id.get(item_id) else {
            continue;
        };
        let Some(parsed) = parse_pob_item(&pob_item_text(*item)) else {
            continue;
        };
        let art_key = (parsed.sub == "Unique")
            .then(|| game.unique_variant_art_key(&parsed.title, &parsed.base))
            .flatten()
            .map(str::to_owned);
        steps.push(item_step(
            game,
            steps.len(),
            ItemDraft {
                label: compact_slot_label(name),
                title: parsed.title,
                sub: parsed.sub,
                art_key,
                mods: parsed.mods,
                level: parsed.level,
            },
        ));
    }
    steps
}

pub fn load_pob_text(
    game: &GameData,
    text: &str,
    id: String,
    path: String,
    fallback_name: String,
) -> Result<LoadedBuild> {
    let doc =
        Document::parse(text).map_err(|err| Error::message(format!("parsing {path}: {err}")))?;
    let root = doc.root_element();
    if !root.has_tag_name("PathOfBuilding2") {
        return Err(Error::message(format!(
            "{path} is not a Path of Building 2 file"
        )));
    }
    let build_node = child(root, "Build");
    let build_level: u32 = build_node
        .and_then(|node| attr(node, "level"))
        .and_then(|value| value.parse().ok())
        .unwrap_or(u32::from(MAX_PASSIVE_PLAN_LEVEL));
    let plan_cap = build_level.clamp(2, u32::from(MAX_PASSIVE_PLAN_LEVEL));
    let spec = active_spec(root);
    let ascendancy_id = spec
        .and_then(|node| attr(node, "ascendancyInternalId"))
        .filter(|value| *value != "nil")
        .unwrap_or_default()
        .to_owned();
    let ascendancy = build_node
        .and_then(|node| attr(node, "ascendClassName"))
        .filter(|value| !value.is_empty() && *value != "None")
        .map(str::to_owned)
        .or_else(|| game.ascendancies.get(&ascendancy_id).cloned())
        .unwrap_or_default();
    let art_id = if ascendancy_id.is_empty() {
        game.ascendancy_id_for_name(&ascendancy)
            .unwrap_or_default()
            .to_owned()
    } else {
        ascendancy_id
    };

    let mut seen = HashSet::new();
    let mut passive_graph_ids = Vec::new();
    let mut passive_ids = Vec::new();
    for graph_id in spec
        .and_then(|node| attr(node, "nodes"))
        .unwrap_or_default()
        .split(',')
        .filter_map(|value| value.trim().parse::<u32>().ok())
    {
        if !seen.insert(graph_id) {
            continue;
        }
        passive_graph_ids.push(graph_id);
        if let Some((passive_id, _)) = game.passive_by_graph(graph_id) {
            passive_ids.push(passive_id.to_owned());
        }
    }
    let passive_weapon_sets = spec.map(parse_pob_weapon_sets).unwrap_or_default();
    for &graph_id in passive_weapon_sets.keys() {
        if !seen.insert(graph_id) {
            continue;
        }
        passive_graph_ids.push(graph_id);
        if let Some((passive_id, _)) = game.passive_by_graph(graph_id) {
            passive_ids.push(passive_id.to_owned());
        }
    }
    let graph_ids = passive_graph_ids.len() as u32;

    let mut steps = pob_skill_steps(game, root);
    let skill_count = steps.len() as u32;
    let item_steps = pob_item_steps(game, root);
    let item_count = item_steps.len() as u32;
    steps.extend(item_steps);
    steps.extend(passive_steps(game, &passive_ids, plan_cap));
    order_steps(&mut steps);

    let notes_text = child(root, "Notes").map(pob_item_text).unwrap_or_default();
    let (mut vendor_regexes, loot_filters) = extract_text_resources(&notes_text, "notes");
    if vendor_regexes.is_empty()
        && let Some(suggested) = suggest_vendor_regex(game, &steps)
    {
        vendor_regexes.push(suggested);
    }

    let name = fallback_name;
    Ok(LoadedBuild {
        summary: BuildSummary {
            id: id.clone(),
            path,
            name: name.clone(),
            author: String::new(),
            format: BuildFormat::Pob2,
            ascendancy: ascendancy.clone(),
            skill_count,
            item_count,
            passive_count: graph_ids,
            imported: false,
            source_url: None,
        },
        active: ActiveBuild {
            id,
            name,
            author: String::new(),
            format: BuildFormat::Pob2,
            ascendancy_art_key: game
                .ascendancy_art_key(&art_id)
                .or_else(|| art_slug("asc", &ascendancy, "webp")),
            ascendancy,
            steps,
            passive_graph_ids,
            passive_plan_cap: clamp_level(plan_cap),
            passive_attributes: spec.map(pob_attribute_choices).unwrap_or_default(),
            passive_weapon_sets,
            vendor_regexes,
            loot_filters,
        },
    })
}

fn pob_attribute_choices(spec: Node<'_, '_>) -> BTreeMap<u32, PassiveAttribute> {
    let mut choices = BTreeMap::new();
    let overrides = spec
        .children()
        .filter(|node| node.has_tag_name("Overrides"))
        .flat_map(|node| node.children())
        .filter(|node| node.has_tag_name("AttributeOverride"));
    for node in overrides {
        for (list, choice) in [
            ("strNodes", PassiveAttribute::Strength),
            ("dexNodes", PassiveAttribute::Dexterity),
            ("intNodes", PassiveAttribute::Intelligence),
        ] {
            for graph_id in attr(node, list)
                .unwrap_or_default()
                .split(',')
                .filter_map(|value| value.trim().parse::<u32>().ok())
            {
                choices.insert(graph_id, choice);
            }
        }
    }
    choices
}

fn maxroll_attribute_choices(variant: Option<&Value>) -> BTreeMap<u32, PassiveAttribute> {
    let Some(map) = variant
        .and_then(|variant| variant.get("attributes"))
        .and_then(Value::as_object)
    else {
        return BTreeMap::new();
    };
    map.iter()
        .filter_map(|(key, value)| {
            let graph_id = key.parse::<u32>().ok()?;
            let choice = match value.as_u64()? {
                0 => PassiveAttribute::Strength,
                1 => PassiveAttribute::Dexterity,
                2 => PassiveAttribute::Intelligence,
                _ => return None,
            };
            Some((graph_id, choice))
        })
        .collect()
}

fn maxroll_weapon_sets(variant: Option<&Value>) -> BTreeMap<u32, u8> {
    let mut weapon_sets = BTreeMap::new();
    let Some(variant) = variant else {
        return weapon_sets;
    };
    if let Some(map) = variant
        .get("weaponSets")
        .or_else(|| variant.get("weapon_sets"))
        .and_then(Value::as_object)
    {
        for (key, value) in map {
            if let Some(nodes) = value.as_array()
                && let Ok(set_num) = key.parse::<u8>()
                && (1..=3).contains(&set_num)
            {
                for raw in nodes {
                    if let Some(graph_id) = raw.as_u64().and_then(|n| u32::try_from(n).ok()) {
                        weapon_sets.insert(graph_id, set_num);
                    }
                }
            } else if let Some(ws) = value
                .as_u64()
                .and_then(|n| u8::try_from(n).ok())
                .filter(|ws| (1..=3).contains(ws))
                && let Ok(graph_id) = key.parse::<u32>()
            {
                weapon_sets.insert(graph_id, ws);
            }
        }
    }
    for (field, set_num) in [
        ("weaponSet1", 1_u8),
        ("weaponSet2", 2_u8),
        ("weaponSet3", 3_u8),
    ] {
        if let Some(nodes) = variant.get(field).and_then(Value::as_array) {
            for raw in nodes {
                if let Some(graph_id) = raw.as_u64().and_then(|n| u32::try_from(n).ok()) {
                    weapon_sets.insert(graph_id, set_num);
                }
            }
        }
    }
    weapon_sets
}

fn has_word(lower: &str, wanted: &str) -> bool {
    lower
        .split(|ch: char| !ch.is_ascii_alphanumeric())
        .any(|word| word == wanted)
}

const LEGACY_INTERLUDE_ACTS: [u8; 2] = [5, 6];

fn act_number(lower: &str) -> Option<u8> {
    let words: Vec<&str> = lower
        .split(|ch: char| !ch.is_ascii_alphanumeric())
        .filter(|word| !word.is_empty())
        .collect();
    words
        .windows(2)
        .find(|pair| pair[0] == "act")
        .and_then(|pair| pair[1].parse().ok())
}

fn act_band(game: &GameData, acts: &[u8]) -> Option<(u32, u32)> {
    let parts = game
        .parts
        .iter()
        .filter(|part| part.acts.iter().any(|act| acts.contains(act)));
    parts.fold(None, |band, part| {
        let (from, to) = (u32::from(part.from), u32::from(part.to));
        Some(band.map_or((from, to), |(low, high): (u32, u32)| {
            (low.min(from), high.max(to))
        }))
    })
}

fn maxroll_step_band(game: &GameData, name: &str) -> Option<(u32, u32)> {
    let lower = name.to_ascii_lowercase();
    if let Some(act) = act_number(&lower) {
        act_band(game, &[act])
    } else if has_word(&lower, "interlude") {
        act_band(game, &LEGACY_INTERLUDE_ACTS)
    } else if has_word(&lower, "map")
        || has_word(&lower, "maps")
        || has_word(&lower, "mapping")
        || has_word(&lower, "endgame")
        || has_word(&lower, "late")
        || has_word(&lower, "mid")
        || lower.contains("min-max")
    {
        game.parts
            .iter()
            .find(|part| part.acts.is_empty())
            .map(|part| (u32::from(part.from), u32::from(part.to)))
    } else {
        None
    }
}

fn maxroll_step_levels(game: &GameData, steps: &[Value], campaign: bool) -> Vec<u32> {
    let bands: Vec<Option<(u32, u32)>> = steps
        .iter()
        .map(|step| {
            step.get("name")
                .and_then(Value::as_str)
                .and_then(|name| maxroll_step_band(game, name))
        })
        .collect();
    let mut band_counts: HashMap<(u32, u32), usize> = HashMap::new();
    for band in bands.iter().flatten() {
        *band_counts.entry(*band).or_insert(0) += 1;
    }
    let mut band_seen: HashMap<(u32, u32), usize> = HashMap::new();
    let total = steps.len().max(1);
    let fallback_cap = if campaign { 55_u32 } else { 65_u32 };
    bands
        .into_iter()
        .enumerate()
        .map(|(index, band)| match band {
            Some(range) => {
                let count = band_counts.get(&range).copied().unwrap_or(1);
                let seen = band_seen.entry(range).or_insert(0);
                let slot = *seen;
                *seen += 1;
                if count <= 1 {
                    range.0
                } else {
                    range.0 + (slot as u32 * (range.1 - range.0)) / (count as u32)
                }
            }
            None if !campaign => 65,
            None => 1 + (index as u32 * fallback_cap.saturating_sub(1)) / total as u32,
        })
        .collect()
}

fn maxroll_skill_steps(game: &GameData, profile: &Value, campaign: bool) -> Vec<BuildStep> {
    let Some(raw_steps) = profile
        .get("skills")
        .and_then(|skills| skills.get("steps"))
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    let levels = maxroll_step_levels(game, raw_steps, campaign);
    let mut order: Vec<(String, u32, Vec<SupportGemRef>)> = Vec::new();
    let mut index_by_id: HashMap<String, usize> = HashMap::new();

    for (step, step_level) in raw_steps.iter().zip(levels) {
        let Some(groups) = step.get("skills").and_then(Value::as_array) else {
            continue;
        };
        for group in groups {
            let Some(gems) = group.get("gems").and_then(Value::as_array) else {
                continue;
            };
            let ids: Vec<&str> = gems
                .iter()
                .filter_map(|gem| gem.get("id").and_then(Value::as_str))
                .filter(|id| !id.trim().is_empty())
                .collect();
            let is_support = |gem_id: &str| match game.gem_by_id(gem_id) {
                Some(known) => known.kind == "support",
                None => gem_id.contains("SupportGem"),
            };
            let supports: Vec<SupportGemRef> = ids
                .iter()
                .copied()
                .filter(|id| is_support(id))
                .map(|id| gem_ref(game, Some(id), None))
                .collect();
            for gem_id in ids.into_iter().filter(|id| !is_support(id)) {
                let norm = gem_id.to_ascii_lowercase().replace("/gems/", "/gem/");
                if let Some(&existing) = index_by_id.get(&norm) {
                    if !supports.is_empty() {
                        order[existing].2 = supports.clone();
                    }
                } else {
                    index_by_id.insert(norm, order.len());
                    order.push((gem_id.to_owned(), step_level, supports.clone()));
                }
            }
        }
    }

    order
        .into_iter()
        .enumerate()
        .map(|(index, (gem_id, level, supports))| {
            skill_step(game, index, Some(&gem_id), None, level, supports)
        })
        .collect()
}

fn maxroll_item_mods(item: &Value, priority: Option<&Value>) -> Vec<String> {
    let mut mods = Vec::new();
    let mut seen = HashSet::new();
    if let Some(stats) = item.get("stats").and_then(Value::as_object) {
        for bucket in [
            "implicit",
            "explicit",
            "rune",
            "enchant",
            "crafted",
            "fractured",
        ] {
            let Some(map) = stats.get(bucket).and_then(Value::as_object) else {
                continue;
            };
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            for key in keys {
                if mods.len() >= 8 {
                    break;
                }
                let val = map.get(key).and_then(Value::as_f64);
                if let Some(line) = format_maxroll_stat(key, val)
                    && seen.insert(line.clone())
                {
                    mods.push(line);
                }
            }
        }
    }
    if mods.is_empty()
        && let Some(prio) = priority.and_then(Value::as_object)
    {
        for group in ["required", "optional"] {
            let Some(entries) = prio.get(group).and_then(Value::as_array) else {
                continue;
            };
            for entry in entries {
                if mods.len() >= 6 {
                    break;
                }
                if let Some(id) = entry.get("id").and_then(Value::as_str)
                    && let Some(line) = format_maxroll_stat(id, None)
                    && seen.insert(line.clone())
                {
                    mods.push(line);
                }
            }
        }
    }
    mods
}

fn maxroll_item_steps(
    game: &GameData,
    imported: &ImportedMaxrollBuild,
    campaign: bool,
) -> Vec<BuildStep> {
    let Some(variant) = imported
        .profile
        .get("equipment")
        .and_then(|eq| eq.get("variants"))
        .and_then(Value::as_array)
        .and_then(|variants| variants.first())
    else {
        return Vec::new();
    };
    let Some(slot_map) = variant.get("items").and_then(Value::as_object) else {
        return Vec::new();
    };
    let priorities = variant.get("priority").and_then(Value::as_object);
    let slot_order = [
        "Weapon",
        "Weapon1",
        "Offhand",
        "Offhand1",
        "Helm",
        "BodyArmour",
        "Gloves",
        "Boots",
        "Belt",
        "Amulet",
        "Ring",
        "Ring1",
        "Ring2",
        "Weapon2",
        "Offhand2",
        "Weapon3",
        "Offhand3",
        "Flask1",
        "Flask2",
        "Charm1",
        "Charm2",
        "Charm3",
    ];
    let default_level = if campaign { 1_u8 } else { 65_u8 };
    let mut steps = Vec::new();
    let mut used_labels = HashSet::new();
    for slot in slot_order {
        let Some(label) = maxroll_slot_label(slot) else {
            continue;
        };
        let Some(raw_id) = slot_map.get(slot) else {
            continue;
        };
        if !used_labels.insert(label) {
            continue;
        }
        let item_id = if let Some(num) = raw_id.as_u64() {
            num.to_string()
        } else if let Some(text) = raw_id.as_str() {
            text.to_owned()
        } else {
            continue;
        };
        let Some(item) = imported.items.get(&item_id) else {
            continue;
        };
        let base = item.get("base").and_then(Value::as_str).unwrap_or_default();
        let unique = item.get("unique").and_then(Value::as_str);
        let rarity = item.get("rarity").and_then(Value::as_str);
        let (title, sub) = maxroll_item_title(base, unique, rarity);
        let mods = maxroll_item_mods(item, priorities.and_then(|p| p.get(slot)));
        let ilvl = item
            .get("ilvl")
            .and_then(Value::as_u64)
            .and_then(|n| u32::try_from(n).ok());
        let level = match ilvl {
            Some(lvl) if (2..=64).contains(&lvl) => clamp_level(lvl),
            _ => default_level,
        };
        let art_key = (sub == "Unique")
            .then(|| game.unique_variant_art_key(&title, base))
            .flatten()
            .map(str::to_owned);
        steps.push(item_step(
            game,
            steps.len(),
            ItemDraft {
                label: label.to_owned(),
                title,
                sub,
                art_key,
                mods,
                level,
            },
        ));
    }
    steps
}

pub fn load_maxroll_value(
    game: &GameData,
    imported: &ImportedMaxrollBuild,
    id: String,
    path: String,
) -> Result<LoadedBuild> {
    let profile = &imported.profile;
    let lower_profile = imported.profile_name.to_ascii_lowercase();
    let campaign = lower_profile.contains("campaign") || lower_profile.contains("leveling");
    let ascendancy_id = profile
        .get("ascendancy")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let ascendancy = game
        .ascendancies
        .get(&ascendancy_id)
        .cloned()
        .unwrap_or_else(|| ascendancy_id.clone());

    let mut seen = HashSet::new();
    let mut passive_graph_ids = Vec::new();
    let mut passive_ids = Vec::new();
    let passive_variant = profile
        .get("passives")
        .and_then(|passives| passives.get("variants"))
        .and_then(Value::as_array)
        .and_then(|variants| variants.first());
    let passive_attributes = maxroll_attribute_choices(passive_variant);
    let passive_weapon_sets = maxroll_weapon_sets(passive_variant);
    if let Some(nodes) = passive_variant.and_then(|variant| {
        variant
            .get("history")
            .or_else(|| variant.get("nodes"))
            .and_then(Value::as_array)
    }) {
        for raw in nodes {
            let Some(graph_id) = raw.as_u64().and_then(|n| u32::try_from(n).ok()) else {
                continue;
            };
            if !seen.insert(graph_id) {
                continue;
            }
            passive_graph_ids.push(graph_id);
            if let Some((passive_id, _)) = game.passive_by_graph(graph_id) {
                passive_ids.push(passive_id.to_owned());
            }
        }
    }
    for &graph_id in passive_weapon_sets.keys() {
        if !seen.insert(graph_id) {
            continue;
        }
        passive_graph_ids.push(graph_id);
        if let Some((passive_id, _)) = game.passive_by_graph(graph_id) {
            passive_ids.push(passive_id.to_owned());
        }
    }
    let graph_ids = passive_graph_ids.len() as u32;

    let mut steps = maxroll_skill_steps(game, profile, campaign);
    let skill_count = steps.len() as u32;
    let item_steps = maxroll_item_steps(game, imported, campaign);
    let item_count = item_steps.len() as u32;
    let plan_cap = if campaign {
        65_u32
    } else {
        u32::from(MAX_PASSIVE_PLAN_LEVEL)
    };
    steps.extend(item_steps);
    steps.extend(passive_steps(game, &passive_ids, plan_cap));
    if steps.is_empty() && graph_ids == 0 {
        return Err(Error::message(format!(
            "{path} is not a valid Maxroll PoE2 build"
        )));
    }
    order_steps(&mut steps);

    let mut vendor_regexes = imported.vendor_regexes.clone();
    if vendor_regexes.is_empty()
        && let Some(suggested) = suggest_vendor_regex(game, &steps)
    {
        vendor_regexes.push(suggested);
    }

    let name = if imported.name.trim().is_empty() {
        "Maxroll Build".to_owned()
    } else {
        imported.name.clone()
    };
    Ok(LoadedBuild {
        summary: BuildSummary {
            id: id.clone(),
            path,
            name: name.clone(),
            author: imported.author.clone(),
            format: BuildFormat::Maxroll,
            ascendancy: ascendancy.clone(),
            skill_count,
            item_count,
            passive_count: graph_ids,
            imported: true,
            source_url: imported.source_url.clone(),
        },
        active: ActiveBuild {
            id,
            name,
            author: imported.author.clone(),
            format: BuildFormat::Maxroll,
            ascendancy_art_key: game
                .ascendancy_art_key(&ascendancy_id)
                .or_else(|| art_slug("asc", &ascendancy, "webp")),
            ascendancy,
            steps,
            passive_graph_ids,
            passive_plan_cap: clamp_level(plan_cap),
            passive_attributes,
            passive_weapon_sets,
            vendor_regexes,
            loot_filters: imported.loot_filters.clone(),
        },
    })
}

pub(crate) fn strip_support_tier(name: &str) -> &str {
    let trimmed = name.trim();
    if let Some((base, tier)) = trimmed.rsplit_once(' ')
        && matches!(
            tier.to_ascii_lowercase().as_str(),
            "i" | "ii" | "iii" | "iv" | "v"
        )
    {
        return base.trim_end();
    }
    trimmed
}

pub(crate) fn resolve_gem_art_key(game: &GameData, name: &str) -> Option<String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return None;
    }
    let gem = game.gem_by_name(trimmed).or_else(|| {
        let base = strip_support_tier(trimmed);
        (base != trimmed).then(|| game.gem_by_name(base)).flatten()
    });
    gem.and_then(|found| found.art_key.clone())
}

fn skill_step_match(step: &BuildStep, equipped_skills: &[LinkedSkillGroup]) -> Option<String> {
    let matching_groups: Vec<&LinkedSkillGroup> = equipped_skills
        .iter()
        .filter(|group| group.main_skill.eq_ignore_ascii_case(&step.title))
        .collect();
    if matching_groups.is_empty() {
        return None;
    }
    let wanted_bases: HashSet<String> = step
        .supports
        .iter()
        .map(|support| strip_support_tier(&support.name.trim().to_ascii_lowercase()).to_owned())
        .filter(|name| !name.is_empty())
        .collect();
    if wanted_bases.is_empty() {
        return Some("Equipped".to_owned());
    }
    let wanted = wanted_bases.len();
    let best_matched = matching_groups
        .into_iter()
        .map(|group| {
            let mut used = vec![false; group.supports.len()];
            let mut matched = 0;
            for target_base in &wanted_bases {
                if let Some((index, _)) = group.supports.iter().enumerate().find(|(idx, eq)| {
                    !used[*idx]
                        && strip_support_tier(&eq.trim().to_ascii_lowercase()) == target_base
                }) {
                    used[index] = true;
                    matched += 1;
                }
            }
            matched
        })
        .max()
        .unwrap_or(0);
    if best_matched == wanted {
        Some("Equipped".to_owned())
    } else if best_matched * 2 >= wanted {
        Some(format!("Equipped · {best_matched}/{wanted} supports"))
    } else {
        None
    }
}

pub fn apply_auto_ticks(
    game: &GameData,
    build: &mut ActiveBuild,
    logged_passives: &[String],
    linked: Option<&LinkedCharacter>,
    manual_overrides: Option<&BTreeMap<u32, bool>>,
    unticked_step_ids: &[String],
    current_level: Option<u8>,
) {
    let format = build.format;
    let allocated: HashSet<&str> = logged_passives.iter().map(String::as_str).collect();
    let linked_graph_ids: HashSet<u32> = linked
        .map(|character| character.passive_graph_ids.iter().copied().collect())
        .unwrap_or_default();
    let unticked: HashSet<&str> = unticked_step_ids.iter().map(String::as_str).collect();
    let level_eligible = |step_level: u8| current_level.is_some_and(|lvl| step_level <= lvl);
    for step in &mut build.steps {
        if unticked.contains(step.id.as_str()) {
            step.auto_ticked = false;
            step.auto_tick_reason = None;
            continue;
        }
        match step.kind {
            StepKind::Passive => {
                let on = if let Some(graph_id) = step.passive_graph_id {
                    if let Some(forced) =
                        manual_overrides.and_then(|map| map.get(&graph_id).copied())
                    {
                        forced
                    } else if linked_graph_ids.contains(&graph_id) {
                        true
                    } else {
                        step.passive_id
                            .as_deref()
                            .is_some_and(|passive| allocated.contains(passive))
                    }
                } else {
                    step.passive_id
                        .as_deref()
                        .is_some_and(|passive| allocated.contains(passive))
                };
                step.auto_ticked = on;
                step.auto_tick_reason = on.then(|| "Allocated".to_owned());
            }
            StepKind::Skill => {
                let reason = if level_eligible(step.level) {
                    linked.and_then(|character| skill_step_match(step, &character.equipped_skills))
                } else {
                    None
                };
                step.auto_ticked = reason.is_some();
                step.auto_tick_reason = reason;
            }
            StepKind::Item => {
                let reason = if level_eligible(step.level) {
                    linked
                        .and_then(|character| {
                            grader::item_step_match(game, step, format, &character.equipped_items)
                        })
                        .map(|hit| {
                            if hit.exact_unique {
                                "Equipped".to_owned()
                            } else if hit.score_pct >= grader::UPGRADE_MIN_PCT {
                                format!("Equipped · {}%", hit.score_pct)
                            } else {
                                format!("Close match · {}%", hit.score_pct)
                            }
                        })
                } else {
                    None
                };
                step.auto_ticked = reason.is_some();
                step.auto_tick_reason = reason;
            }
        }
    }
}
