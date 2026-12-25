use std::collections::{BTreeMap, HashSet};
use std::io::Read;

use flate2::read::{DeflateDecoder, ZlibDecoder};
use roxmltree::Document;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::builds;
use crate::error::{Error, Result};
use crate::game_data::GameData;
use crate::grader::{self, ParsedItem};
use crate::model::{
    ActiveBuild, BuildStep, ItemRarity, LinkedCharacter, LinkedGearItem, LinkedSkillGroup,
    LootFilterRef, StepKind, VendorRegex,
};

pub const MAX_POB_CODE_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_IMPORT_XML_BYTES: usize = 8 * 1024 * 1024;

pub const MOBALYTICS_EXPORT_MSG: &str = "Mobalytics guides import through export codes instead of direct URL crawling. In Mobalytics, click Copy Code under Path of Building Code and paste it here, or click Download Build File and use Import file (.zip / .build).";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ImportSource {
    MaxrollGuideUrl {
        slug: String,
        url: String,
    },
    MaxrollPlannerUrl {
        id: String,
        url: String,
    },
    PobbinUrl {
        id: String,
        url: String,
    },
    PoeNinjaCharacterUrl {
        league: String,
        account: String,
        name: String,
        time_machine: Option<String>,
        url: String,
    },
    PoeNinjaPobUrl {
        id: String,
        url: String,
    },
    MobalyticsExportCode,
    UnsupportedUrl {
        host: String,
    },
    InlinePobXml(String),
    InlineJson(String),
    InlinePobCode(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MaxrollProfileInfo {
    pub index: usize,
    pub name: String,
    pub ascendancy: String,
    pub skill_steps: u32,
    pub passive_count: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MaxrollGuide {
    pub planner_id: String,
    pub title: String,
    pub author: String,
    pub source_url: Option<String>,
    pub data: Value,
    #[serde(default)]
    pub vendor_regexes: Vec<VendorRegex>,
    #[serde(default)]
    pub loot_filters: Vec<LootFilterRef>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedMaxrollBuild {
    pub planner_id: String,
    #[serde(default)]
    pub profile_index: usize,
    pub name: String,
    pub profile_name: String,
    pub author: String,
    pub source_url: Option<String>,
    pub profile: Value,
    pub items: Map<String, Value>,
    #[serde(default)]
    pub vendor_regexes: Vec<VendorRegex>,
    #[serde(default)]
    pub loot_filters: Vec<LootFilterRef>,
}

fn valid_token(value: &str, min_len: usize, max_len: usize) -> bool {
    let len = value.len();
    len >= min_len
        && len <= max_len
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

const BARE_URL_PREFIXES: [&str; 11] = [
    "pobb.in/",
    "www.pobb.in/",
    "poe.ninja/",
    "www.poe.ninja/",
    "poe2.ninja/",
    "www.poe2.ninja/",
    "maxroll.gg/",
    "www.maxroll.gg/",
    "planners.maxroll.gg/",
    "mobalytics.gg/",
    "www.mobalytics.gg/",
];

fn split_http_url(text: &str) -> Option<(String, String, Option<String>)> {
    let lower = text.to_ascii_lowercase();
    let rest = if lower.starts_with("https://") {
        &text[8..]
    } else if lower.starts_with("http://") {
        &text[7..]
    } else if BARE_URL_PREFIXES
        .iter()
        .any(|prefix| lower.starts_with(prefix))
    {
        text
    } else {
        return None;
    };
    let before_fragment = rest.split('#').next().unwrap_or(rest);
    let (before_query, query) = match before_fragment.split_once('?') {
        Some((head, q)) if !q.is_empty() => (head, Some(q.to_owned())),
        Some((head, _)) => (head, None),
        None => (before_fragment, None),
    };
    let (authority, path) = match before_query.split_once('/') {
        Some((authority, path)) => (authority, path),
        None => (before_query, ""),
    };
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    let host = authority
        .split(':')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    if host.is_empty() {
        return None;
    }
    Some((host, path.trim_matches('/').to_owned(), query))
}

fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn percent_decode_segment(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut idx = 0;
    while idx < bytes.len() {
        if bytes[idx] == b'%' {
            if idx + 2 >= bytes.len() {
                return None;
            }
            let hi = hex_nibble(bytes[idx + 1])?;
            let lo = hex_nibble(bytes[idx + 2])?;
            out.push((hi << 4) | lo);
            idx += 3;
        } else {
            out.push(bytes[idx]);
            idx += 1;
        }
    }
    let decoded = String::from_utf8(out).ok()?;
    if decoded.is_empty() || decoded.len() > 120 || decoded == "." || decoded == ".." {
        return None;
    }
    if decoded
        .chars()
        .any(|ch| ch.is_control() || ch.is_whitespace() || matches!(ch, '/' | '\\' | '?' | '#'))
    {
        return None;
    }
    Some(decoded)
}

pub fn percent_encode_query(raw: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            out.push(char::from(byte));
        } else {
            out.push('%');
            out.push(char::from(HEX[usize::from(byte >> 4)]));
            out.push(char::from(HEX[usize::from(byte & 0x0f)]));
        }
    }
    out
}

fn extract_query_param(query: &str, wanted_lower: &str) -> Option<String> {
    for pair in query.split('&') {
        let Some((key, value)) = pair.split_once('=') else {
            continue;
        };
        if key.eq_ignore_ascii_case(wanted_lower) {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_owned());
            }
        }
    }
    None
}

fn parse_poeninja_character(
    league: &str,
    raw_account: &str,
    raw_name: &str,
    query: Option<&str>,
    profile_path: bool,
) -> Result<ImportSource> {
    let Some(account) = percent_decode_segment(raw_account) else {
        return Err(Error::message("Invalid account name in poe.ninja URL."));
    };
    let Some(name) = percent_decode_segment(raw_name) else {
        return Err(Error::message("Invalid character name in poe.ninja URL."));
    };
    let time_machine = match query.and_then(|q| {
        extract_query_param(q, "timemachine").or_else(|| extract_query_param(q, "time-machine"))
    }) {
        Some(raw_tm) => {
            let Some(tm) =
                percent_decode_segment(&raw_tm).filter(|value| valid_token(value, 1, 40))
            else {
                return Err(Error::message(
                    "Invalid timemachine parameter in poe.ninja URL.",
                ));
            };
            Some(tm)
        }
        None => None,
    };
    let league_lower = league.to_ascii_lowercase();
    let encoded_account = percent_encode_query(&account);
    let encoded_name = percent_encode_query(&name);
    let mut url = if profile_path {
        format!(
            "https://poe.ninja/poe2/profile/{encoded_account}/{league_lower}/character/{encoded_name}"
        )
    } else {
        format!(
            "https://poe.ninja/poe2/builds/{league_lower}/character/{encoded_account}/{encoded_name}"
        )
    };
    if let Some(ref tm) = time_machine {
        url.push_str("?timemachine=");
        url.push_str(tm);
    }
    Ok(ImportSource::PoeNinjaCharacterUrl {
        league: league_lower,
        account,
        name,
        time_machine,
        url,
    })
}

pub fn parse_poeninja_snapshot(raw_json: &str, league: &str) -> Result<(String, String)> {
    let entries: Vec<Value> = serde_json::from_str(raw_json)
        .map_err(|err| Error::json("parsing poe.ninja snapshot versions", err))?;
    let chosen = entries
        .iter()
        .find(|entry| {
            entry
                .get("url")
                .and_then(Value::as_str)
                .is_some_and(|url| url.eq_ignore_ascii_case(league))
        })
        .ok_or_else(|| Error::message(format!("League '{league}' was not found on poe.ninja.")))?;
    let snapshot = chosen
        .get("snapshotName")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| valid_token(value, 1, 120))
        .ok_or_else(|| {
            Error::message(format!(
                "poe.ninja returned no valid snapshot for league '{league}'."
            ))
        })?;
    let name = chosen
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| {
            !name.is_empty() && name.chars().count() <= 96 && !name.chars().any(char::is_control)
        })
        .unwrap_or(league);
    Ok((snapshot.to_owned(), name.to_owned()))
}

pub fn classify_source(input: &str) -> Result<ImportSource> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err(Error::message(
            "Paste a Maxroll, poe.ninja, or pobb.in URL, PoB2 share code, or .build JSON.",
        ));
    }
    if !trimmed.contains('\n')
        && !trimmed.contains('\r')
        && !trimmed.contains(' ')
        && let Some((host, path, query)) = split_http_url(trimmed)
    {
        let segments: Vec<&str> = path.split('/').filter(|part| !part.is_empty()).collect();
        if host == "maxroll.gg" || host == "www.maxroll.gg" {
            match segments.as_slice() {
                ["poe2", "build-guides", slug, ..] if valid_token(slug, 1, 160) => {
                    let slug = (*slug).to_owned();
                    let url = format!("https://maxroll.gg/poe2/build-guides/{slug}");
                    return Ok(ImportSource::MaxrollGuideUrl { slug, url });
                }
                ["poe2", "planner", id, ..] if valid_token(id, 3, 40) => {
                    let id = (*id).to_owned();
                    let url = format!("https://maxroll.gg/poe2/planner/{id}");
                    return Ok(ImportSource::MaxrollPlannerUrl { id, url });
                }
                _ => {
                    return Err(Error::message(
                        "Use a Maxroll PoE2 guide or planner URL (maxroll.gg/poe2/build-guides/... or maxroll.gg/poe2/planner/...).",
                    ));
                }
            }
        }
        if host == "planners.maxroll.gg" {
            if let ["profiles", "poe2", id] = segments.as_slice()
                && valid_token(id, 3, 40)
            {
                let id = (*id).to_owned();
                let url = format!("https://maxroll.gg/poe2/planner/{id}");
                return Ok(ImportSource::MaxrollPlannerUrl { id, url });
            }
            return Err(Error::message(
                "Unsupported Maxroll planner link. Use maxroll.gg/poe2/planner/<id>.",
            ));
        }
        if host == "pobb.in" || host == "www.pobb.in" {
            match segments.as_slice() {
                [id] | [id, "raw"] if valid_token(id, 3, 64) => {
                    let id = (*id).to_owned();
                    let url = format!("https://pobb.in/{id}");
                    return Ok(ImportSource::PobbinUrl { id, url });
                }
                _ => {
                    return Err(Error::message(
                        "Unsupported pobb.in link. Use https://pobb.in/<id>.",
                    ));
                }
            }
        }
        if matches!(
            host.as_str(),
            "poe.ninja" | "www.poe.ninja" | "poe2.ninja" | "www.poe2.ninja"
        ) {
            if segments
                .first()
                .is_some_and(|seg| seg.eq_ignore_ascii_case("poe1"))
            {
                return Err(Error::message(
                    "Path of Exile 1 poe.ninja builds are not supported. Use a poe.ninja/poe2/... URL.",
                ));
            }
            let normalized: &[&str] = match segments.as_slice() {
                [first, rest @ ..] if first.eq_ignore_ascii_case("poe2") => rest,
                slice if host == "poe2.ninja" || host == "www.poe2.ninja" => slice,
                _ => &[],
            };
            match normalized {
                [builds_seg, league, char_seg, raw_account, raw_name, ..]
                    if builds_seg.eq_ignore_ascii_case("builds")
                        && char_seg.eq_ignore_ascii_case("character")
                        && valid_token(league, 1, 80) =>
                {
                    return parse_poeninja_character(
                        league,
                        raw_account,
                        raw_name,
                        query.as_deref(),
                        false,
                    );
                }
                [profile_seg, raw_account, league, char_seg, raw_name, ..]
                    if profile_seg.eq_ignore_ascii_case("profile")
                        && char_seg.eq_ignore_ascii_case("character")
                        && valid_token(league, 1, 80) =>
                {
                    return parse_poeninja_character(
                        league,
                        raw_account,
                        raw_name,
                        query.as_deref(),
                        true,
                    );
                }
                [pob_seg, id] if pob_seg.eq_ignore_ascii_case("pob") && valid_token(id, 3, 64) => {
                    let id = (*id).to_owned();
                    let url = format!("https://poe.ninja/poe2/pob/{id}");
                    return Ok(ImportSource::PoeNinjaPobUrl { id, url });
                }
                [pob_seg, raw_seg, id]
                    if pob_seg.eq_ignore_ascii_case("pob")
                        && raw_seg.eq_ignore_ascii_case("raw")
                        && valid_token(id, 3, 64) =>
                {
                    let id = (*id).to_owned();
                    let url = format!("https://poe.ninja/poe2/pob/{id}");
                    return Ok(ImportSource::PoeNinjaPobUrl { id, url });
                }
                _ => {
                    return Err(Error::message(
                        "Use a poe.ninja PoE2 character URL (poe.ninja/poe2/profile/<account>/<league>/character/<name> or poe.ninja/poe2/builds/<league>/character/<account>/<name>) or PoB link (poe.ninja/poe2/pob/<id>).",
                    ));
                }
            }
        }
        if host == "mobalytics.gg" || host.ends_with(".mobalytics.gg") {
            return Ok(ImportSource::MobalyticsExportCode);
        }
        return Ok(ImportSource::UnsupportedUrl { host });
    }
    if trimmed.starts_with("<PathOfBuilding2")
        || (trimmed.starts_with("<?xml") && trimmed.contains("<PathOfBuilding2"))
    {
        return Ok(ImportSource::InlinePobXml(trimmed.to_owned()));
    }
    if trimmed.starts_with('{') {
        return Ok(ImportSource::InlineJson(trimmed.to_owned()));
    }
    Ok(ImportSource::InlinePobCode(trimmed.to_owned()))
}

