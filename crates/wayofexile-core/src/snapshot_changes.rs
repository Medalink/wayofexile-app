use std::collections::{BTreeMap, BTreeSet};

use crate::game_data::GameData;
use crate::import::{self, PoeNinjaCharacterMeta};
use crate::model::{
    GearChange, LinkedCharacter, LinkedGearItem, LinkedSkillGroup, NameChanges, SkillStatChange,
    SnapshotChangeSet, SnapshotPassiveChanges, SupportChange, SupportChanges,
};

const NO_META: PoeNinjaCharacterMeta<'static> = PoeNinjaCharacterMeta {
    url: "",
    league: "",
    account: "",
    character_name: "",
    fetched_ts_ms: 0,
};

const SWAP_PAIRS: &[(&str, &str)] = &[
    ("Ring 1", "Ring 2"),
    ("Weapon 1", "Weapon 2"),
    ("Weapon 1 (Set 2)", "Weapon 2 (Set 2)"),
    ("Weapon 1 (Set 3)", "Weapon 2 (Set 3)"),
];

pub fn parse(game: &GameData, xml: &str) -> Option<LinkedCharacter> {
    import::parse_poeninja_character_snapshot(game, xml, &NO_META, None).ok()
}

pub fn between(
    game: &GameData,
    before: &LinkedCharacter,
    after: &LinkedCharacter,
) -> SnapshotChangeSet {
    SnapshotChangeSet {
        gear: gear(&before.equipped_items, &after.equipped_items),
        skills: skills(before, after),
        skill_changes: skill_changes(before, after),
        supports: supports(before, after),
        passives: passives(game, before, after),
    }
}

fn item_name(item: &LinkedGearItem) -> String {
    if item.name.trim().is_empty() {
        item.base.clone()
    } else {
        item.name.clone()
    }
}

fn same_list(a: &[String], b: &[String]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut left: Vec<&str> = a.iter().map(String::as_str).collect();
    let mut right: Vec<&str> = b.iter().map(String::as_str).collect();
    left.sort_unstable();
    right.sort_unstable();
    left == right
}

fn same_mods(a: &LinkedGearItem, b: &LinkedGearItem) -> bool {
    same_list(&a.mods, &b.mods)
        && same_list(&a.enchant_mods, &b.enchant_mods)
        && same_list(&a.implicit_mods, &b.implicit_mods)
        && same_list(&a.explicit_mods, &b.explicit_mods)
        && a.corrupted == b.corrupted
}

fn same_item(a: &LinkedGearItem, b: &LinkedGearItem) -> bool {
    item_name(a) == item_name(b)
        && a.base == b.base
        && a.quality.unwrap_or(0) == b.quality.unwrap_or(0)
        && same_mods(a, b)
}

fn slot_in_family(slot: &str, prefix: &str) -> bool {
    slot.strip_prefix(prefix)
        .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()))
}

fn same_multiset(before: &[&LinkedGearItem], after: &[&LinkedGearItem]) -> bool {
    if before.len() != after.len() {
        return false;
    }
    let mut used = vec![false; after.len()];
    for item in before {
        let Some(pos) = after
            .iter()
            .enumerate()
            .position(|(i, cand)| !used[i] && same_item(item, cand))
        else {
            return false;
        };
        used[pos] = true;
    }
    true
}

fn mark_reordered_family(
    old: &BTreeMap<&str, &LinkedGearItem>,
    new: &BTreeMap<&str, &LinkedGearItem>,
    prefix: &str,
    skip: &mut BTreeSet<String>,
) {
    let old_items: Vec<&LinkedGearItem> = old
        .iter()
        .filter(|(slot, _)| slot_in_family(slot, prefix))
        .map(|(_, item)| *item)
        .collect();
    let new_items: Vec<&LinkedGearItem> = new
        .iter()
        .filter(|(slot, _)| slot_in_family(slot, prefix))
        .map(|(_, item)| *item)
        .collect();
    if old_items.len() >= 2 && same_multiset(&old_items, &new_items) {
        for slot in old.keys().chain(new.keys()) {
            if slot_in_family(slot, prefix) {
                skip.insert((*slot).to_owned());
            }
        }
    }
}

