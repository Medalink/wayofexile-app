use std::sync::{Mutex, OnceLock, PoisonError};
use std::time::{Duration, Instant};

use reqwest::Client;
use reqwest::header::HeaderMap;
use reqwest::redirect::Policy;

use super::sweep::nap;
use super::{Halt, Step};

const TRADE_ENV: &str = "WAYOFEXILE_ART_TRADE_BASE";
const CDN_ENV: &str = "WAYOFEXILE_ART_CDN_BASE";
const OFFLINE_ENV: &str = "WAYOFEXILE_ART_OFFLINE";
const TRADE_DEFAULT: &str = "https://www.pathofexile.com";
const CDN_DEFAULT: &str = "https://web.poecdn.com";
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const SEARCH_GAP: Duration = Duration::from_millis(2100);
const FETCH_GAP: Duration = Duration::from_millis(1000);
const INLINE_WAIT: Duration = Duration::from_secs(15);
const DEFAULT_RETRY: Duration = Duration::from_secs(30);

pub const IMAGE_CAP: usize = 4 * 1024 * 1024;
pub const JSON_CAP: usize = 4 * 1024 * 1024;

pub struct Endpoints {
    pub trade: String,
    pub cdn: String,
    pub offline: bool,
}

fn base_from(var: &str, default: &str) -> String {
    std::env::var(var)
        .ok()
        .map(|value| value.trim().trim_end_matches('/').to_owned())
        .filter(|value| is_loopback(value))
        .unwrap_or_else(|| default.to_owned())
}

fn is_loopback(url: &str) -> bool {
    let Some(authority) = url
        .strip_prefix("http://")
        .and_then(|rest| rest.split(['/', '?', '#']).next())
    else {
        return false;
    };
    if authority.contains('@') {
        return false;
    }
    let (host, port) = match authority.split_once(':') {
        Some((host, port)) => (host, Some(port)),
        None => (authority, None),
    };
    matches!(host, "127.0.0.1" | "localhost")
        && port.is_none_or(|value| !value.is_empty() && value.chars().all(|ch| ch.is_ascii_digit()))
}

impl Endpoints {
    pub fn from_env() -> Self {
        Self {
            trade: base_from(TRADE_ENV, TRADE_DEFAULT),
            cdn: base_from(CDN_ENV, CDN_DEFAULT),
            offline: std::env::var_os(OFFLINE_ENV).is_some_and(|value| value == "1"),
        }
    }

    pub fn polite(&self) -> bool {
        !is_loopback(&self.trade)
    }

    pub fn cdn_url(&self, candidate: &str) -> Option<String> {
        let prefix = format!("{}/", self.cdn);
        let full = if candidate.starts_with('/') && !candidate.starts_with("//") {
            format!("{}{candidate}", self.cdn)
        } else {
            candidate.to_owned()
        };
        full.starts_with(&prefix).then_some(full)
    }
}

pub struct Reply {
    pub status: u16,
    pub headers: HeaderMap,
    pub body: Vec<u8>,
}

fn build_client() -> Option<Client> {
    crate::tls::install_ring_provider_without_post_quantum();
    Client::builder()
        .user_agent(format!(
            "WayOfExile/{} (+https://wayofexile.com)",
            wayofexile_core::VERSION
        ))
        .connect_timeout(REQUEST_TIMEOUT)
        .redirect(Policy::none())
        .build()
        .ok()
}

fn client() -> Option<&'static Client> {
    static CLIENT: OnceLock<Option<Client>> = OnceLock::new();
    CLIENT.get_or_init(build_client).as_ref()
}

async fn read_capped(mut response: reqwest::Response, cap: usize) -> Option<Reply> {
    let status = response.status().as_u16();
    let headers = response.headers().clone();
    let mut body = Vec::new();
    if response.status().is_success() {
        while let Some(chunk) = response.chunk().await.ok()? {
            if body.len().saturating_add(chunk.len()) > cap {
                return None;
            }
            body.extend_from_slice(&chunk);
        }
    }
    Some(Reply {
        status,
        headers,
        body,
    })
}