fn base64_value(byte: u8) -> Option<u8> {
    match byte {
        b'A'..=b'Z' => Some(byte - b'A'),
        b'a'..=b'z' => Some(byte - b'a' + 26),
        b'0'..=b'9' => Some(byte - b'0' + 52),
        b'+' | b'-' => Some(62),
        b'/' | b'_' => Some(63),
        _ => None,
    }
}

fn decode_base64_flexible(raw: &str) -> Result<Vec<u8>> {
    let mut cleaned = Vec::with_capacity(raw.len());
    for byte in raw.bytes() {
        if byte.is_ascii_whitespace() {
            continue;
        }
        if cleaned.len() >= MAX_POB_CODE_BYTES {
            return Err(Error::message("PoB2 share code exceeds size limit."));
        }
        cleaned.push(byte);
    }
    while cleaned.last() == Some(&b'=') {
        cleaned.pop();
    }
    if cleaned.is_empty() || cleaned.len() % 4 == 1 {
        return Err(Error::message("Invalid PoB2 share code."));
    }
    let mut out = Vec::with_capacity(cleaned.len() * 3 / 4);
    let (chunks, rem) = cleaned.as_chunks::<4>();
    for chunk in chunks {
        let a = base64_value(chunk[0]).ok_or_else(|| Error::message("Invalid PoB2 share code."))?;
        let b = base64_value(chunk[1]).ok_or_else(|| Error::message("Invalid PoB2 share code."))?;
        let c = base64_value(chunk[2]).ok_or_else(|| Error::message("Invalid PoB2 share code."))?;
        let d = base64_value(chunk[3]).ok_or_else(|| Error::message("Invalid PoB2 share code."))?;
        let word = (u32::from(a) << 18) | (u32::from(b) << 12) | (u32::from(c) << 6) | u32::from(d);
        out.push(((word >> 16) & 0xFF) as u8);
        out.push(((word >> 8) & 0xFF) as u8);
        out.push((word & 0xFF) as u8);
    }
    match rem.len() {
        0 => {}
        2 => {
            let a =
                base64_value(rem[0]).ok_or_else(|| Error::message("Invalid PoB2 share code."))?;
            let b =
                base64_value(rem[1]).ok_or_else(|| Error::message("Invalid PoB2 share code."))?;
            let word = (u32::from(a) << 18) | (u32::from(b) << 12);
            out.push(((word >> 16) & 0xFF) as u8);
        }
        3 => {
            let a =
                base64_value(rem[0]).ok_or_else(|| Error::message("Invalid PoB2 share code."))?;
            let b =
                base64_value(rem[1]).ok_or_else(|| Error::message("Invalid PoB2 share code."))?;
            let c =
                base64_value(rem[2]).ok_or_else(|| Error::message("Invalid PoB2 share code."))?;
            let word = (u32::from(a) << 18) | (u32::from(b) << 12) | (u32::from(c) << 6);
            out.push(((word >> 16) & 0xFF) as u8);
            out.push(((word >> 8) & 0xFF) as u8);
        }
        _ => return Err(Error::message("Invalid PoB2 share code.")),
    }
    Ok(out)
}

pub fn decode_pob_code(code: &str) -> Result<String> {
    let compressed = decode_base64_flexible(code)?;
    let mut decoder = ZlibDecoder::new(compressed.as_slice()).take(MAX_IMPORT_XML_BYTES as u64 + 1);
    let mut inflated = Vec::new();
    decoder
        .read_to_end(&mut inflated)
        .map_err(|_| Error::message("Could not decode PoB2 share code (expected base64 zlib)."))?;
    if inflated.len() > MAX_IMPORT_XML_BYTES {
        return Err(Error::message("Decoded PoB2 XML exceeds size limit."));
    }
    let xml = String::from_utf8(inflated)
        .map_err(|_| Error::message("Decoded PoB2 build is not valid UTF-8 XML."))?;
    let trimmed = xml.trim_start_matches('\u{feff}').trim();
    let doc = Document::parse(trimmed)
        .map_err(|err| Error::message(format!("Decoded PoB2 XML is malformed: {err}")))?;
    if !doc.root_element().has_tag_name("PathOfBuilding2") {
        return Err(Error::message(
            "Decoded build is not a Path of Building 2 export (Path of Exile 1 builds are not supported).",
        ));
    }
    Ok(trimmed.to_owned())
}

fn first_active_gem<'a>(group: roxmltree::Node<'a, '_>) -> Option<&'a str> {
    if group.attribute("enabled") == Some("false") {
        return None;
    }
    group.children().find_map(|gem| {
        if !gem.has_tag_name("Gem") || gem.attribute("enabled") == Some("false") {
            return None;
        }
        if gem
            .attribute("gemId")
            .is_some_and(|id| id.contains("SupportGem"))
        {
            return None;
        }
        gem.attribute("nameSpec")
            .filter(|name| !name.trim().is_empty())
            .map(str::trim)
    })
}

pub fn derive_pob_name(xml: &str, fallback: &str) -> String {
    let Ok(doc) = Document::parse(xml) else {
        return fallback.to_owned();
    };
    let root = doc.root_element();
    let build = root.children().find(|node| node.has_tag_name("Build"));
    let ascendancy = build
        .and_then(|node| node.attribute("ascendClassName"))
        .filter(|value| !value.is_empty() && *value != "None");
    let class = build
        .and_then(|node| node.attribute("className"))
        .filter(|value| !value.is_empty() && *value != "None");
    let main_group_index = build
        .and_then(|node| node.attribute("mainSocketGroup"))
        .and_then(|value| value.parse::<usize>().ok())
        .and_then(|value| value.checked_sub(1));
    let main_skill = root
        .children()
        .find(|node| node.has_tag_name("Skills"))
        .and_then(|skills| {
            let wanted = skills.attribute("activeSkillSet");
            let set = skills
                .children()
                .find(|node| {
                    node.has_tag_name("SkillSet")
                        && wanted.is_none_or(|id| node.attribute("id") == Some(id))
                })
                .unwrap_or(skills);
            let groups: Vec<_> = set
                .children()
                .filter(|node| node.has_tag_name("Skill"))
                .collect();
            main_group_index
                .and_then(|idx| groups.get(idx).copied())
                .and_then(first_active_gem)
                .or_else(|| groups.into_iter().find_map(first_active_gem))
        });
    match (ascendancy.or(class), main_skill) {
        (Some(who), Some(skill)) => format!("{who} - {skill}"),
        (Some(who), None) => format!("{who} Build"),
        (None, Some(skill)) => format!("{skill} Build"),
        (None, None) => fallback.to_owned(),
    }
}

fn find_planner_node(node: &Value) -> Option<&Value> {
    match node {
        Value::Object(map) => {
            if map.get("type").and_then(Value::as_str) == Some("planner")
                && map.get("data").is_some()
            {
                return Some(node);
            }
            map.values().find_map(find_planner_node)
        }
        Value::Array(items) => items.iter().find_map(find_planner_node),
        _ => None,
    }
}

fn parse_data_field(value: &Value) -> Result<Value> {
    match value {
        Value::String(encoded) => serde_json::from_str(encoded)
            .map_err(|err| Error::json("parsing Maxroll planner data", err)),
        Value::Object(_) => Ok(value.clone()),
        _ => Err(Error::message("Maxroll planner data field is missing.")),
    }
}

fn validate_maxroll_data(data: &Value) -> Result<()> {
    let profiles = data
        .get("profiles")
        .and_then(Value::as_array)
        .filter(|list| !list.is_empty());
    if profiles.is_none() {
        return Err(Error::message("Maxroll planner has no build profiles."));
    }
    Ok(())
}

pub fn extract_maxroll_from_html(html: &str, source_url: Option<&str>) -> Result<MaxrollGuide> {
    let marker = "window.__remixContext";
    let start = html
        .find(marker)
        .ok_or_else(|| Error::message("Could not find Maxroll guide data on that page."))?;
    let after = &html[start + marker.len()..];
    let eq = after
        .find('=')
        .ok_or_else(|| Error::message("Could not parse Maxroll guide data."))?;
    let rest = after[eq + 1..].trim_start();
    if !rest.starts_with('{') {
        return Err(Error::message("Could not parse Maxroll guide JSON."));
    }
    let ctx: Value = serde_json::Deserializer::from_str(rest)
        .into_iter::<Value>()
        .next()
        .ok_or_else(|| Error::message("Maxroll guide JSON was empty."))?
        .map_err(|err| Error::json("parsing Maxroll guide JSON", err))?;

    let loader_data = ctx
        .get("state")
        .and_then(|state| state.get("loaderData"))
        .and_then(Value::as_object)
        .ok_or_else(|| Error::message("Maxroll page has no loaderData payload."))?;

    let post = loader_data
        .get("branch-posts")
        .and_then(|entry| entry.get("post"))
        .or_else(|| {
            loader_data.values().find_map(|entry| {
                entry
                    .get("post")
                    .filter(|post| post.get("gutenbergBlock").is_some())
            })
        })
        .ok_or_else(|| Error::message("Maxroll page does not contain a build guide post."))?;

    let blocks = post
        .get("gutenbergBlock")
        .ok_or_else(|| Error::message("Maxroll guide has no embedded content blocks."))?;
    let planner = find_planner_node(blocks)
        .ok_or_else(|| Error::message("Maxroll guide does not embed a PoE2 planner."))?;

    let planner_id = planner
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("maxroll")
        .to_owned();
    let title = post
        .get("title")
        .and_then(Value::as_str)
        .or_else(|| planner.get("name").and_then(Value::as_str))
        .unwrap_or("Maxroll Build")
        .trim()
        .to_owned();
    let author = post
        .get("author")
        .and_then(|author| {
            author
                .as_str()
                .or_else(|| author.get("name").and_then(Value::as_str))
        })
        .unwrap_or_default()
        .trim()
        .to_owned();
    let data = parse_data_field(
        planner
            .get("data")
            .ok_or_else(|| Error::message("Maxroll planner is missing data."))?,
    )?;
    validate_maxroll_data(&data)?;

    let (vendor_regexes, loot_filters) = extract_maxroll_block_resources(blocks);

    Ok(MaxrollGuide {
        planner_id,
        title,
        author,
        source_url: source_url.map(str::to_owned),
        data,
        vendor_regexes,
        loot_filters,
    })
}