fn gear(before: &[LinkedGearItem], after: &[LinkedGearItem]) -> Vec<GearChange> {
    let old: BTreeMap<&str, &LinkedGearItem> = before
        .iter()
        .map(|item| (item.slot.as_str(), item))
        .collect();
    let new: BTreeMap<&str, &LinkedGearItem> = after
        .iter()
        .map(|item| (item.slot.as_str(), item))
        .collect();
    let mut skip = BTreeSet::new();
    let mut swapped_slots = Vec::new();
    for &(first, second) in SWAP_PAIRS {
        if let (Some(a1), Some(a2), Some(b1), Some(b2)) = (
            old.get(first),
            old.get(second),
            new.get(first),
            new.get(second),
        ) && same_item(a1, b2)
            && same_item(a2, b1)
            && !(same_item(a1, b1) && same_item(a2, b2))
        {
            skip.insert(first.to_owned());
            skip.insert(second.to_owned());
            swapped_slots.push(format!("{first} and {second}"));
        }
    }
    mark_reordered_family(&old, &new, "Charm ", &mut skip);
    mark_reordered_family(&old, &new, "Flask ", &mut skip);

    let mut changes: Vec<GearChange> = after
        .iter()
        .filter(|item| !skip.contains(&item.slot))
        .filter_map(|item| {
            let Some(prev) = old.get(item.slot.as_str()) else {
                return Some(GearChange {
                    slot: item.slot.clone(),
                    before: None,
                    after: Some(item_name(item)),
                    ..GearChange::default()
                });
            };
            let (was, now) = (item_name(prev), item_name(item));
            if was != now || prev.base != item.base {
                Some(GearChange {
                    slot: item.slot.clone(),
                    before: Some(was),
                    after: Some(now),
                    ..GearChange::default()
                })
            } else {
                let mods_changed = !same_mods(prev, item);
                let q_before = prev.quality.unwrap_or(0);
                let q_after = item.quality.unwrap_or(0);
                let quality_changed = q_before != q_after;
                if mods_changed || quality_changed {
                    Some(GearChange {
                        slot: item.slot.clone(),
                        before: Some(was),
                        after: Some(now),
                        new_mods: mods_changed,
                        before_quality: quality_changed.then_some(q_before),
                        after_quality: quality_changed.then_some(q_after),
                        swapped: false,
                    })
                } else {
                    None
                }
            }
        })
        .collect();
    for slot in swapped_slots {
        changes.push(GearChange {
            slot,
            swapped: true,
            ..GearChange::default()
        });
    }
    changes.extend(
        before
            .iter()
            .filter(|item| !skip.contains(&item.slot) && !new.contains_key(item.slot.as_str()))
            .map(|item| GearChange {
                slot: item.slot.clone(),
                before: Some(item_name(item)),
                after: None,
                ..GearChange::default()
            }),
    );
    changes
}

fn counted<'a>(names: impl Iterator<Item = &'a str>) -> BTreeMap<&'a str, usize> {
    let mut counts = BTreeMap::new();
    for name in names {
        *counts.entry(name).or_insert(0) += 1;
    }
    counts
}

fn surplus(of: &BTreeMap<&str, usize>, over: &BTreeMap<&str, usize>) -> Vec<String> {
    of.iter()
        .flat_map(|(name, count)| {
            let extra = count.saturating_sub(over.get(name).copied().unwrap_or(0));
            std::iter::repeat_n((*name).to_owned(), extra)
        })
        .collect()
}

fn skill_names(linked: &LinkedCharacter) -> BTreeMap<&str, usize> {
    counted(
        linked
            .equipped_skills
            .iter()
            .map(|group| group.main_skill.as_str()),
    )
}

fn skills(before: &LinkedCharacter, after: &LinkedCharacter) -> NameChanges {
    let (old, new) = (skill_names(before), skill_names(after));
    NameChanges {
        added: surplus(&new, &old),
        removed: surplus(&old, &new),
    }
}