pub fn get_with_timeout(url: &str, cap: usize, timeout: Duration) -> Option<Reply> {
    let client = client()?;
    tauri::async_runtime::block_on(async {
        let response = client.get(url).timeout(timeout).send().await.ok()?;
        read_capped(response, cap).await
    })
}

pub fn get(url: &str, cap: usize) -> Option<Reply> {
    get_with_timeout(url, cap, REQUEST_TIMEOUT)
}

pub fn post_json(url: &str, body: &serde_json::Value, cap: usize) -> Option<Reply> {
    let client = client()?;
    tauri::async_runtime::block_on(async {
        let response = client
            .post(url)
            .timeout(REQUEST_TIMEOUT)
            .json(body)
            .send()
            .await
            .ok()?;
        read_capped(response, cap).await
    })
}

#[derive(Debug, Clone, Copy)]
pub enum Kind {
    Search,
    Fetch,
}

struct Pace {
    ready: [Instant; 2],
    blocked_until: Instant,
}

static PACE: Mutex<Option<Pace>> = Mutex::new(None);

fn with_pace<R>(act: impl FnOnce(&mut Pace) -> R) -> R {
    let mut guard = PACE.lock().unwrap_or_else(PoisonError::into_inner);
    let now = Instant::now();
    act(guard.get_or_insert_with(|| Pace {
        ready: [now; 2],
        blocked_until: now,
    }))
}

const fn slot(kind: Kind) -> usize {
    match kind {
        Kind::Search => 0,
        Kind::Fetch => 1,
    }
}

fn header_text<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name)?.to_str().ok()
}

fn triples(text: &str) -> Vec<[u64; 3]> {
    text.split(',')
        .filter_map(|rule| {
            let mut parts = rule.trim().split(':').map(|part| part.parse::<u64>());
            Some([
                parts.next()?.ok()?,
                parts.next()?.ok()?,
                parts.next()?.ok()?,
            ])
        })
        .collect()
}

fn rule_wait(headers: &HeaderMap) -> Duration {
    let limits = triples(header_text(headers, "x-rate-limit-ip").unwrap_or_default());
    let states = triples(header_text(headers, "x-rate-limit-ip-state").unwrap_or_default());
    limits
        .iter()
        .zip(&states)
        .map(|(limit, state)| {
            let [max, period, _] = *limit;
            let [hits, _, restricted] = *state;
            if restricted > 0 {
                Duration::from_secs(restricted)
            } else if max > 0 && hits.saturating_mul(2) >= max {
                Duration::from_secs(period)
            } else {
                Duration::ZERO
            }
        })
        .max()
        .unwrap_or(Duration::ZERO)
}

fn retry_after(headers: &HeaderMap) -> Duration {
    header_text(headers, "retry-after")
        .and_then(|text| text.trim().parse::<u64>().ok())
        .map_or(DEFAULT_RETRY, Duration::from_secs)
}

fn wait_turn(kind: Kind, gen_id: u64) -> Step<()> {
    let until = with_pace(|pace| pace.ready[slot(kind)].max(pace.blocked_until));
    let wait = until.saturating_duration_since(Instant::now());
    if wait > INLINE_WAIT {
        return Err(Halt::Limited(wait));
    }
    nap(wait, gen_id)
}

fn record(kind: Kind, reply: &Reply, polite: bool) {
    let gap = match (polite, kind) {
        (false, _) => Duration::ZERO,
        (true, Kind::Search) => SEARCH_GAP,
        (true, Kind::Fetch) => FETCH_GAP,
    };
    let wait = gap.max(rule_wait(&reply.headers));
    with_pace(|pace| pace.ready[slot(kind)] = Instant::now() + wait);
}

fn block_for(wait: Duration) {
    with_pace(|pace| pace.blocked_until = Instant::now() + wait);
}

pub fn limited(
    kind: Kind,
    polite: bool,
    gen_id: u64,
    request: impl Fn() -> Option<Reply>,
) -> Step<Reply> {
    wait_turn(kind, gen_id)?;
    let reply = request().ok_or(Halt::Offline)?;
    record(kind, &reply, polite);
    if reply.status != 429 {
        return Ok(reply);
    }
    let wait = retry_after(&reply.headers).max(DEFAULT_RETRY);
    block_for(wait);
    Err(Halt::Limited(wait))
}