pub fn parse_maxroll_planner_json(raw: &str, source_url: Option<&str>) -> Result<MaxrollGuide> {
    let root: Value = serde_json::from_str(raw)
        .map_err(|err| Error::json("parsing Maxroll planner JSON", err))?;
    let (planner_id, title, author, data) = if let Some(inner) = root.get("data") {
        let data = parse_data_field(inner)?;
        let planner_id = root
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("maxroll")
            .to_owned();
        let title = root
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("Maxroll Build")
            .trim()
            .to_owned();
        let author = data
            .get("author")
            .and_then(|author| {
                author
                    .as_str()
                    .or_else(|| author.get("name").and_then(Value::as_str))
            })
            .unwrap_or_default()
            .trim()
            .to_owned();
        (planner_id, title, author, data)
    } else if root.get("profiles").is_some() {
        let title = root
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("Maxroll Build")
            .trim()
            .to_owned();
        let author = root
            .get("author")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_owned();
        ("maxroll".to_owned(), title, author, root)
    } else {
        return Err(Error::message("JSON is not a Maxroll PoE2 planner export."));
    };
    validate_maxroll_data(&data)?;
    let (vendor_regexes, loot_filters) = data
        .get("globalNotes")
        .and_then(Value::as_str)
        .map(|notes| extract_text_resources(notes, "guide"))
        .unwrap_or_default();
    Ok(MaxrollGuide {
        planner_id,
        title,
        author,
        source_url: source_url.map(str::to_owned),
        data,
        vendor_regexes,
        loot_filters,
    })
}

pub fn list_maxroll_profiles(game: &GameData, guide: &MaxrollGuide) -> Vec<MaxrollProfileInfo> {
    let Some(profiles) = guide.data.get("profiles").and_then(Value::as_array) else {
        return Vec::new();
    };
    profiles
        .iter()
        .enumerate()
        .map(|(index, profile)| {
            let name = profile
                .get("name")
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
                .unwrap_or("Default")
                .trim()
                .to_owned();
            let asc_id = profile
                .get("ascendancy")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let ascendancy = game
                .ascendancies
                .get(asc_id)
                .cloned()
                .unwrap_or_else(|| asc_id.to_owned());
            let skill_steps = profile
                .get("skills")
                .and_then(|skills| skills.get("steps"))
                .and_then(Value::as_array)
                .map_or(0, |steps| steps.len() as u32);
            let passive_count = profile
                .get("passives")
                .and_then(|passives| passives.get("variants"))
                .and_then(Value::as_array)
                .and_then(|variants| variants.first())
                .and_then(|variant| {
                    variant
                        .get("history")
                        .or_else(|| variant.get("nodes"))
                        .and_then(Value::as_array)
                })
                .map_or(0, |nodes| nodes.len() as u32);
            MaxrollProfileInfo {
                index,
                name,
                ascendancy,
                skill_steps,
                passive_count,
            }
        })
        .collect()
}

pub fn select_maxroll_profile(
    guide: &MaxrollGuide,
    profile_index: usize,
) -> Result<ImportedMaxrollBuild> {
    let profiles = guide
        .data
        .get("profiles")
        .and_then(Value::as_array)
        .ok_or_else(|| Error::message("Maxroll planner has no profiles."))?;
    let profile = profiles.get(profile_index).ok_or_else(|| {
        Error::message(format!("Maxroll profile index {profile_index} not found."))
    })?;
    let profile_name = profile
        .get("name")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .unwrap_or("Default")
        .trim()
        .to_owned();

    let mut needed_ids: HashSet<String> = HashSet::new();
    if let Some(variants) = profile
        .get("equipment")
        .and_then(|eq| eq.get("variants"))
        .and_then(Value::as_array)
    {
        for variant in variants {
            if let Some(slots) = variant.get("items").and_then(Value::as_object) {
                for val in slots.values() {
                    if let Some(num) = val.as_u64() {
                        needed_ids.insert(num.to_string());
                    } else if let Some(text) = val.as_str() {
                        needed_ids.insert(text.to_owned());
                    }
                }
            }
        }
    }

    let mut items = Map::new();
    if let Some(all_items) = guide.data.get("items").and_then(Value::as_object) {
        for id in needed_ids {
            if let Some(item) = all_items.get(&id) {
                items.insert(id, item.clone());
            }
        }
    }

    let name = if profiles.len() > 1 {
        format!("{} ({})", guide.title, profile_name)
    } else {
        guide.title.clone()
    };

    Ok(ImportedMaxrollBuild {
        planner_id: guide.planner_id.clone(),
        profile_index,
        name,
        profile_name,
        author: guide.author.clone(),
        source_url: guide.source_url.clone(),
        profile: profile.clone(),
        items,
        vendor_regexes: guide.vendor_regexes.clone(),
        loot_filters: guide.loot_filters.clone(),
    })
}

pub fn safe_file_slug(text: &str) -> String {
    let mut slug = String::new();
    let mut dash = false;
    for ch in text.chars() {
        if slug.len() >= 48 {
            break;
        }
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
    let trimmed = slug.trim_matches('-');
    if trimmed.is_empty() {
        "build".to_owned()
    } else {
        trimmed.to_owned()
    }
}

pub fn maxroll_slot_label(slot: &str) -> Option<&'static str> {
    match slot {
        "Weapon" | "Weapon1" => Some("Weapon1"),
        "Offhand" | "Offhand1" => Some("Offhand"),
        "Weapon2" => Some("Weapon2"),
        "Offhand2" => Some("Offhand2"),
        "Weapon3" => Some("Weapon3"),
        "Offhand3" => Some("Offhand3"),
        "Helm" => Some("Helm"),
        "BodyArmour" => Some("BodyArmour"),
        "Gloves" => Some("Gloves"),
        "Boots" => Some("Boots"),
        "Belt" => Some("Belt"),
        "Amulet" => Some("Amulet"),
        "Ring" | "Ring1" => Some("Ring1"),
        "Ring2" => Some("Ring2"),
        "Flask1" => Some("Flask1"),
        "Flask2" => Some("Flask2"),
        "Charm1" => Some("Charm1"),
        "Charm2" => Some("Charm2"),
        "Charm3" => Some("Charm3"),
        _ => None,
    }
}

pub fn maxroll_item_title(
    base: &str,
    unique: Option<&str>,
    rarity: Option<&str>,
) -> (String, String) {
    let class_name = if base.contains("/Sceptres/") {
        "Sceptre"
    } else if base.contains("/Wands/") {
        "Wand"
    } else if base.contains("/Staves/") {
        "Staff"
    } else if base.contains("/Quarterstaves/") || base.contains("/Warstaves/") {
        "Quarterstaff"
    } else if base.contains("/Bows/") {
        "Bow"
    } else if base.contains("/Crossbows/") {
        "Crossbow"
    } else if base.contains("/OneHandMaces/") {
        "One Hand Mace"
    } else if base.contains("/TwoHandMaces/") {
        "Two Hand Mace"
    } else if base.contains("/Spears/") {
        "Spear"
    } else if base.contains("/Daggers/") {
        "Dagger"
    } else if base.contains("/Flails/") {
        "Flail"
    } else if base.contains("/Talismans/") {
        "Talisman"
    } else if base.contains("/Focus") || base.contains("/Foci/") {
        "Focus"
    } else if base.contains("/Bucklers/") {
        "Buckler"
    } else if base.contains("/Shields/") {
        "Shield"
    } else if base.contains("/Quivers/") {
        "Quiver"
    } else if base.contains("/Helmets/") {
        "Helmet"
    } else if base.contains("/BodyArmours/") {
        "Body Armour"
    } else if base.contains("/Gloves/") {
        "Gloves"
    } else if base.contains("/Boots/") {
        "Boots"
    } else if base.contains("/Belts/") {
        "Belt"
    } else if base.contains("/Amulets/") {
        "Amulet"
    } else if base.contains("/Rings/") {
        "Ring"
    } else if base.contains("/Flasks/") && base.contains("Life") {
        "Life Flask"
    } else if base.contains("/Flasks/") && base.contains("Mana") {
        "Mana Flask"
    } else if base.contains("/Flasks/") {
        "Flask"
    } else if base.contains("/Charms/") {
        "Charm"
    } else {
        base.rsplit('/').next().unwrap_or("Item")
    };

    if rarity == Some("unique") || unique.is_some() {
        (format!("Unique {class_name}"), "Unique".to_owned())
    } else {
        (class_name.to_owned(), String::new())
    }
}

fn format_number(value: f64) -> String {
    if (value - value.round()).abs() < 1e-6 {
        format!("{}", value.round() as i64)
    } else {
        format!("{value:.1}")
    }
}

pub fn format_maxroll_stat(stat_id: &str, value: Option<f64>) -> Option<String> {
    let val = value.map(format_number);
    let plus = |suffix: &str| match &val {
        Some(n) => format!("+{n} {suffix}"),
        None => suffix.to_owned(),
    };
    let pct_plus = |suffix: &str| match &val {
        Some(n) => format!("+{n}% {suffix}"),
        None => suffix.to_owned(),
    };
    let inc = |suffix: &str| match &val {
        Some(n) => format!("{n}% increased {suffix}"),
        None => format!("increased {suffix}"),
    };

    let known = match stat_id {
        "base_maximum_life" => Some(plus("to maximum Life")),
        "base_maximum_mana" => Some(plus("to maximum Mana")),
        "base_maximum_energy_shield" | "local_energy_shield" => {
            Some(plus("to maximum Energy Shield"))
        }
        "base_spirit_from_equipment" | "base_spirit" => Some(plus("to Spirit")),
        "local_spirit_+%" => Some(inc("Spirit")),
        "base_fire_damage_resistance_%" => Some(pct_plus("to Fire Resistance")),
        "base_cold_damage_resistance_%" => Some(pct_plus("to Cold Resistance")),
        "base_lightning_damage_resistance_%" => Some(pct_plus("to Lightning Resistance")),
        "base_chaos_damage_resistance_%" => Some(pct_plus("to Chaos Resistance")),
        "base_resist_all_elements_%" => Some(pct_plus("to all Elemental Resistances")),
        "pseudo.pseudo_total_resistance" | "pseudo.pseudo_total_elemental_resistance" => {
            Some(pct_plus("to Elemental Resistances"))
        }
        "minion_skill_gem_level_+" => Some(plus("to Level of all Minion Skills")),
        "spell_skill_gem_level_+" => Some(plus("to Level of all Spell Skills")),
        "fire_skill_gem_level_+" => Some(plus("to Level of all Fire Skills")),
        "cold_skill_gem_level_+" => Some(plus("to Level of all Cold Skills")),
        "lightning_skill_gem_level_+" => Some(plus("to Level of all Lightning Skills")),
        "projectile_skill_gem_level_+" => Some(plus("to Level of all Projectile Skills")),
        "melee_skill_gem_level_+" => Some(plus("to Level of all Melee Skills")),
        "allies_in_presence_damage_+%" => Some(inc("Damage for Allies in your Presence")),
        "additional_strength" => Some(plus("to Strength")),
        "additional_dexterity" => Some(plus("to Dexterity")),
        "additional_intelligence" => Some(plus("to Intelligence")),
        "additional_all_attributes" => Some(plus("to all Attributes")),
        "base_movement_velocity_+%" => Some(inc("Movement Speed")),
        "base_cast_speed_+%" => Some(inc("Cast Speed")),
        "attack_speed_+%" => Some(inc("Attack Speed")),
        "local_energy_shield_+%" => Some(inc("Energy Shield")),
        "local_armour_and_energy_shield_+%" => Some(inc("Armour and Energy Shield")),
        "local_physical_damage_reduction_rating_+%" => Some(inc("Armour")),
        "local_evasion_rating_+%" => Some(inc("Evasion Rating")),
        "spell_damage_+%" => Some(inc("Spell Damage")),
        "fire_damage_+%" => Some(inc("Fire Damage")),
        "cold_damage_+%" => Some(inc("Cold Damage")),
        "lightning_damage_+%" => Some(inc("Lightning Damage")),
        "physical_damage_+%" => Some(inc("Physical Damage")),
        "elemental_damage_+%" => Some(inc("Elemental Damage")),
        "critical_strike_chance_+%" | "spell_critical_strike_chance_+%" => {
            Some(inc("Critical Hit Chance"))
        }
        "base_critical_strike_multiplier_+" => Some(pct_plus("to Critical Damage Bonus")),
        "mana_regeneration_rate_+%" => Some(inc("Mana Regeneration Rate")),
        "life_regeneration_rate_per_minute_%" => Some(inc("Life Regeneration Rate")),
        _ => None,
    };
    if known.is_some() {
        return known;
    }

    let cleaned = stat_id
        .strip_prefix("pseudo.pseudo_")
        .or_else(|| stat_id.strip_prefix("pseudo."))
        .unwrap_or(stat_id);
    if cleaned.contains("hash") || cleaned.contains("radius") || cleaned.contains("jewel_socket") {
        return None;
    }
    let is_inc = cleaned.ends_with("_+%");
    let is_pct = cleaned.ends_with("_%") && !is_inc;
    let is_plus = cleaned.ends_with("_+");
    let base = cleaned
        .trim_end_matches("_+%")
        .trim_end_matches("_%")
        .trim_end_matches("_+");
    let stem = base
        .strip_prefix("base_")
        .or_else(|| base.strip_prefix("local_"))
        .unwrap_or(base);
    let words = stem.replace('_', " ");
    let words = words.trim();
    if words.is_empty() {
        return None;
    }
    if is_inc {
        Some(inc(words))
    } else if is_pct {
        Some(pct_plus(words))
    } else if is_plus {
        Some(plus(words))
    } else {
        Some(match &val {
            Some(n) => format!("{n} {words}"),
            None => words.to_owned(),
        })
    }
}