fn changed_stats<'a>(
    old: &[&'a LinkedSkillGroup],
    new: &[&'a LinkedSkillGroup],
    stat: impl Fn(&'a LinkedSkillGroup) -> Option<u8>,
) -> Option<(Vec<u8>, Vec<u8>)> {
    let sorted = |groups: &[&'a LinkedSkillGroup]| {
        let mut values: Vec<u8> = groups
            .iter()
            .map(|group| stat(group))
            .collect::<Option<_>>()?;
        values.sort_unstable_by(|a, b| b.cmp(a));
        Some(values)
    };
    let (was, now) = (sorted(old)?, sorted(new)?);
    let (fewer, more) = if was.len() <= now.len() {
        (&was, &now)
    } else {
        (&now, &was)
    };
    let mut rest = more.iter();
    let only_added_or_removed = fewer.iter().all(|value| rest.any(|other| other == value));
    (!only_added_or_removed).then_some((was, now))
}

fn groups_by_skill(linked: &LinkedCharacter) -> BTreeMap<&str, Vec<&LinkedSkillGroup>> {
    let mut groups: BTreeMap<&str, Vec<&LinkedSkillGroup>> = BTreeMap::new();
    for group in &linked.equipped_skills {
        groups
            .entry(group.main_skill.as_str())
            .or_default()
            .push(group);
    }
    groups
}

fn skill_changes(before: &LinkedCharacter, after: &LinkedCharacter) -> Vec<SkillStatChange> {
    let new_groups = groups_by_skill(after);
    groups_by_skill(before)
        .into_iter()
        .filter_map(|(skill, old)| {
            let new = new_groups.get(skill)?;
            let levels = changed_stats(&old, new, |group| group.level);
            let qualities =
                changed_stats(&old, new, |group| Some(group.quality.unwrap_or_default()));
            if levels.is_none() && qualities.is_none() {
                return None;
            }
            let (before_levels, after_levels) = levels.unwrap_or_default();
            let (before_qualities, after_qualities) = qualities.unwrap_or_default();
            Some(SkillStatChange {
                skill: skill.to_owned(),
                before_levels,
                after_levels,
                before_qualities,
                after_qualities,
            })
        })
        .collect()
}

fn support_pairs<'a>(
    linked: &'a LinkedCharacter,
    kept: &BTreeSet<&str>,
) -> BTreeSet<(&'a str, &'a str)> {
    linked
        .equipped_skills
        .iter()
        .filter(|group| kept.contains(group.main_skill.as_str()))
        .flat_map(|group| {
            group
                .supports
                .iter()
                .map(move |support| (group.main_skill.as_str(), support.as_str()))
        })
        .collect()
}

fn supports(before: &LinkedCharacter, after: &LinkedCharacter) -> SupportChanges {
    let old_skills: BTreeSet<&str> = skill_names(before).into_keys().collect();
    let kept: BTreeSet<&str> = skill_names(after)
        .into_keys()
        .filter(|name| old_skills.contains(name))
        .collect();
    let (old, new) = (support_pairs(before, &kept), support_pairs(after, &kept));
    let pairs = |from: &BTreeSet<(&str, &str)>, other: &BTreeSet<(&str, &str)>| {
        from.difference(other)
            .map(|(skill, support)| SupportChange {
                skill: (*skill).to_owned(),
                support: (*support).to_owned(),
            })
            .collect()
    };
    SupportChanges {
        added: pairs(&new, &old),
        removed: pairs(&old, &new),
    }
}

#[derive(Default)]
struct Named {
    notables: Vec<String>,
    keystones: Vec<String>,
    ascendancy: Vec<String>,
}

fn named(game: &GameData, ids: impl Iterator<Item = u32>) -> Named {
    let mut out = Named::default();
    for id in ids {
        let Some((_, passive)) = game.passive_by_graph(id) else {
            continue;
        };
        if !passive.is_character_tree() || passive.name.trim().is_empty() {
            continue;
        }
        let list = if passive.keystone {
            &mut out.keystones
        } else if !passive.notable {
            continue;
        } else if passive.ascendancy.is_some() {
            &mut out.ascendancy
        } else {
            &mut out.notables
        };
        list.push(passive.name.clone());
    }
    for list in [&mut out.notables, &mut out.keystones, &mut out.ascendancy] {
        list.sort();
    }
    out
}

fn passives(
    game: &GameData,
    before: &LinkedCharacter,
    after: &LinkedCharacter,
) -> SnapshotPassiveChanges {
    let old: BTreeSet<u32> = before.passive_graph_ids.iter().copied().collect();
    let new: BTreeSet<u32> = after.passive_graph_ids.iter().copied().collect();
    let added: Vec<u32> = new.difference(&old).copied().collect();
    let removed: Vec<u32> = old.difference(&new).copied().collect();
    let attributes_changed = old
        .intersection(&new)
        .filter(|id| {
            before.passive_variant_overrides.get(id) != after.passive_variant_overrides.get(id)
        })
        .count();
    let weapon_set_changed = old
        .intersection(&new)
        .filter(|id| before.passive_weapon_sets.get(id) != after.passive_weapon_sets.get(id))
        .count();
    let gained = named(game, added.iter().copied());
    let lost = named(game, removed.iter().copied());
    let count = |len: usize| u32::try_from(len).unwrap_or(u32::MAX);
    SnapshotPassiveChanges {
        added: count(added.len()),
        removed: count(removed.len()),
        attributes_changed: count(attributes_changed),
        weapon_set_changed: count(weapon_set_changed),
        notables: NameChanges {
            added: gained.notables,
            removed: lost.notables,
        },
        keystones: NameChanges {
            added: gained.keystones,
            removed: lost.keystones,
        },
        ascendancy: NameChanges {
            added: gained.ascendancy,
            removed: lost.ascendancy,
        },
    }
}
