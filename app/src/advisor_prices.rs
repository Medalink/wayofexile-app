use std::path::PathBuf;
use std::time::Duration;

use reqwest::header::{ETAG, IF_NONE_MATCH};
use serde::{Deserialize, Serialize};
use wayofexile_core::advice::PriceSnapshot;
use wayofexile_core::{Workspace, builds, import, pob_calc::now_ms, store, upload};

use crate::upload::client_for;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Prices {
    checked_ms: i64,
    failed_ms: i64,
    etag: Option<String>,
    pub offline: bool,
    pub snapshot: Option<PriceSnapshot>,
}

impl Prices {
    pub fn due(&self, retry: bool) -> bool {
        let now = now_ms();
        !(0..3_600_000).contains(&now.saturating_sub(self.checked_ms))
            && (retry || !(0..300_000).contains(&now.saturating_sub(self.failed_ms)))
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Market {
    url: String,
    slug: String,
    path: PathBuf,
}

impl Market {
    pub fn new(workspace: &Workspace, server: &str, league: &str) -> Option<Self> {
        if league.trim().is_empty() || league.contains("(PL") || !league.is_ascii() {
            return None;
        }
        let server = upload::validate_server(server).ok()?;
        let slug = import::safe_file_slug(league);
        let url = format!("{server}/api/v1/public/prices/{slug}");
        let path = workspace
            .paths()
            .data_dir()
            .join("prices")
            .join(format!("{}-{slug}.json", builds::short_hash(&server)));
        Some(Self { url, slug, path })
    }

    pub fn read(&self) -> Prices {
        let mut prices: Prices = store::read_json_or_default(&self.path).unwrap_or_default();
        if prices.snapshot.as_ref().is_some_and(|s| !self.valid(s)) {
            prices.snapshot = None;
            prices.etag = None;
        }
        prices
    }

    fn valid(&self, snapshot: &PriceSnapshot) -> bool {
        snapshot.slug == self.slug && snapshot.items.values().any(|item| item.ex > 0.0)
    }

    pub async fn refresh(&self, retry: bool) -> Prices {
        static LOCK: tauri::async_runtime::Mutex<()> = tauri::async_runtime::Mutex::const_new(());
        let _guard = LOCK.lock().await;
        let mut prices = self.read();
        if !prices.due(retry) {
            return prices;
        }
        prices.offline = self.fetch(&mut prices).await.is_none();
        if prices.offline {
            prices.failed_ms = now_ms();
        } else {
            prices.checked_ms = now_ms();
            prices.failed_ms = 0;
        }
        let _ = store::write_json(&self.path, &prices);
        prices
    }

    async fn fetch(&self, prices: &mut Prices) -> Option<()> {
        let mut request = client_for(&self.url)?
            .get(&self.url)
            .timeout(Duration::from_secs(12));
        if let Some(tag) = &prices.etag {
            request = request.header(IF_NONE_MATCH, tag);
        }
        let mut reply = request.send().await.ok()?;
        if reply.status() == reqwest::StatusCode::NOT_MODIFIED && prices.snapshot.is_some() {
            return Some(());
        }
        if reply.status() == reqwest::StatusCode::NOT_FOUND {
            return Some(());
        }
        if !reply.status().is_success() {
            return None;
        }
        let etag = reply
            .headers()
            .get(ETAG)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        let mut data = Vec::new();
        while let Some(chunk) = reply.chunk().await.ok()? {
            if data.len().saturating_add(chunk.len()) > 8 * 1024 * 1024 {
                return None;
            }
            data.extend_from_slice(&chunk);
        }
        let snapshot = serde_json::from_slice(&data).ok()?;
        if !self.valid(&snapshot) {
            return None;
        }
        prices.snapshot = Some(snapshot);
        prices.etag = etag;
        Some(())
    }
}