const MAX_VENDOR_REGEX_LEN: usize = 250;
const MAX_EXTRACTED_REGEXES: usize = 6;
const MAX_EXTRACTED_FILTERS: usize = 6;

const VENDOR_KEYWORDS: [&str; 32] = [
    "movement", "speed", "spirit", "life", "mana", "energy", "shield", "resist", "fire", "cold",
    "light", "chaos", "minion", "spell", "attack", "cast", "crit", "socket", "phys", "grenade",
    "bow", "wand", "sceptre", "staff", "mace", "crossbow", "level", "skill", "rune", "armour",
    "evasion", "damage",
];

fn looks_like_vendor_regex(candidate: &str) -> bool {
    let trimmed = candidate.trim();
    let len = trimmed.len();
    if !(6..=MAX_VENDOR_REGEX_LEN).contains(&len) {
        return false;
    }
    if !trimmed.contains('|')
        || trimmed.contains("||")
        || trimmed.contains("http://")
        || trimmed.contains("https://")
        || trimmed.contains('<')
        || trimmed.contains('>')
        || trimmed.contains('\n')
    {
        return false;
    }
    if trimmed.starts_with('|') && trimmed.ends_with('|') {
        return false;
    }
    if trimmed
        .trim_matches('"')
        .split('|')
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .count()
        < 2
    {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    VENDOR_KEYWORDS.iter().any(|word| lower.contains(word))
        || lower.contains("ms|")
        || lower.contains("|ms")
        || lower.contains("\\+")
}

pub fn strip_pob_color_codes(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'^' && index + 1 < bytes.len() {
            let next = bytes[index + 1];
            if (next == b'x' || next == b'X')
                && index + 8 <= bytes.len()
                && bytes[index + 2..index + 8]
                    .iter()
                    .all(u8::is_ascii_hexdigit)
            {
                index += 8;
                continue;
            }
            if next.is_ascii_digit() {
                index += 2;
                continue;
            }
        }
        let Some(ch) = text[index..].chars().next() else {
            break;
        };
        out.push(ch);
        index += ch.len_utf8();
    }
    out
}

fn looks_like_bare_regex_line(candidate: &str) -> bool {
    let trimmed = candidate.trim();
    if !looks_like_vendor_regex(trimmed) {
        return false;
    }
    if trimmed.contains(". ") || trimmed.contains("! ") || trimmed.contains("? ") {
        return false;
    }
    trimmed
        .trim_matches('"')
        .split('|')
        .all(|segment| segment.split_whitespace().count() <= 5)
}

fn is_heading_label(line: &str) -> bool {
    let raw = line.trim();
    let trimmed = raw.trim_matches('#').trim_end_matches(':').trim();
    if trimmed.is_empty() || trimmed.len() > 48 || trimmed.contains('|') {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    lower.contains("vendor")
        || lower.contains("regex")
        || (raw.ends_with(':')
            && (lower.contains("act ") || lower.contains("town") || lower.contains("shop")))
}

fn is_loot_filter_url(url: &str) -> bool {
    let Some((host, path, _)) = split_http_url(url) else {
        return false;
    };
    if !url.to_ascii_lowercase().starts_with("https://") {
        return false;
    }
    host == "filterblade.xyz"
        || host == "www.filterblade.xyz"
        || host == "poe2filter.com"
        || host == "www.poe2filter.com"
        || ((host == "pathofexile.com" || host == "www.pathofexile.com")
            && path.to_ascii_lowercase().starts_with("item-filter"))
        || path.to_ascii_lowercase().ends_with(".filter")
}

fn clean_url_token(token: &str) -> &str {
    token.trim_matches(|ch: char| {
        matches!(
            ch,
            '(' | ')' | '[' | ']' | '<' | '>' | '"' | '\'' | ',' | '.' | ';'
        )
    })
}

fn label_for_filter_url(url: &str, hint: Option<&str>) -> String {
    if let Some(text) = hint
        .map(str::trim)
        .filter(|value| !value.is_empty() && !value.starts_with("http"))
    {
        return text.chars().take(64).collect();
    }
    if url.contains("filterblade.xyz") {
        "FilterBlade Loot Filter".to_owned()
    } else if url.contains("pathofexile.com/item-filter") {
        "PoE2 Online Item Filter".to_owned()
    } else if url.contains("poe2filter.com") {
        "PoE2Filter".to_owned()
    } else {
        "Loot Filter".to_owned()
    }
}

pub fn extract_text_resources(text: &str, source: &str) -> (Vec<VendorRegex>, Vec<LootFilterRef>) {
    let mut regexes = Vec::new();
    let mut seen_regex = HashSet::new();
    let mut filters = Vec::new();
    let mut seen_filter = HashSet::new();
    let mut current_label: Option<String> = None;

    let cleaned_text = strip_pob_color_codes(text);
    for raw_line in cleaned_text.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        for token in line.split_whitespace() {
            let candidate = clean_url_token(token);
            if filters.len() < MAX_EXTRACTED_FILTERS
                && is_loot_filter_url(candidate)
                && seen_filter.insert(candidate.to_owned())
            {
                filters.push(LootFilterRef {
                    label: label_for_filter_url(candidate, None),
                    url: candidate.to_owned(),
                });
            }
        }
        if is_heading_label(line) {
            current_label = Some(
                line.trim_matches('#')
                    .trim_end_matches(':')
                    .trim()
                    .to_owned(),
            );
            continue;
        }
        let mut extracted_on_line = false;
        for quote in ['`', '"'] {
            let mut rest = line;
            while let Some(start) = rest.find(quote) {
                let after = &rest[start + 1..];
                let Some(end) = after.find(quote) else {
                    break;
                };
                let inner = after[..end].trim();
                let formatted = if quote == '"' {
                    format!("\"{inner}\"")
                } else {
                    inner.to_owned()
                };
                if looks_like_vendor_regex(&formatted) {
                    extracted_on_line = true;
                    if regexes.len() < MAX_EXTRACTED_REGEXES && seen_regex.insert(formatted.clone())
                    {
                        regexes.push(VendorRegex {
                            label: current_label
                                .clone()
                                .unwrap_or_else(|| "Vendor regex".to_owned()),
                            pattern: formatted,
                            source: source.to_owned(),
                        });
                    }
                }
                rest = &after[end + 1..];
            }
        }
        if !extracted_on_line {
            let cleaned_line = line.trim_matches('`').trim();
            if regexes.len() < MAX_EXTRACTED_REGEXES
                && looks_like_bare_regex_line(cleaned_line)
                && seen_regex.insert(cleaned_line.to_owned())
            {
                regexes.push(VendorRegex {
                    label: current_label
                        .clone()
                        .unwrap_or_else(|| "Vendor regex".to_owned()),
                    pattern: cleaned_line.to_owned(),
                    source: source.to_owned(),
                });
            }
        }
    }

    (regexes, filters)
}

fn collect_block_text(node: &Value, text_out: &mut String, links_out: &mut Vec<(String, String)>) {
    match node {
        Value::Object(map) => {
            if map.get("type").and_then(Value::as_str) == Some("planner") {
                return;
            }
            if map.get("type").and_then(Value::as_str) == Some("link")
                && let Some(url) = map.get("url").and_then(Value::as_str)
            {
                let mut label = String::new();
                if let Some(children) = map.get("children").and_then(Value::as_array) {
                    for child in children {
                        if let Some(text) = child.get("text").and_then(Value::as_str) {
                            label.push_str(text);
                        }
                    }
                }
                links_out.push((url.to_owned(), label));
            }
            if let Some(text) = map.get("text").and_then(Value::as_str) {
                text_out.push_str(text);
                text_out.push('\n');
            }
            if let Some(code) = map.get("code").and_then(Value::as_str) {
                text_out.push_str(code);
                text_out.push('\n');
            }
            for value in map.values() {
                collect_block_text(value, text_out, links_out);
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_block_text(item, text_out, links_out);
            }
        }
        _ => {}
    }
}

pub fn extract_maxroll_block_resources(blocks: &Value) -> (Vec<VendorRegex>, Vec<LootFilterRef>) {
    let mut text = String::new();
    let mut links = Vec::new();
    collect_block_text(blocks, &mut text, &mut links);
    let (regexes, mut filters) = extract_text_resources(&text, "guide");
    let mut seen: HashSet<String> = filters.iter().map(|item| item.url.clone()).collect();
    for (url, label) in links {
        let candidate = clean_url_token(&url);
        if filters.len() >= MAX_EXTRACTED_FILTERS {
            break;
        }
        if is_loot_filter_url(candidate) && seen.insert(candidate.to_owned()) {
            filters.push(LootFilterRef {
                label: label_for_filter_url(candidate, Some(&label)),
                url: candidate.to_owned(),
            });
        }
    }
    (regexes, filters)
}

const CLASS_MATCHED_SLOTS: [&str; 7] = [
    "Helmets",
    "Body Armours",
    "Gloves",
    "Boots",
    "Belts",
    "Amulets",
    "Rings",
];
const ALWAYS_SHOWN_CLASSES: [&str; 3] = ["Amulets", "Rings", "Belts"];
const SKIPPED_VENDOR_CLASSES: [&str; 4] = ["Life Flasks", "Mana Flasks", "Charms", "Jewels"];
const MAX_VENDOR_BASES_GROUP_LEN: usize = 130;

fn item_class_for_title<'a>(game: &'a GameData, title: &str) -> Option<&'a str> {
    if let Some(base) = game.base_items.get(title) {
        return Some(base.item_class.as_str());
    }
    let singular = title.strip_prefix("Unique ").unwrap_or(title);
    let plurals = [
        singular.to_owned(),
        format!("{singular}s"),
        singular
            .replace("Staff", "Staves")
            .replace("staff", "staves"),
        singular.replace("Focus", "Foci"),
    ];
    game.base_items
        .values()
        .map(|base| base.item_class.as_str())
        .find(|class| plurals.iter().any(|plural| plural == class))
}

fn class_alternation(classes: &[&str]) -> Option<String> {
    match classes {
        [] => None,
        [one] => Some(format!("ss: {one}")),
        many => Some(format!("ss: ({})", many.join("|"))),
    }
}

fn push_alternative(body: &mut String, term: &str, limit: usize) -> bool {
    let extra = if body.is_empty() {
        term.len()
    } else {
        term.len() + 1
    };
    if body.len() + extra > limit {
        return false;
    }
    if !body.is_empty() {
        body.push('|');
    }
    body.push_str(term);
    true
}

fn vendor_bases_group(game: &GameData, steps: &[BuildStep]) -> (String, Vec<&'static str>) {
    let mut bases: Vec<&str> = Vec::new();
    let mut classes: Vec<&'static str> = Vec::new();
    let mut other_classes: Vec<String> = Vec::new();
    let rares = steps
        .iter()
        .filter(|step| step.kind == StepKind::Item && !step.title.starts_with("Unique "));
    for step in rares {
        let Some(class) = item_class_for_title(game, &step.title) else {
            continue;
        };
        if SKIPPED_VENDOR_CLASSES.contains(&class) {
            continue;
        }
        if let Some(slot) = CLASS_MATCHED_SLOTS.iter().find(|slot| **slot == class) {
            if !classes.contains(slot) {
                classes.push(slot);
            }
        } else if game.base_items.contains_key(&step.title) {
            if !bases.contains(&step.title.as_str()) {
                bases.push(&step.title);
            }
        } else if !other_classes.iter().any(|known| known == class) {
            other_classes.push(class.to_owned());
        }
    }
    let mut all_classes: Vec<&str> = other_classes.iter().map(String::as_str).collect();
    all_classes.extend(classes.iter().copied());
    let mut body = String::new();
    let class_part = class_alternation(&all_classes).unwrap_or_default();
    let base_limit = MAX_VENDOR_BASES_GROUP_LEN.saturating_sub(class_part.len() + 1);
    let mut alternatives = 0;
    for base in bases {
        if push_alternative(&mut body, base, base_limit) {
            alternatives += 1;
        }
    }
    if !class_part.is_empty()
        && push_alternative(&mut body, &class_part, MAX_VENDOR_BASES_GROUP_LEN)
    {
        alternatives += 1;
    }
    let quoted = match alternatives {
        0 => String::new(),
        1 => format!("\"{body}\" "),
        _ => format!("\"({body})\" "),
    };
    let jewellery = ALWAYS_SHOWN_CLASSES
        .into_iter()
        .filter(|class| classes.contains(class))
        .collect();
    (quoted, jewellery)
}

pub fn suggest_vendor_regex(game: &GameData, steps: &[BuildStep]) -> Option<VendorRegex> {
    let mut terms: Vec<&'static str> = Vec::new();
    let mut all_mods = String::new();
    for step in steps.iter().filter(|step| step.kind == StepKind::Item) {
        all_mods.push_str(&step.title.to_ascii_lowercase());
        all_mods.push('\n');
        for line in &step.mods {
            all_mods.push_str(&line.to_ascii_lowercase());
            all_mods.push('\n');
        }
    }
    if all_mods.is_empty() {
        return None;
    }
    terms.push("movement speed");
    let rules: [(&str, &str); 18] = [
        ("minion skill", "minion skills"),
        ("minion", "minion"),
        ("spell skill", "spell skills"),
        ("fire skill", "fire skills"),
        ("cold skill", "cold skills"),
        ("lightning skill", "lightning skills"),
        ("projectile skill", "projectile skills"),
        ("melee skill", "melee skills"),
        ("spirit", "spirit"),
        ("spell damage", "spell damage"),
        ("fire damage", "fire damage"),
        ("cold damage", "cold damage"),
        ("lightning damage", "lightning damage"),
        ("physical damage", "physical damage"),
        ("attack speed", "attack speed"),
        ("cast speed", "cast speed"),
        ("maximum life", "maximum life"),
        ("energy shield", "energy shield"),
    ];
    for (needle, term) in rules {
        if all_mods.contains(needle) && !terms.contains(&term) {
            terms.push(term);
        }
        if terms.len() >= 6 {
            break;
        }
    }
    if all_mods.contains("resist") && terms.len() < 7 && !terms.contains(&"resistance") {
        terms.push("resistance");
    }
    if terms.len() < 2 {
        for fallback in ["maximum life", "resistance"] {
            if !terms.contains(&fallback) {
                terms.push(fallback);
            }
        }
    }
    let (bases_quoted, jewellery) = vendor_bases_group(game, steps);
    let all_terms = terms.clone();
    terms.retain(|term| {
        !all_terms
            .iter()
            .any(|other| other != term && term.contains(other))
    });
    let mods_limit = MAX_VENDOR_REGEX_LEN - bases_quoted.len() - 2;
    let mut body = String::new();
    if !bases_quoted.is_empty()
        && let Some(always) = class_alternation(&jewellery)
    {
        push_alternative(&mut body, &always, mods_limit);
    }
    for term in terms {
        if !push_alternative(&mut body, term, mods_limit) {
            break;
        }
    }
    if body.is_empty() {
        return None;
    }
    Some(VendorRegex {
        label: "Vendor regex".to_owned(),
        pattern: format!("{bases_quoted}\"{body}\""),
        source: "suggested".to_owned(),
    })
}

const MAX_ZIP_ENTRIES: usize = 32;
const MAX_ZIP_ENTRY_BYTES: usize = 4 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES: usize = 16 * 1024 * 1024;
const MAX_RUNTIME_ZIP_BYTES: usize = 220 * 1024 * 1024;
const MAX_RUNTIME_ENTRY_BYTES: usize = 32 * 1024 * 1024;
const MAX_RUNTIME_TOTAL_BYTES: usize = 128 * 1024 * 1024;
const MAX_RUNTIME_ENTRIES: usize = 4096;

fn read_u16_le(bytes: &[u8], offset: usize) -> Option<u16> {
    let slice = bytes.get(offset..offset + 2)?;
    Some(u16::from_le_bytes([slice[0], slice[1]]))
}

fn read_u32_le(bytes: &[u8], offset: usize) -> Option<u32> {
    let slice = bytes.get(offset..offset + 4)?;
    Some(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn find_eocd(bytes: &[u8]) -> Option<usize> {
    if bytes.len() < 22 {
        return None;
    }
    let min_pos = bytes.len().saturating_sub(22 + 65_535);
    let mut pos = bytes.len() - 22;
    loop {
        if bytes.get(pos..pos + 4) == Some(&[0x50, 0x4b, 0x05, 0x06]) {
            let comment_len = usize::from(read_u16_le(bytes, pos + 20)?);
            if pos + 22 + comment_len == bytes.len() {
                return Some(pos);
            }
        }
        if pos == min_pos {
            return None;
        }
        pos -= 1;
    }
}

fn is_supported_archive_entry(name: &str) -> bool {
    if name.ends_with('/')
        || name.starts_with('/')
        || name.starts_with('\\')
        || name.split(['/', '\\']).any(|seg| seg == "..")
    {
        return false;
    }
    let lower = name.to_ascii_lowercase();
    if lower.starts_with("__macosx/")
        || lower
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or("")
            .starts_with("._")
    {
        return false;
    }
    std::path::Path::new(name).extension().is_some_and(|ext| {
        ext.eq_ignore_ascii_case("build")
            || ext.eq_ignore_ascii_case("xml")
            || ext.eq_ignore_ascii_case("json")
    })
}

pub fn extract_zip_build_entries(bytes: &[u8]) -> Result<Vec<(String, String)>> {
    if bytes.len() > MAX_ZIP_TOTAL_BYTES {
        return Err(Error::message("Build archive exceeds 16 MB size limit."));
    }
    let eocd = find_eocd(bytes)
        .ok_or_else(|| Error::message("Uploaded file is not a valid ZIP archive."))?;
    let entry_count = usize::from(
        read_u16_le(bytes, eocd + 10)
            .ok_or_else(|| Error::message("Malformed ZIP central directory count."))?,
    );
    let cd_size = read_u32_le(bytes, eocd + 12)
        .ok_or_else(|| Error::message("Malformed ZIP central directory size."))?
        as usize;
    let cd_offset = read_u32_le(bytes, eocd + 16)
        .ok_or_else(|| Error::message("Malformed ZIP central directory offset."))?
        as usize;
    let cd_end = cd_offset
        .checked_add(cd_size)
        .filter(|&end| end <= bytes.len())
        .ok_or_else(|| Error::message("ZIP central directory points outside archive."))?;

    let mut pos = cd_offset;
    let mut total_uncompressed = 0_usize;
    let mut extracted = Vec::new();
    for _ in 0..entry_count {
        if pos >= cd_end {
            break;
        }
        if bytes.get(pos..pos + 4) != Some(&[0x50, 0x4b, 0x01, 0x02]) {
            return Err(Error::message("Malformed ZIP central directory header."));
        }
        let method = read_u16_le(bytes, pos + 10)
            .ok_or_else(|| Error::message("Malformed ZIP compression method."))?;
        let comp_size = read_u32_le(bytes, pos + 20)
            .ok_or_else(|| Error::message("Malformed ZIP compressed size."))?
            as usize;
        let name_len = usize::from(
            read_u16_le(bytes, pos + 28)
                .ok_or_else(|| Error::message("Malformed ZIP entry name length."))?,
        );
        let extra_len = usize::from(
            read_u16_le(bytes, pos + 30)
                .ok_or_else(|| Error::message("Malformed ZIP entry extra length."))?,
        );
        let comment_len = usize::from(
            read_u16_le(bytes, pos + 32)
                .ok_or_else(|| Error::message("Malformed ZIP entry comment length."))?,
        );
        let local_offset = read_u32_le(bytes, pos + 42)
            .ok_or_else(|| Error::message("Malformed ZIP local header offset."))?
            as usize;
        let name_end = pos
            .checked_add(46)
            .and_then(|start| start.checked_add(name_len))
            .filter(|&end| end <= cd_end)
            .ok_or_else(|| Error::message("Malformed ZIP entry name bounds."))?;
        let name = String::from_utf8_lossy(&bytes[pos + 46..name_end]).into_owned();
        pos = name_end
            .checked_add(extra_len)
            .and_then(|next| next.checked_add(comment_len))
            .ok_or_else(|| Error::message("Malformed ZIP central directory advance."))?;

        if !is_supported_archive_entry(&name) {
            continue;
        }
        if extracted.len() >= MAX_ZIP_ENTRIES {
            return Err(Error::message(
                "Build archive contains too many build files (max 32).",
            ));
        }
        if bytes.get(local_offset..local_offset + 4) != Some(&[0x50, 0x4b, 0x03, 0x04]) {
            return Err(Error::message("Malformed ZIP local file header."));
        }
        let local_name_len = usize::from(
            read_u16_le(bytes, local_offset + 26)
                .ok_or_else(|| Error::message("Malformed ZIP local name length."))?,
        );
        let local_extra_len = usize::from(
            read_u16_le(bytes, local_offset + 28)
                .ok_or_else(|| Error::message("Malformed ZIP local extra length."))?,
        );
        let data_start = local_offset
            .checked_add(30)
            .and_then(|start| start.checked_add(local_name_len))
            .and_then(|start| start.checked_add(local_extra_len))
            .ok_or_else(|| Error::message("Malformed ZIP data offset."))?;
        let data_end = data_start
            .checked_add(comp_size)
            .filter(|&end| end <= bytes.len())
            .ok_or_else(|| Error::message("ZIP entry data points outside archive."))?;
        let raw_slice = &bytes[data_start..data_end];
        let payload = match method {
            0 => {
                if raw_slice.len() > MAX_ZIP_ENTRY_BYTES {
                    return Err(Error::message("Build entry inside ZIP exceeds 4 MB limit."));
                }
                raw_slice.to_vec()
            }
            8 => {
                let mut decoder =
                    DeflateDecoder::new(raw_slice).take(MAX_ZIP_ENTRY_BYTES as u64 + 1);
                let mut out = Vec::new();
                decoder.read_to_end(&mut out).map_err(|_| {
                    Error::message(format!("Could not decompress {name} from ZIP."))
                })?;
                if out.len() > MAX_ZIP_ENTRY_BYTES {
                    return Err(Error::message("Build entry inside ZIP exceeds 4 MB limit."));
                }
                out
            }
            other => {
                return Err(Error::message(format!(
                    "Unsupported ZIP compression method {other} for {name}."
                )));
            }
        };
        total_uncompressed = total_uncompressed.saturating_add(payload.len());
        if total_uncompressed > MAX_ZIP_TOTAL_BYTES {
            return Err(Error::message(
                "Uncompressed ZIP archive exceeds 16 MB limit.",
            ));
        }
        let text = String::from_utf8(payload)
            .map_err(|_| Error::message(format!("ZIP entry {name} is not valid UTF-8.")))?;
        let base_name = name.rsplit(['/', '\\']).next().unwrap_or(&name).to_owned();
        extracted.push((base_name, text));
    }

    if extracted.is_empty() {
        return Err(Error::message(
            "ZIP archive contained no .build, .xml, or .json build files.",
        ));
    }
    Ok(extracted)
}

fn is_safe_zip_rel_path(raw: &str) -> Option<String> {
    let normalized = raw.replace('\\', "/");
    if normalized.is_empty()
        || normalized.ends_with('/')
        || normalized.starts_with('/')
        || normalized.contains(':')
        || normalized.contains('\0')
    {
        return None;
    }
    let mut parts = Vec::new();
    for seg in normalized.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return None;
        }
        parts.push(seg);
    }
    if parts.is_empty() {
        return None;
    }
    Some(parts.join("/"))
}

fn is_pob_runtime_entry(rel: &str) -> bool {
    let lower = rel.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "launch.lua" | "gameversions.lua" | "manifest.xml" | "lua51.dll" | "lua-utf8.dll"
    ) {
        return true;
    }
    let Some((dir, _)) = lower.split_once('/') else {
        return false;
    };
    if !matches!(dir, "lua" | "classes" | "data" | "modules" | "treedata") {
        return false;
    }
    std::path::Path::new(rel)
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("lua") || ext.eq_ignore_ascii_case("json"))
}

struct ZipEntryMeta {
    name: String,
    method: u16,
    comp_size: usize,
    local_offset: usize,
}

fn parse_zip_central_dir(bytes: &[u8]) -> Result<Vec<ZipEntryMeta>> {
    let eocd = find_eocd(bytes)
        .ok_or_else(|| Error::message("Downloaded file is not a valid ZIP archive."))?;
    let entry_count = usize::from(
        read_u16_le(bytes, eocd + 10)
            .ok_or_else(|| Error::message("Malformed ZIP central directory count."))?,
    );
    let cd_size = read_u32_le(bytes, eocd + 12)
        .ok_or_else(|| Error::message("Malformed ZIP central directory size."))?
        as usize;
    let cd_offset = read_u32_le(bytes, eocd + 16)
        .ok_or_else(|| Error::message("Malformed ZIP central directory offset."))?
        as usize;
    let cd_end = cd_offset
        .checked_add(cd_size)
        .filter(|&end| end <= bytes.len())
        .ok_or_else(|| Error::message("ZIP central directory points outside archive."))?;

    let mut pos = cd_offset;
    let mut entries = Vec::with_capacity(entry_count.min(MAX_RUNTIME_ENTRIES));
    for _ in 0..entry_count {
        if pos >= cd_end {
            break;
        }
        if bytes.get(pos..pos + 4) != Some(&[0x50, 0x4b, 0x01, 0x02]) {
            return Err(Error::message("Malformed ZIP central directory header."));
        }
        let method = read_u16_le(bytes, pos + 10)
            .ok_or_else(|| Error::message("Malformed ZIP compression method."))?;
        let comp_size = read_u32_le(bytes, pos + 20)
            .ok_or_else(|| Error::message("Malformed ZIP compressed size."))?
            as usize;
        let name_len = usize::from(
            read_u16_le(bytes, pos + 28)
                .ok_or_else(|| Error::message("Malformed ZIP entry name length."))?,
        );
        let extra_len = usize::from(
            read_u16_le(bytes, pos + 30)
                .ok_or_else(|| Error::message("Malformed ZIP entry extra length."))?,
        );
        let comment_len = usize::from(
            read_u16_le(bytes, pos + 32)
                .ok_or_else(|| Error::message("Malformed ZIP entry comment length."))?,
        );
        let local_offset = read_u32_le(bytes, pos + 42)
            .ok_or_else(|| Error::message("Malformed ZIP local header offset."))?
            as usize;
        let name_end = pos
            .checked_add(46)
            .and_then(|start| start.checked_add(name_len))
            .filter(|&end| end <= cd_end)
            .ok_or_else(|| Error::message("Malformed ZIP entry name bounds."))?;
        let name = String::from_utf8_lossy(&bytes[pos + 46..name_end]).into_owned();
        pos = name_end
            .checked_add(extra_len)
            .and_then(|next| next.checked_add(comment_len))
            .ok_or_else(|| Error::message("Malformed ZIP central directory advance."))?;
        entries.push(ZipEntryMeta {
            name,
            method,
            comp_size,
            local_offset,
        });
    }
    Ok(entries)
}

fn inflate_zip_entry(bytes: &[u8], entry: &ZipEntryMeta, entry_limit: usize) -> Result<Vec<u8>> {
    if bytes.get(entry.local_offset..entry.local_offset + 4) != Some(&[0x50, 0x4b, 0x03, 0x04]) {
        return Err(Error::message("Malformed ZIP local file header."));
    }
    let local_name_len = usize::from(
        read_u16_le(bytes, entry.local_offset + 26)
            .ok_or_else(|| Error::message("Malformed ZIP local name length."))?,
    );
    let local_extra_len = usize::from(
        read_u16_le(bytes, entry.local_offset + 28)
            .ok_or_else(|| Error::message("Malformed ZIP local extra length."))?,
    );
    let data_start = entry
        .local_offset
        .checked_add(30)
        .and_then(|start| start.checked_add(local_name_len))
        .and_then(|start| start.checked_add(local_extra_len))
        .ok_or_else(|| Error::message("Malformed ZIP data offset."))?;
    let data_end = data_start
        .checked_add(entry.comp_size)
        .filter(|&end| end <= bytes.len())
        .ok_or_else(|| Error::message("ZIP entry data points outside archive."))?;
    let raw_slice = &bytes[data_start..data_end];
    match entry.method {
        0 => {
            if raw_slice.len() > entry_limit {
                return Err(Error::message(format!(
                    "ZIP entry {} exceeds size limit.",
                    entry.name
                )));
            }
            Ok(raw_slice.to_vec())
        }
        8 => {
            let mut decoder = DeflateDecoder::new(raw_slice).take(entry_limit as u64 + 1);
            let mut out = Vec::new();
            decoder.read_to_end(&mut out).map_err(|_| {
                Error::message(format!("Could not decompress {} from ZIP.", entry.name))
            })?;
            if out.len() > entry_limit {
                return Err(Error::message(format!(
                    "ZIP entry {} exceeds size limit.",
                    entry.name
                )));
            }
            Ok(out)
        }
        other => Err(Error::message(format!(
            "Unsupported ZIP compression method {other} for {}.",
            entry.name
        ))),
    }
}

pub fn extract_pob_runtime_zip(bytes: &[u8], dest: &std::path::Path) -> Result<usize> {
    if bytes.len() > MAX_RUNTIME_ZIP_BYTES {
        return Err(Error::message(
            "PoB2 runtime archive exceeds 220 MB size limit.",
        ));
    }
    let entries = parse_zip_central_dir(bytes)?;
    let safe_entries: Vec<(String, &ZipEntryMeta)> = entries
        .iter()
        .filter_map(|entry| is_safe_zip_rel_path(&entry.name).map(|rel| (rel, entry)))
        .collect();
    let strip_prefix: String = safe_entries
        .iter()
        .find_map(|(rel, _)| {
            let lower = rel.to_ascii_lowercase();
            if lower == "launch.lua" {
                Some(String::new())
            } else {
                lower
                    .strip_suffix("/launch.lua")
                    .map(|prefix| rel[..=prefix.len()].to_owned())
            }
        })
        .unwrap_or_default();
    let canonical_dest = {
        std::fs::create_dir_all(dest)
            .map_err(|err| Error::io(format!("creating {}", dest.display()), err))?;
        std::fs::canonicalize(dest)
            .map_err(|err| Error::io(format!("resolving {}", dest.display()), err))?
    };

    let mut total_uncompressed = 0_usize;
    let mut count = 0_usize;
    for (rel, entry) in safe_entries {
        let Some(trimmed) = (if strip_prefix.is_empty() {
            Some(rel.as_str())
        } else {
            rel.strip_prefix(strip_prefix.as_str())
        }) else {
            continue;
        };
        if !is_pob_runtime_entry(trimmed) {
            continue;
        }
        if count >= MAX_RUNTIME_ENTRIES {
            return Err(Error::message(
                "PoB2 runtime archive contains too many files.",
            ));
        }
        let target = canonical_dest.join(trimmed);
        if !target.starts_with(&canonical_dest) {
            return Err(Error::message(format!(
                "Refused path traversal in PoB2 archive: {trimmed}"
            )));
        }
        let payload = inflate_zip_entry(bytes, entry, MAX_RUNTIME_ENTRY_BYTES)?;
        total_uncompressed = total_uncompressed.saturating_add(payload.len());
        if total_uncompressed > MAX_RUNTIME_TOTAL_BYTES {
            return Err(Error::message(
                "Extracted PoB2 runtime exceeds 128 MB size limit.",
            ));
        }
        crate::store::write_atomic(&target, &payload)?;
        count += 1;
    }
    if count == 0 {
        return Err(Error::message(
            "PoB2 archive contained no headless runtime files.",
        ));
    }
    Ok(count)
}

fn split_level_range_span(lower: &str) -> Option<(usize, usize, u8, u8)> {
    let idx = lower.find("lvl ").or_else(|| lower.find("level "))?;
    let kw_len = if lower[idx..].starts_with("lvl ") {
        4
    } else {
        6
    };
    let after_kw = idx + kw_len;
    let rest = &lower[after_kw..];
    let first_start = rest.find(|ch: char| ch.is_ascii_digit())?;
    if !rest[..first_start].chars().all(char::is_whitespace) {
        return None;
    }
    let d1_rest = &rest[first_start..];
    let d1_len = d1_rest
        .find(|ch: char| !ch.is_ascii_digit())
        .unwrap_or(d1_rest.len());
    let first: u8 = d1_rest[..d1_len].parse().ok()?;
    let mut end = after_kw + first_start + d1_len;
    let tail = &lower[end..];
    let trimmed = tail.trim_start();
    let second = if let Some(after_dash) = trimmed.strip_prefix('-') {
        let after_ws = after_dash.trim_start();
        let d2_len = after_ws
            .find(|ch: char| !ch.is_ascii_digit())
            .unwrap_or(after_ws.len());
        if d2_len > 0 {
            if let Ok(val) = after_ws[..d2_len].parse::<u8>() {
                end += tail.len() - after_ws.len() + d2_len;
                val
            } else {
                first
            }
        } else {
            first
        }
    } else if trimmed.starts_with('+') && first <= 100 {
        end += tail.len() - trimmed.len() + 1;
        100
    } else {
        first
    };
    Some((idx, end, first.min(second), first.max(second)))
}

pub fn parse_level_range_hint(name: &str) -> Option<(u8, u8)> {
    let lower = name.to_ascii_lowercase();
    let (_, _, lo, hi) = split_level_range_span(&lower)?;
    Some((lo, hi))
}

pub fn variant_family_key(name: &str, source_url: Option<&str>) -> Option<String> {
    let lower = name.to_ascii_lowercase();
    let (start, end, _, _) = split_level_range_span(&lower)?;
    if let Some(url) = source_url.map(str::trim).filter(|val| !val.is_empty()) {
        return Some(url.to_ascii_lowercase());
    }
    let prefix = lower[..start]
        .trim_end_matches(|ch: char| ch.is_whitespace() || matches!(ch, '-' | ':' | '|'));
    let suffix = lower[end..]
        .trim_start_matches(|ch: char| ch.is_whitespace() || matches!(ch, '-' | ':' | '|'));
    let combined = format!("{prefix} {suffix}").trim().to_owned();
    (!combined.is_empty()).then_some(combined)
}

fn find_magic_base(game: &GameData, name: &str) -> Option<String> {
    let name_lower = name.to_ascii_lowercase();
    game.base_items
        .keys()
        .filter(|base| {
            let base_lower = base.to_ascii_lowercase();
            name_lower.contains(&base_lower)
        })
        .max_by_key(|base| base.len())
        .cloned()
}

const POB_PROPERTY_KEYS: [&str; 18] = [
    "armour",
    "evasion",
    "energy shield",
    "physical damage",
    "elemental damage",
    "chaos damage",
    "critical strike chance",
    "critical hit chance",
    "attacks per second",
    "weapon range",
    "chance to block",
    "block chance",
    "spirit",
    "charm slots",
    "life",
    "mana",
    "duration",
    "charges",
];

fn strip_pob_mod_prefixes(line: &str) -> &str {
    let mut rest = line.trim();
    while rest.starts_with('{') {
        match rest.split_once('}') {
            Some((_, tail)) => rest = tail.trim_start(),
            None => break,
        }
    }
    rest
}

fn has_pob_enchant_or_rune_tag(line: &str) -> bool {
    let mut rest = line.trim();
    while let Some(after_open) = rest.strip_prefix('{') {
        let Some((tag, tail)) = after_open.split_once('}') else {
            break;
        };
        let lower = tag.trim().to_ascii_lowercase();
        if lower == "enchant"
            || lower == "rune"
            || lower.starts_with("enchant:")
            || lower.starts_with("rune:")
        {
            return true;
        }
        rest = tail.trim_start();
    }
    false
}

fn parse_pob_quality(lines: &[&str]) -> Option<u8> {
    lines.iter().find_map(|line| {
        let val = line.strip_prefix("Quality:")?;
        let cleaned = val.trim().trim_start_matches('+').trim_end_matches('%');
        cleaned.trim().parse::<u8>().ok()
    })
}

fn parse_pob_requirements(lines: &[&str]) -> Vec<String> {
    let mut reqs = Vec::new();
    for line in lines {
        let Some((key, val)) = line.split_once(':') else {
            continue;
        };
        let trimmed = val.trim();
        let Ok(num) = trimmed.parse::<u32>() else {
            continue;
        };
        if num == 0 {
            continue;
        }
        match key.trim() {
            "LevelReq" => reqs.push(format!("Requires Level {num}")),
            "StrReq" => reqs.push(format!("Requires {num} Str")),
            "DexReq" => reqs.push(format!("Requires {num} Dex")),
            "IntReq" => reqs.push(format!("Requires {num} Int")),
            _ => {}
        }
    }
    reqs
}

fn is_pob_property_line(line: &str) -> bool {
    let Some((key, val)) = line.split_once(':') else {
        return false;
    };
    if val.trim().is_empty() {
        return false;
    }
    let key_lower = key.trim().to_ascii_lowercase();
    POB_PROPERTY_KEYS.contains(&key_lower.as_str())
}

fn parse_pob_gear_item(
    game: &GameData,
    slot: &str,
    raw_text: &str,
    active_build: Option<&ActiveBuild>,
) -> Option<LinkedGearItem> {
    let lines: Vec<&str> = raw_text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    let rarity_index = lines.iter().position(|line| line.starts_with("Rarity:"))?;
    let rarity_raw = lines[rarity_index]
        .strip_prefix("Rarity:")?
        .trim()
        .to_ascii_uppercase();
    let rarity = match rarity_raw.as_str() {
        "MAGIC" => ItemRarity::Magic,
        "RARE" => ItemRarity::Rare,
        "UNIQUE" => ItemRarity::Unique,
        _ => ItemRarity::Normal,
    };
    let name = (*lines.get(rarity_index + 1)?).to_owned();
    let second = lines.get(rarity_index + 2).copied();
    let base = match (rarity, second) {
        (ItemRarity::Rare | ItemRarity::Unique, Some(line))
            if !line.contains(": ") && line != "--------" =>
        {
            line.to_owned()
        }
        (ItemRarity::Magic, _) => find_magic_base(game, &name).unwrap_or_else(|| name.clone()),
        _ => name.clone(),
    };
    let item_level = lines
        .iter()
        .find_map(|line| {
            line.strip_prefix("Item Level:")
                .or_else(|| line.strip_prefix("LevelReq:"))
        })
        .and_then(|value| value.trim().parse::<u8>().ok());
    let quality = parse_pob_quality(&lines);
    let sockets = lines.iter().find_map(|line| {
        line.strip_prefix("Sockets:")
            .map(str::trim)
            .filter(|val| !val.is_empty())
            .map(str::to_owned)
    });
    let corrupted = lines.contains(&"Corrupted");
    let implicit_header = lines.iter().position(|line| line.starts_with("Implicits:"));
    let header_end = implicit_header.unwrap_or(lines.len());
    let header_lines = &lines[..header_end];
    let requirements = parse_pob_requirements(header_lines);
    let properties: Vec<String> = header_lines
        .iter()
        .filter(|line| is_pob_property_line(line))
        .map(|line| (*line).to_owned())
        .collect();
    let implicit_count = implicit_header
        .and_then(|idx| lines[idx].strip_prefix("Implicits:"))
        .and_then(|val| val.trim().parse::<usize>().ok())
        .unwrap_or(0);
    let implicit_index = implicit_header.map_or(lines.len(), |index| index + 1);
    let mut mods = Vec::new();
    let mut enchant_mods = Vec::new();
    let mut implicit_mods = Vec::new();
    let mut explicit_mods = Vec::new();
    let mut remaining_implicits = implicit_count;
    for raw_line in lines.iter().skip(implicit_index) {
        let is_enchant = has_pob_enchant_or_rune_tag(raw_line);
        let stripped = strip_pob_mod_prefixes(raw_line);
        if stripped.is_empty() || stripped == "Corrupted" || stripped.starts_with('<') {
            continue;
        }
        mods.push(stripped.to_owned());
        if remaining_implicits > 0 {
            remaining_implicits -= 1;
            if is_enchant {
                enchant_mods.push(stripped.to_owned());
            } else {
                implicit_mods.push(stripped.to_owned());
            }
        } else if is_enchant {
            enchant_mods.push(stripped.to_owned());
        } else {
            explicit_mods.push(stripped.to_owned());
        }
    }
    let base_entry = game.base_items.get(&base);
    let item_class = base_entry
        .map(|entry| entry.item_class.clone())
        .unwrap_or_else(|| grader::slot_fallback_item_class(slot).to_owned());

    let parsed = ParsedItem {
        item_class: item_class.clone(),
        rarity,
        name: name.clone(),
        base: base.clone(),
        item_level,
        mods: mods.clone(),
    };
    let graded = grader::grade_equipped_with_target(&parsed, active_build, slot);
    let (grade_pct, verdict, guide_slot_target, matched_mods) = match graded {
        Some((grade, target)) => (
            Some(grade.score_pct),
            Some(grade.verdict),
            target,
            grade.matched_mods,
        ),
        None => (None, None, None, Vec::new()),
    };
    let mut item = LinkedGearItem {
        slot: slot.to_owned(),
        name,
        base,
        item_class,
        rarity,
        item_level,
        mods,
        grade_pct,
        verdict,
        art_key: None,
        base_art_key: None,
        quality,
        sockets,
        properties,
        requirements,
        enchant_mods,
        implicit_mods,
        explicit_mods,
        corrupted,
        guide_slot_target,
        matched_mods,
    };
    normalize_linked_item_art(game, &mut item);
    Some(item)
}

pub fn normalize_linked_item_art(game: &GameData, item: &mut LinkedGearItem) {
    let resolved_base_art = game
        .base_items
        .get(&item.base)
        .and_then(|entry| entry.art_key.clone());
    if item.base_art_key.is_none() {
        item.base_art_key = resolved_base_art;
    }
    if item.rarity == ItemRarity::Unique
        && !item.name.is_empty()
        && !item.name.eq_ignore_ascii_case(&item.base)
    {
        let fallback_base_slug = item
            .base_art_key
            .clone()
            .or_else(|| builds::art_slug("item", &item.base, "png"));
        let plain_unique_slug = builds::art_slug("item", &item.name, "png");
        let variant_slug = game
            .unique_variant_art_key(&item.name, &item.base)
            .map(str::to_owned);
        if let Some(unique_slug) = variant_slug.clone().or_else(|| plain_unique_slug.clone())
            && (item.art_key.is_none()
                || item.art_key == item.base_art_key
                || item.art_key == fallback_base_slug
                || (variant_slug.is_some() && item.art_key == plain_unique_slug))
        {
            if item.base_art_key.is_none() && item.art_key == fallback_base_slug {
                item.base_art_key = fallback_base_slug;
            }
            item.art_key = Some(unique_slug);
        }
    } else if item.art_key.is_none() {
        item.art_key.clone_from(&item.base_art_key);
    }
}

pub fn normalize_linked_character_art(game: &GameData, linked: &mut LinkedCharacter) {
    for item in &mut linked.equipped_items {
        normalize_linked_item_art(game, item);
    }
}

fn match_guide_supports(
    equipped_supports: &[String],
    guide_step: &BuildStep,
) -> (Vec<String>, Vec<String>) {
    let mut used = vec![false; equipped_supports.len()];
    let mut matched = Vec::new();
    let mut missing = Vec::new();
    for target in &guide_step.supports {
        let target_norm = target.name.trim().to_ascii_lowercase();
        let target_base = builds::strip_support_tier(&target_norm);
        if target_base.is_empty() {
            continue;
        }
        if let Some((idx, _)) = equipped_supports.iter().enumerate().find(|(idx, eq)| {
            !used[*idx]
                && builds::strip_support_tier(&eq.trim().to_ascii_lowercase()) == target_base
        }) {
            used[idx] = true;
            matched.push(target.name.clone());
        } else {
            missing.push(target.name.clone());
        }
    }
    (matched, missing)
}

pub fn regrade_linked_character(
    game: &GameData,
    linked: &mut LinkedCharacter,
    active_build: Option<&ActiveBuild>,
) {
    let guide_skills: Vec<&BuildStep> = active_build
        .map(|build| {
            build
                .steps
                .iter()
                .filter(|step| step.kind == StepKind::Skill)
                .collect()
        })
        .unwrap_or_default();

    for skill in &mut linked.equipped_skills {
        skill.art_key = builds::resolve_gem_art_key(game, &skill.main_skill);
        skill.support_art_keys = skill
            .supports
            .iter()
            .map(|support| builds::resolve_gem_art_key(game, support))
            .collect();
        let best_match = guide_skills
            .iter()
            .filter(|step| step.title.eq_ignore_ascii_case(&skill.main_skill))
            .map(|step| match_guide_supports(&skill.supports, step))
            .max_by_key(|(matched, missing)| (matched.len(), usize::MAX - missing.len()));
        if let Some((matched, missing)) = best_match {
            skill.in_guide = true;
            skill.matched_guide_supports = matched;
            skill.missing_guide_supports = missing;
        } else {
            skill.in_guide = false;
            skill.matched_guide_supports.clear();
            skill.missing_guide_supports.clear();
        }
    }

    for item in &mut linked.equipped_items {
        normalize_linked_item_art(game, item);
        if item.enchant_mods.is_empty()
            && item.implicit_mods.is_empty()
            && item.explicit_mods.is_empty()
            && !item.mods.is_empty()
        {
            item.explicit_mods = item.mods.clone();
        }
        if item.item_class.is_empty() {
            item.item_class = game
                .base_items
                .get(&item.base)
                .map(|entry| entry.item_class.clone())
                .unwrap_or_else(|| grader::slot_fallback_item_class(&item.slot).to_owned());
        }
        let parsed = ParsedItem {
            item_class: item.item_class.clone(),
            rarity: item.rarity,
            name: item.name.clone(),
            base: item.base.clone(),
            item_level: item.item_level,
            mods: item.mods.clone(),
        };
        match grader::grade_equipped_with_target(&parsed, active_build, &item.slot) {
            Some((grade, target)) => {
                item.grade_pct = Some(grade.score_pct);
                item.verdict = Some(grade.verdict);
                item.guide_slot_target = target;
                item.matched_mods = grade.matched_mods;
            }
            None => {
                item.grade_pct = None;
                item.verdict = None;
                item.guide_slot_target = None;
                item.matched_mods.clear();
            }
        }
    }
}

pub struct PoeNinjaCharacterMeta<'a> {
    pub url: &'a str,
    pub league: &'a str,
    pub account: &'a str,
    pub character_name: &'a str,
    pub fetched_ts_ms: i64,
}

pub fn parse_pob_weapon_sets(spec: roxmltree::Node<'_, '_>) -> BTreeMap<u32, u8> {
    let mut weapon_sets = BTreeMap::new();
    for child in spec.children() {
        let Some(suffix) = child.tag_name().name().strip_prefix("WeaponSet") else {
            continue;
        };
        let Ok(set_num) = suffix.parse::<u8>() else {
            continue;
        };
        if !(1..=3).contains(&set_num) {
            continue;
        }
        for graph_id in child
            .attribute("nodes")
            .unwrap_or_default()
            .split(',')
            .filter_map(|part| part.trim().parse::<u32>().ok())
        {
            weapon_sets.insert(graph_id, set_num);
        }
    }
    weapon_sets
}

pub fn parse_pob_variant_overrides(spec: roxmltree::Node<'_, '_>) -> BTreeMap<u32, u32> {
    let mut overrides = BTreeMap::new();
    for overrides_node in spec.children().filter(|n| n.has_tag_name("Overrides")) {
        for entry in overrides_node
            .children()
            .filter(|n| n.has_tag_name("VariantOverride"))
        {
            if let (Some(node_id), Some(effect_id)) = (
                entry
                    .attribute("nodeId")
                    .and_then(|v| v.parse::<u32>().ok()),
                entry
                    .attribute("effectId")
                    .and_then(|v| v.parse::<u32>().ok()),
            ) {
                overrides.insert(node_id, effect_id);
            }
        }
    }
    overrides
}

fn normalize_pob_slot_name(slot: &str) -> &str {
    match slot {
        "Weapon 1 Swap" => "Weapon 1 (Set 2)",
        "Weapon 2 Swap" => "Weapon 2 (Set 2)",
        "Weapon 1 Set 3" => "Weapon 1 (Set 3)",
        "Weapon 2 Set 3" => "Weapon 2 (Set 3)",
        other => other,
    }
}

pub fn parse_poeninja_character_snapshot(
    game: &GameData,
    xml: &str,
    meta: &PoeNinjaCharacterMeta<'_>,
    active_build: Option<&ActiveBuild>,
) -> Result<LinkedCharacter> {
    let doc = Document::parse(xml)
        .map_err(|err| Error::message(format!("parsing poe.ninja XML: {err}")))?;
    let root = doc.root_element();
    if !root.has_tag_name("PathOfBuilding2") {
        return Err(Error::message(
            "Snapshot did not contain PathOfBuilding2 XML.",
        ));
    }

    let build_node = root.children().find(|n| n.has_tag_name("Build"));
    let level = build_node
        .and_then(|n| n.attribute("level"))
        .and_then(|v| v.parse::<u8>().ok())
        .map_or(1, |v| v.clamp(1, 100));
    let class_name = build_node
        .and_then(|n| n.attribute("className"))
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .unwrap_or_default()
        .to_owned();

    let active_spec = root
        .children()
        .find(|n| n.has_tag_name("Tree"))
        .and_then(|tree| {
            let wanted: usize = tree
                .attribute("activeSpec")
                .and_then(|v| v.parse().ok())
                .unwrap_or(1);
            let specs: Vec<_> = tree.children().filter(|n| n.has_tag_name("Spec")).collect();
            specs
                .get(wanted.saturating_sub(1))
                .or_else(|| specs.first())
                .copied()
        });

    let ascendancy = build_node
        .and_then(|n| n.attribute("ascendClassName"))
        .map(str::trim)
        .filter(|v| !v.is_empty() && *v != "None")
        .map(str::to_owned)
        .or_else(|| {
            active_spec
                .and_then(|spec| spec.attribute("ascendancyInternalId"))
                .and_then(|id| game.ascendancies.get(id).cloned())
        })
        .unwrap_or_default();

    let mut seen_nodes = HashSet::new();
    let mut passive_graph_ids: Vec<u32> = active_spec
        .and_then(|spec| spec.attribute("nodes"))
        .unwrap_or_default()
        .split(',')
        .filter_map(|part| part.trim().parse::<u32>().ok())
        .filter(|id| seen_nodes.insert(*id))
        .collect();
    let passive_weapon_sets = active_spec.map(parse_pob_weapon_sets).unwrap_or_default();
    let passive_variant_overrides = active_spec
        .map(parse_pob_variant_overrides)
        .unwrap_or_default();
    for &graph_id in passive_weapon_sets.keys() {
        if seen_nodes.insert(graph_id) {
            passive_graph_ids.push(graph_id);
        }
    }

    let mut equipped_items = Vec::new();
    if let Some(items_node) = root.children().find(|n| n.has_tag_name("Items")) {
        let mut by_id = std::collections::HashMap::new();
        for item in items_node.children().filter(|n| n.has_tag_name("Item")) {
            if let Some(id) = item.attribute("id") {
                let text = item
                    .children()
                    .filter(roxmltree::Node::is_text)
                    .filter_map(|n| n.text())
                    .collect::<Vec<_>>()
                    .join("\n");
                by_id.insert(id, text);
            }
        }
        let wanted_set = items_node.attribute("activeItemSet");
        let item_set = items_node
            .children()
            .filter(|n| n.has_tag_name("ItemSet"))
            .find(|n| wanted_set.is_none_or(|id| n.attribute("id") == Some(id)))
            .or_else(|| items_node.children().find(|n| n.has_tag_name("ItemSet")));
        if let Some(set) = item_set {
            for slot in set.children().filter(|n| n.has_tag_name("Slot")) {
                let (Some(slot_name), Some(item_id)) =
                    (slot.attribute("name"), slot.attribute("itemId"))
                else {
                    continue;
                };
                if item_id == "0" {
                    continue;
                }
                let Some(raw) = by_id.get(item_id) else {
                    continue;
                };
                let display_slot = normalize_pob_slot_name(slot_name);
                if let Some(gear) = parse_pob_gear_item(game, display_slot, raw, active_build) {
                    equipped_items.push(gear);
                }
            }
        }
    }

    let mut equipped_skills = Vec::new();
    if let Some(skills_node) = root.children().find(|n| n.has_tag_name("Skills")) {
        let wanted_set = skills_node.attribute("activeSkillSet");
        let skill_set = skills_node
            .children()
            .filter(|n| n.has_tag_name("SkillSet"))
            .find(|n| wanted_set.is_none_or(|id| n.attribute("id") == Some(id)))
            .unwrap_or(skills_node);
        for (idx, group) in skill_set
            .children()
            .filter(|n| n.has_tag_name("Skill"))
            .enumerate()
        {
            if group.attribute("enabled") == Some("false") {
                continue;
            }
            let socket_group_index = Some(idx + 1);
            let gems: Vec<_> = group
                .children()
                .filter(|n| n.has_tag_name("Gem") && n.attribute("enabled") != Some("false"))
                .collect();
            let is_support = |gem: &roxmltree::Node<'_, '_>| -> bool {
                let id = gem.attribute("gemId");
                let name = gem.attribute("nameSpec");
                let known = id
                    .and_then(|v| game.gem_by_id(v))
                    .or_else(|| name.and_then(|v| game.gem_by_name(v)));
                match known {
                    Some(found) => found.kind == "support",
                    None => id.is_some_and(|v| v.contains("SupportGem")),
                }
            };
            let gem_display = |gem: &roxmltree::Node<'_, '_>| -> String {
                let id = gem.attribute("gemId");
                let name = gem.attribute("nameSpec");
                id.and_then(|v| game.gem_by_id(v))
                    .or_else(|| name.and_then(|v| game.gem_by_name(v)))
                    .map(|g| g.name.clone())
                    .or_else(|| name.map(str::to_owned))
                    .or_else(|| id.map(|v| v.rsplit('/').next().unwrap_or(v).to_owned()))
                    .unwrap_or_default()
            };
            let supports: Vec<String> = gems
                .iter()
                .filter(|gem| is_support(gem))
                .map(gem_display)
                .filter(|name| !name.is_empty())
                .collect();
            let set1_attr = group.attribute("set1");
            let set2_attr = group.attribute("set2");
            let set3_attr = group.attribute("set3");
            let weapon_set = if set1_attr.is_some() || set2_attr.is_some() || set3_attr.is_some() {
                let s1 = set1_attr != Some("false");
                let s2 = set2_attr != Some("false");
                let s3 = match set3_attr {
                    Some("true") => true,
                    Some("false") => false,
                    _ => s1 && s2,
                };
                let active_sets: Vec<u8> = [(1_u8, s1), (2_u8, s2), (3_u8, s3)]
                    .into_iter()
                    .filter_map(|(num, on)| on.then_some(num))
                    .collect();
                match active_sets.as_slice() {
                    [only] => Some(*only),
                    _ => None,
                }
            } else {
                group
                    .attribute("usingSkillSet")
                    .or_else(|| group.attribute("weaponSet"))
                    .and_then(|v| v.parse::<u8>().ok())
                    .filter(|v| (1..=3).contains(v))
            };
            for gem in gems.iter().filter(|gem| !is_support(gem)) {
                let main_skill = gem_display(gem);
                if main_skill.is_empty() {
                    continue;
                }
                equipped_skills.push(LinkedSkillGroup {
                    main_skill,
                    level: gem.attribute("level").and_then(|v| v.parse::<u8>().ok()),
                    quality: gem.attribute("quality").and_then(|v| v.parse::<u8>().ok()),
                    supports: supports.clone(),
                    in_guide: false,
                    art_key: None,
                    support_art_keys: Vec::new(),
                    socket_group_index,
                    weapon_set,
                    matched_guide_supports: Vec::new(),
                    missing_guide_supports: Vec::new(),
                });
            }
        }
    }

    let mut linked = LinkedCharacter {
        url: meta.url.to_owned(),
        league: meta.league.to_owned(),
        account: meta.account.to_owned(),
        character_name: meta.character_name.to_owned(),
        class_name,
        ascendancy,
        level,
        fetched_ts_ms: meta.fetched_ts_ms,
        source: None,
        page_url: None,
        passive_graph_ids,
        passive_weapon_sets,
        passive_variant_overrides,
        equipped_items,
        equipped_skills,
    };
    regrade_linked_character(game, &mut linked, active_build);
    Ok(linked)
}
