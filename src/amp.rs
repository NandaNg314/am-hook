//! Apple Music 目录接口（amp-api）代理。
//!
//! music.apple.com 的搜索页直接请求 `amp-api-edge.music.apple.com/v1/catalog/...`，
//! 需要 `Authorization: Bearer <developer token>`，且只对 `Origin: https://music.apple.com` 放行跨域，
//! 浏览器无法从本站直接调用。这里由服务端代为请求：developer token 取自 music.apple.com
//! 前端脚本中内嵌的 JWT（与网页版相同），缓存后复用，遇到 401/403 时重新获取一次。
//!
//! 为了让页面请求 `/amp` 时立即得到结果，请求路径上尽量不做任何"首次"工作：
//! - 专用 HTTP 客户端：经 ALPN 协商 HTTP/2，所有请求复用一条已握手的连接；浏览器中断请求（如输入联想被新输入取代）
//!   只重置对应 stream，不会像 HTTP/1.1 那样连带关闭连接。启用 gzip / br 压缩传输，空闲连接不主动淘汰，并发送 HTTP/2 PING 保活。
//! - 后台预热（[`run_warmer`]）：启动即获取 token、建立连接并预取地区表；之后连接空闲时定期发送轻量请求保持连接，
//!   token 按 JWT 的 `exp` 在过期前于后台刷新，刷新期间请求继续使用旧 token。
//! - 响应缓存：成功的响应按 URL 缓存（目录 5 分钟、地区表 24 小时，按字节计量的 LRU）。同一 URL 的并发请求共享一次上游请求，
//!   上游请求在独立任务中执行，浏览器中断后仍会完成并写入缓存，紧接着的相同请求直接命中。
//! - 响应头 `Server-Timing` 标明缓存命中情况与上游耗时，可在浏览器开发者工具中查看。

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE};
use axum::http::{StatusCode, Uri};
use axum::response::Response;
use base64::Engine;
use bytes::Bytes;
use futures::future::{BoxFuture, FutureExt, Shared};
use lru::LruCache;
use regex::Regex;
use reqwest::Client;
use serde_json::json;
use tracing::{debug, info, warn};

use crate::log;
use crate::state::AppState;

const WEB_ORIGIN: &str = "https://music.apple.com";
const API_ORIGIN: &str = "https://amp-api-edge.music.apple.com";
/// 网页版每次发布都会换 token，至少按此周期重新抓取；JWT 带 `exp` 时在过期前提前刷新
const TOKEN_TTL: Duration = Duration::from_secs(12 * 3600);
const TOKEN_EXPIRY_MARGIN: Duration = Duration::from_secs(3600);
const MAX_QUERY_LEN: usize = 4096;
const UPSTREAM_TIMEOUT: Duration = Duration::from_secs(15);
/// 目录与搜索结果的缓存时间，与返回给浏览器的 `max-age` 一致
const CATALOG_TTL: Duration = Duration::from_secs(300);
/// 地区表几乎不变
const STOREFRONTS_TTL: Duration = Duration::from_secs(24 * 3600);
/// 保活请求：响应很小，同时能验证 token 仍然有效
const PING_PATH: &str = "/v1/storefronts/us";
/// amp-api 拒绝 token（401/403）时，比这更新的 token 不再丢弃重抓：刚抓到的 token 也被拒，多半不是 token 的问题，
/// 每个请求都重抓只会多打 music.apple.com
const TOKEN_MIN_AGE: Duration = Duration::from_secs(30);
/// 上游 429 后的冷却时间：首次 [`COOLDOWN_BASE`]，连续 429 时翻倍，不超过 [`COOLDOWN_MAX`]，另加 0–25% 抖动
const COOLDOWN_BASE: Duration = Duration::from_secs(60);
const COOLDOWN_MAX: Duration = Duration::from_secs(1800);
/// 未开启保活时，后台检查 token 是否需要刷新的周期
const TOKEN_CHECK_INTERVAL: Duration = Duration::from_secs(60);

static SCRIPT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"src="(/assets/index[~-][0-9A-Za-z_-]+\.js)""#).unwrap());
static JWT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"eyJ[0-9A-Za-z_-]{10,}\.eyJ[0-9A-Za-z_-]{10,}\.[0-9A-Za-z_-]{10,}").unwrap());

/// amp-api 代理：专用连接、developer token 与响应缓存
pub struct Amp {
    client: Client,
    token: DeveloperToken,
    cache: ResponseCache,
    /// 上游 429 后按主机暂停转发（Apple 按服务器出口 IP 限流，不豁免环回请求）
    cooldown: Cooldown,
    epoch: Instant,
    /// 最近一次 amp-api 请求（含保活）开始的时间（相对 `epoch` 的毫秒数），保活只在连接空闲时发送
    last_request_ms: AtomicU64,
}

impl Amp {
    /// `cache_bytes` 为 0 时不缓存响应，但并发的相同请求仍只请求一次上游
    pub fn new(cache_bytes: usize) -> Self {
        let client = Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .tcp_nodelay(true)
            .tcp_keepalive(Duration::from_secs(30))
            .pool_idle_timeout(None)
            .http2_keep_alive_interval(Duration::from_secs(20))
            .http2_keep_alive_timeout(Duration::from_secs(10))
            .http2_keep_alive_while_idle(true)
            .build()
            .expect("Failed to build amp-api HTTP client");
        Self {
            client,
            token: DeveloperToken::default(),
            cache: ResponseCache::new(cache_bytes),
            cooldown: Cooldown::default(),
            epoch: Instant::now(),
            last_request_ms: AtomicU64::new(0),
        }
    }

    fn idle_for(&self) -> Duration {
        let now = self.epoch.elapsed().as_millis() as u64;
        Duration::from_millis(now.saturating_sub(self.last_request_ms.load(Ordering::Relaxed)))
    }

    /// 取得 `url` 的响应：先查缓存，再加入同一 URL 进行中的请求，都没有时在独立任务中发起请求
    async fn fetch(self: &Arc<Self>, url: String, ttl: Duration) -> (Lookup, Result<Arc<Upstream>, String>) {
        if let Some(hit) = self.cache.get(&url) {
            return (Lookup::Hit, Ok(hit));
        }
        let (pending, lookup) = {
            let mut inflight = self.cache.inflight.lock().unwrap_or_else(|e| e.into_inner());
            match inflight.get(&url) {
                Some(pending) => (pending.clone(), Lookup::Shared),
                None => {
                    let amp = self.clone();
                    let key = url.clone();
                    let task = tokio::spawn(async move {
                        // 持有 inflight 锁期间插入，任务结束（含 panic）时移除，因此不会删掉后来者的条目
                        let _done = InflightGuard(amp.clone(), key.clone());
                        let result = amp.request(&key, ttl).await.map(Arc::new);
                        if let Ok(upstream) = &result {
                            amp.cache.put(&key, upstream.clone());
                        }
                        result
                    });
                    let pending = task
                        .map(|joined| joined.unwrap_or_else(|e| Err(format!("amp-api task failed: {e}"))))
                        .boxed()
                        .shared();
                    inflight.insert(url, pending.clone());
                    (pending, Lookup::Miss)
                }
            }
        };
        (lookup, pending.await)
    }

    /// 带 developer token 请求 amp-api；token 失效（401/403）时重新获取一次（token 刚抓到不久时不重抓）。
    /// 冷却期内（上游刚返回过 429）不请求上游，直接返回本地构造的 429
    async fn request(&self, url: &str, ttl: Duration) -> Result<Upstream, String> {
        let host = host_of(url);
        if let Some(wait) = self.cooldown.remaining(&host, Instant::now()) {
            return Ok(Upstream::rate_limited(wait));
        }
        let mut retried = false;
        loop {
            let token = match self.token.get(&self.client, &self.cooldown).await {
                Ok(token) => token,
                Err(TokenError::RateLimited(wait)) => return Ok(Upstream::rate_limited(wait)),
                Err(TokenError::Failed(e)) => return Err(format!("developer token unavailable: {e}")),
            };
            self.last_request_ms.store(self.epoch.elapsed().as_millis() as u64, Ordering::Relaxed);
            let started = Instant::now();
            let response = self
                .client
                .get(url)
                .bearer_auth(&*token)
                .header(reqwest::header::ORIGIN, WEB_ORIGIN)
                .header(reqwest::header::REFERER, format!("{WEB_ORIGIN}/"))
                .header(reqwest::header::ACCEPT, "application/json")
                .timeout(UPSTREAM_TIMEOUT)
                .send()
                .await
                .map_err(|e| format!("amp-api request failed: {e}"))?;
            let status = response.status();
            if status.as_u16() == 429 {
                let upstream_retry_after = parse_retry_after(response.headers());
                return Ok(self.throttled(&host, upstream_retry_after));
            }
            self.cooldown.clear(&host, Instant::now());
            if matches!(status.as_u16(), 401 | 403) && !retried && self.token.invalidate(&token, Instant::now()) {
                info!(%status, "amp-api rejected the developer token, fetching a new one");
                retried = true;
                continue;
            }
            let version = response.version();
            let body = response.bytes().await.map_err(|e| format!("failed to read amp-api response: {e}"))?;
            return Ok(Upstream {
                status: StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::BAD_GATEWAY),
                body,
                expires_at: Instant::now() + ttl,
                elapsed: started.elapsed(),
                version,
                retry_after: None,
            });
        }
    }

    /// 上游返回 429：Apple 按出口 IP 限流，换 token 无用，继续转发只会延长限流。进入冷却并返回本地构造的 429，
    /// 上游响应体丢弃。若上游带了更长的数字 `Retry-After` 则尊重该下限（封顶 [`COOLDOWN_MAX`]），
    /// 最终以冷却时间 `wait` 作为响应的 `Retry-After`
    fn throttled(&self, host: &str, upstream_retry_after: Option<Duration>) -> Upstream {
        let wait = self.cooldown.strike_with_min(host, Instant::now(), jitter(), upstream_retry_after);
        warn!(host, cooldown = ?wait, "Apple returned HTTP 429, pausing requests to this host");
        Upstream::rate_limited(wait)
    }
}

/// 缓存查找结果，写入 `Server-Timing`
#[derive(Clone, Copy)]
enum Lookup {
    /// 命中缓存
    Hit,
    /// 加入了同一 URL 进行中的上游请求
    Shared,
    /// 发起了新的上游请求
    Miss,
}

impl Lookup {
    fn as_str(self) -> &'static str {
        match self {
            Lookup::Hit => "hit",
            Lookup::Shared => "shared",
            Lookup::Miss => "miss",
        }
    }
}

/// 一次上游响应
struct Upstream {
    status: StatusCode,
    body: Bytes,
    expires_at: Instant,
    elapsed: Duration,
    version: reqwest::Version,
    /// 本地构造的 429：还要等多久（写入 `Retry-After`）
    retry_after: Option<Duration>,
}

impl Upstream {
    /// 冷却期内代替上游返回的 429（不缓存）
    fn rate_limited(wait: Duration) -> Self {
        let secs = retry_after_secs(wait);
        let body = json!({ "code": 1, "msg": format!("Apple rate limited this server; retry in {secs} s") });
        Upstream {
            status: StatusCode::TOO_MANY_REQUESTS,
            body: Bytes::from(body.to_string()),
            expires_at: Instant::now(),
            elapsed: Duration::ZERO,
            version: reqwest::Version::HTTP_11,
            retry_after: Some(wait),
        }
    }
}

fn retry_after_secs(wait: Duration) -> u64 {
    wait.as_secs_f64().ceil().max(1.0) as u64
}

fn parse_retry_after(headers: &reqwest::header::HeaderMap) -> Option<Duration> {
    let raw = headers.get(reqwest::header::RETRY_AFTER)?.to_str().ok()?.trim();
    let secs = raw.parse::<u64>().ok()?;
    (secs > 0).then(|| Duration::from_secs(secs.min(COOLDOWN_MAX.as_secs())))
}

fn host_of(url: &str) -> String {
    reqwest::Url::parse(url).ok().and_then(|u| u.host_str().map(str::to_owned)).unwrap_or_default()
}

/// [0, 1) 的随机数（每个 `RandomState` 的种子不同），用于退避抖动
fn jitter() -> f64 {
    use std::hash::{BuildHasher, Hasher};
    let bits = std::collections::hash_map::RandomState::new().build_hasher().finish();
    (bits >> 11) as f64 / (1u64 << 53) as f64
}

type Pending = Shared<BoxFuture<'static, Result<Arc<Upstream>, String>>>;

/// 成功响应的按字节计量 LRU 缓存 + 同一 URL 进行中的请求
struct ResponseCache {
    lru: Mutex<(LruCache<String, Arc<Upstream>>, usize)>,
    capacity: usize,
    inflight: Mutex<HashMap<String, Pending>>,
}

impl ResponseCache {
    fn new(capacity: usize) -> Self {
        Self { lru: Mutex::new((LruCache::unbounded(), 0)), capacity, inflight: Mutex::default() }
    }

    fn get(&self, url: &str) -> Option<Arc<Upstream>> {
        let mut guard = self.lru.lock().unwrap_or_else(|e| e.into_inner());
        let (lru, used) = &mut *guard;
        let entry = lru.get(url)?.clone();
        if entry.expires_at > Instant::now() {
            return Some(entry);
        }
        lru.pop(url);
        *used -= entry.body.len();
        None
    }

    fn put(&self, url: &str, upstream: Arc<Upstream>) {
        // capacity 为 0（--amp-cache-mb 0）表示完全关闭响应缓存：
        // 否则 0 字节的 2xx 响应会因 len() == 0 绕过容量判断被缓存下来。
        if self.capacity == 0 || !upstream.status.is_success() || upstream.body.len() > self.capacity {
            return;
        }
        let mut guard = self.lru.lock().unwrap_or_else(|e| e.into_inner());
        let (lru, used) = &mut *guard;
        *used += upstream.body.len();
        if let Some(old) = lru.put(url.to_owned(), upstream) {
            *used -= old.body.len();
        }
        while *used > self.capacity {
            match lru.pop_lru() {
                Some((_, old)) => *used -= old.body.len(),
                None => break,
            }
        }
    }
}

struct InflightGuard(Arc<Amp>, String);

impl Drop for InflightGuard {
    fn drop(&mut self) {
        self.0.cache.inflight.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.1);
    }
}

/// 上游 429 后按主机暂停转发：冷却期内直接返回本地的 429，不再请求该主机。冷却期间仍在途的请求陆续返回 429 只算一次；
/// 冷却结束后再遇到 429 时退避翻倍，收到非 429 响应后归零。
/// 抖动避免冷却结束时所有浏览器按同一 `Retry-After` 同时重试。
#[derive(Default)]
struct Cooldown {
    hosts: Mutex<HashMap<String, HostCooldown>>,
}

struct HostCooldown {
    until: Instant,
    strikes: u32,
}

impl Cooldown {
    fn remaining(&self, host: &str, now: Instant) -> Option<Duration> {
        let until = self.hosts.lock().unwrap_or_else(|e| e.into_inner()).get(host)?.until;
        (until > now).then(|| until - now)
    }

    /// 记一次 429，返回冷却时间；`jitter` 在 [0, 1)
    #[cfg(test)]
    fn strike(&self, host: &str, now: Instant, jitter: f64) -> Duration {
        self.strike_with_min(host, now, jitter, None)
    }

    /// 记一次 429，返回冷却时间；若上游提供了合法的 `min_wait` 且大于当前退避或剩余冷却，则向上取其最大值（封顶 [`COOLDOWN_MAX`]）
    fn strike_with_min(&self, host: &str, now: Instant, jitter: f64, min_wait: Option<Duration>) -> Duration {
        let mut hosts = self.hosts.lock().unwrap_or_else(|e| e.into_inner());
        let entry = hosts.entry(host.to_owned()).or_insert(HostCooldown { until: now, strikes: 0 });
        if entry.until > now {
            if let Some(min) = min_wait {
                let candidate = now + min.min(COOLDOWN_MAX);
                if candidate > entry.until {
                    entry.until = candidate;
                }
            }
            return entry.until - now;
        }
        entry.strikes = (entry.strikes + 1).min(16);
        let base = COOLDOWN_BASE.saturating_mul(1 << (entry.strikes - 1)).min(COOLDOWN_MAX);
        let mut wait = (base + base.mul_f64(jitter.clamp(0.0, 1.0) * 0.25)).min(COOLDOWN_MAX);
        if let Some(min) = min_wait {
            wait = wait.max(min.min(COOLDOWN_MAX));
        }
        entry.until = now + wait;
        wait
    }

    /// 上游正常响应：冷却已结束时清除退避等级（冷却前发出、之后才返回的请求不算）
    fn clear(&self, host: &str, now: Instant) {
        let mut hosts = self.hosts.lock().unwrap_or_else(|e| e.into_inner());
        if hosts.get(host).is_some_and(|e| e.until <= now) {
            hosts.remove(host);
        }
    }
}

struct Token {
    value: Arc<str>,
    refresh_at: Instant,
    fetched_at: Instant,
}

enum TokenError {
    RateLimited(Duration),
    Failed(String),
}

impl std::fmt::Display for TokenError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            TokenError::RateLimited(wait) => write!(f, "rate limited; retry in {} s", retry_after_secs(*wait)),
            TokenError::Failed(msg) => f.write_str(msg),
        }
    }
}

/// 缓存的 developer token。抓取过程持有锁，并发请求只会抓取一次；后台刷新期间请求继续使用旧 token。
#[derive(Default)]
struct DeveloperToken {
    current: RwLock<Option<Token>>,
    fetching: tokio::sync::Mutex<()>,
}

impl DeveloperToken {
    /// 已有 token 时直接返回（即使到了刷新时间，刷新由后台完成，过期则由 401 触发重新获取）
    async fn get(&self, client: &Client, cooldown: &Cooldown) -> Result<Arc<str>, TokenError> {
        if let Some(token) = self.cached() {
            return Ok(token);
        }
        let _fetching = self.fetching.lock().await;
        if let Some(token) = self.cached() {
            return Ok(token);
        }
        self.fetch_from(client, cooldown, WEB_ORIGIN).await
    }

    fn cached(&self) -> Option<Arc<str>> {
        self.current.read().unwrap_or_else(|e| e.into_inner()).as_ref().map(|t| t.value.clone())
    }

    fn needs_refresh(&self) -> bool {
        self.current.read().unwrap_or_else(|e| e.into_inner()).as_ref().is_none_or(|t| Instant::now() >= t.refresh_at)
    }

    /// 后台刷新；其他请求在此期间继续使用旧 token（受 `cooldown` 保护，避免 429 冷却期内继续打 music.apple.com）
    async fn refresh(&self, client: &Client, cooldown: &Cooldown) -> Result<(), TokenError> {
        self.refresh_from(client, cooldown, WEB_ORIGIN).await
    }

    async fn refresh_from(&self, client: &Client, cooldown: &Cooldown, web_origin: &str) -> Result<(), TokenError> {
        let _fetching = self.fetching.lock().await;
        if self.needs_refresh() {
            self.fetch_from(client, cooldown, web_origin).await?;
        }
        Ok(())
    }

    /// 调用方需持有 `fetching`
    async fn fetch_from(&self, client: &Client, cooldown: &Cooldown, web_origin: &str) -> Result<Arc<str>, TokenError> {
        let value: Arc<str> = fetch_developer_token_from(client, cooldown, web_origin).await?.into();
        let now_unix = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs());
        let refresh_in = refresh_delay(&value, now_unix);
        info!(refresh_in = %format!("{} min", refresh_in.as_secs() / 60), "Fetched Apple Music web developer token");
        let now = Instant::now();
        *self.current.write().unwrap_or_else(|e| e.into_inner()) =
            Some(Token { value: value.clone(), refresh_at: now + refresh_in, fetched_at: now });
        Ok(value)
    }

    /// 丢弃失效的 token，返回是否值得用新 token 重试：缓存已被其他请求换成新 token（或已丢弃）时为 true；
    /// 被拒的正是缓存中的 token 时，只有抓到超过 [`TOKEN_MIN_AGE`] 才丢弃，否则保留并返回 false
    fn invalidate(&self, token: &str, now: Instant) -> bool {
        let mut current = self.current.write().unwrap_or_else(|e| e.into_inner());
        match current.as_ref() {
            Some(t) if &*t.value == token => {
                if now.duration_since(t.fetched_at) < TOKEN_MIN_AGE {
                    return false;
                }
                *current = None;
                true
            }
            _ => true,
        }
    }
}

/// 距下次刷新的时间：不超过 [`TOKEN_TTL`]，JWT 带 `exp` 时提前 [`TOKEN_EXPIRY_MARGIN`]，至少 1 分钟
fn refresh_delay(token: &str, now_unix: u64) -> Duration {
    let until_expiry = token_expiry(token)
        .map(|exp| Duration::from_secs(exp.saturating_sub(now_unix)).saturating_sub(TOKEN_EXPIRY_MARGIN));
    until_expiry.map_or(TOKEN_TTL, |d| d.min(TOKEN_TTL)).max(Duration::from_secs(60))
}

/// JWT payload 中的 `exp`（Unix 秒）
fn token_expiry(token: &str) -> Option<u64> {
    let payload = token.split('.').nth(1)?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(payload.trim_end_matches('=')).ok()?;
    serde_json::from_slice::<serde_json::Value>(&bytes).ok()?.get("exp")?.as_u64()
}

/// 从 music.apple.com 页面找到主脚本 `index~<hash>.js`，取出其中内嵌的 JWT；受 `Cooldown` 保护防 429 轰炸
async fn fetch_developer_token_from(client: &Client, cooldown: &Cooldown, web_origin: &str) -> Result<String, TokenError> {
    let page = fetch_text(client, cooldown, &format!("{web_origin}/us/browse")).await?;
    let script = extract_script_path(&page)
        .ok_or_else(|| TokenError::Failed("main script not found on music.apple.com".into()))?;
    let js = fetch_text(client, cooldown, &format!("{web_origin}{script}")).await?;
    extract_token(&js)
        .map(str::to_owned)
        .ok_or_else(|| TokenError::Failed("developer token not found in music.apple.com script".into()))
}

async fn fetch_text(client: &Client, cooldown: &Cooldown, url: &str) -> Result<String, TokenError> {
    let host = host_of(url);
    if let Some(wait) = cooldown.remaining(&host, Instant::now()) {
        return Err(TokenError::RateLimited(wait));
    }
    let response = client
        .get(url)
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(|e| TokenError::Failed(format!("request to {url} failed: {e}")))?;
    let status = response.status();
    if status.as_u16() == 429 {
        let upstream_retry_after = parse_retry_after(response.headers());
        let wait = cooldown.strike_with_min(&host, Instant::now(), jitter(), upstream_retry_after);
        warn!(host, cooldown = ?wait, "Apple returned HTTP 429 during developer token fetch, pausing requests to this host");
        return Err(TokenError::RateLimited(wait));
    }
    cooldown.clear(&host, Instant::now());
    response
        .error_for_status()
        .map_err(|e| TokenError::Failed(format!("request to {url} failed: {e}")))?
        .text()
        .await
        .map_err(|e| TokenError::Failed(format!("failed to read {url}: {e}")))
}

fn extract_script_path(html: &str) -> Option<&str> {
    SCRIPT_RE.captures(html).and_then(|c| c.get(1)).map(|m| m.as_str())
}

/// 脚本里第一个 JWT 即网页版 MusicKit 使用的 developer token
fn extract_token(js: &str) -> Option<&str> {
    JWT_RE.find(js).map(|m| m.as_str())
}

/// 后台预热：启动后立即获取 token、建立到 amp-api 的连接并预取地区表（页面首次加载即会请求它）。
/// 之后每个周期检查 token 是否需要刷新；`keepalive` 非零时，连接空闲超过半个周期就发送一次轻量请求，
/// 保持连接与 TLS 会话，同时尽早发现 token 失效。
pub async fn run_warmer(amp: Arc<Amp>, keepalive: Duration) {
    let started = Instant::now();
    match amp.fetch(api_url("/v1/storefronts", ""), STOREFRONTS_TTL).await.1 {
        Ok(up) if up.status.is_success() => {
            info!(version = ?up.version, elapsed = ?started.elapsed(), "amp-api connection ready");
        }
        Ok(up) => warn!(status = %up.status, "amp-api warm-up request failed"),
        Err(e) => warn!(error = %e, "amp-api warm-up failed"),
    }

    let period = if keepalive.is_zero() { TOKEN_CHECK_INTERVAL } else { keepalive };
    let mut ticker = tokio::time::interval_at(tokio::time::Instant::now() + period, period);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut refresh_failing = false;
    loop {
        ticker.tick().await;
        if amp.token.needs_refresh() {
            match amp.token.refresh(&amp.client, &amp.cooldown).await {
                Ok(()) => refresh_failing = false,
                // 持续失败（如断网）时只在第一次告警，之后每个周期静默重试
                Err(e) if !refresh_failing => {
                    refresh_failing = true;
                    warn!(error = %e, "Developer token refresh failed, retrying in the background");
                }
                Err(e) => debug!(error = %e, "Developer token refresh failed"),
            }
        }
        if !keepalive.is_zero() && amp.idle_for() >= keepalive / 2 {
            match amp.request(&api_url(PING_PATH, ""), Duration::ZERO).await {
                Ok(up) => debug!(status = %up.status, version = ?up.version, elapsed = ?up.elapsed, "amp-api keep-alive"),
                Err(e) => debug!(error = %e, "amp-api keep-alive failed"),
            }
        }
    }
}

fn api_url(path: &str, query: &str) -> String {
    let mut url = format!("{API_ORIGIN}{path}");
    if !query.is_empty() {
        url.push('?');
        url.push_str(query);
    }
    url
}

/// 目录路径只允许 amp-api 资源路径中出现的字符，拒绝 `..`
fn valid_catalog_path(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 512
        && !path.contains("..")
        && path.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.,:/".contains(&b))
}

/// `GET /amp/v1/catalog/<path>?<query>` → `amp-api-edge.music.apple.com/v1/catalog/<path>?<query>`。
/// 查询参数原样转发，前端可直接请求搜索结果里的 `next` 分页地址（加上 `/amp` 前缀）。
pub async fn catalog_handler(State(state): State<Arc<AppState>>, Path(path): Path<String>, uri: Uri) -> Response<Body> {
    if !valid_catalog_path(&path) {
        return error(StatusCode::BAD_REQUEST, "Invalid catalog path");
    }
    let query = uri.query().unwrap_or_default();
    if query.len() > MAX_QUERY_LEN {
        return error(StatusCode::BAD_REQUEST, "Query too long");
    }
    forward(&state, api_url(&format!("/v1/catalog/{path}"), query), CATALOG_TTL).await
}

/// `GET /amp/v1/editorial/<path>?<query>` → `amp-api-edge.music.apple.com/v1/editorial/<path>?<query>`。
/// music.apple.com 的「新发现」页（groupings?name=music）、分组页（groupings/<id>）、room 与 multi-room 页的编辑内容都在这里，
/// 与目录接口一样按 URL 缓存；分页地址（rooms/<id>/contents?offset=）同样可直接加上 `/amp` 前缀请求。
pub async fn editorial_handler(State(state): State<Arc<AppState>>, Path(path): Path<String>, uri: Uri) -> Response<Body> {
    if !valid_catalog_path(&path) {
        return error(StatusCode::BAD_REQUEST, "Invalid editorial path");
    }
    let query = uri.query().unwrap_or_default();
    if query.len() > MAX_QUERY_LEN {
        return error(StatusCode::BAD_REQUEST, "Query too long");
    }
    forward(&state, api_url(&format!("/v1/editorial/{path}"), query), CATALOG_TTL).await
}

/// `GET /amp/v1/storefronts?<query>` → 全部地区信息。前端据各地区的 `supportedLanguageTags` 选择 `l`：
/// 地区不支持的语言不会报错，而是静默回退到默认语言（如 cn 只支持 zh-Hans-CN / en-GB，传 en-US 返回中文）。
/// 数据几乎不变，前端取一次后缓存在 localStorage；查询参数原样转发，以便跟随分页 `next`。
pub async fn storefronts_handler(State(state): State<Arc<AppState>>, uri: Uri) -> Response<Body> {
    let query = uri.query().unwrap_or_default();
    if query.len() > MAX_QUERY_LEN {
        return error(StatusCode::BAD_REQUEST, "Query too long");
    }
    forward(&state, api_url("/v1/storefronts", query), STOREFRONTS_TTL).await
}

/// 原样返回 amp-api 的状态码与 JSON；成功响应的 `max-age` 为缓存剩余时间
async fn forward(state: &AppState, url: String, ttl: Duration) -> Response<Body> {
    let (lookup, result) = state.amp.fetch(url, ttl).await;
    let upstream = match result {
        Ok(upstream) => upstream,
        Err(msg) => return error(StatusCode::BAD_GATEWAY, &msg),
    };
    let status = upstream.status;
    let cache = if status.is_success() {
        let remaining = upstream.expires_at.saturating_duration_since(Instant::now());
        format!("private, max-age={}", remaining.as_secs())
    } else {
        "no-store".to_owned()
    };
    let mut timing = format!("cache;desc={}", lookup.as_str());
    if !matches!(lookup, Lookup::Hit) {
        timing.push_str(&format!(", upstream;dur={:.1}", upstream.elapsed.as_secs_f64() * 1000.0));
    }
    let note = match lookup {
        _ if !status.is_success() => api_error_summary(&upstream.body),
        Lookup::Hit => "cached".to_owned(),
        _ => String::new(),
    };
    let response = Response::builder()
        .status(status)
        .header(CONTENT_TYPE, "application/json; charset=utf-8")
        .header(CACHE_CONTROL, cache)
        .header("server-timing", timing)
        .body(Body::from(upstream.body.clone()))
        .unwrap_or_else(|e| error(StatusCode::INTERNAL_SERVER_ERROR, &format!("failed to build response: {e}")));
    log::note(with_retry_after(response, upstream.retry_after), note)
}

fn with_retry_after(mut response: Response<Body>, wait: Option<Duration>) -> Response<Body> {
    if let Some(wait) = wait {
        response.headers_mut().insert(axum::http::header::RETRY_AFTER, retry_after_secs(wait).into());
    }
    response
}

/// amp-api 错误响应 `{"errors":[{"title","detail"}]}` 的首条说明，或本地错误 JSON 的 `msg`，供请求日志输出
fn api_error_summary(body: &[u8]) -> String {
    let value: serde_json::Value = serde_json::from_slice(body).unwrap_or_default();
    let first = value.pointer("/errors/0");
    let field = |key| first.and_then(|e| e.get(key)).and_then(serde_json::Value::as_str);
    let msg = value.get("msg").and_then(serde_json::Value::as_str);
    field("detail").or_else(|| field("title")).or(msg).unwrap_or_default().to_owned()
}

fn error(status: StatusCode, msg: &str) -> Response<Body> {
    let response = Response::builder()
        .status(status)
        .header(CONTENT_TYPE, "application/json; charset=utf-8")
        .header(CACHE_CONTROL, "no-store")
        .body(Body::from(json!({ "code": 1, "msg": msg }).to_string()))
        // 响应构造失败时退化为空响应，绝不 panic（这个函数本身用于兜底）
        .unwrap_or_else(|_| Response::new(Body::empty()));
    log::note(response, msg)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_extract_script_and_token() {
        let html = r#"<script type="module" crossorigin src="/assets/index~1c4278bfb3.js"></script>
            <script nomodule src="/assets/index-legacy~dc41388d00.js"></script>"#;
        assert_eq!(extract_script_path(html), Some("/assets/index~1c4278bfb3.js"));
        assert_eq!(extract_script_path(r#"<script src="/assets/index-legacy~dc41388d00.js">"#), None);

        let js = r#"const yo="2638.11.0-external",Ua="eyJ0eXAiOiJKV1QiLCJhbGci.eyJpc3MiOiJBTVBXZWJQbGF5.sig_nature-0123",b="eyJzZWNvbmQi.eyJzZWNvbmQiOjF9.abcdefghijkl";"#;
        assert_eq!(extract_token(js), Some("eyJ0eXAiOiJKV1QiLCJhbGci.eyJpc3MiOiJBTVBXZWJQbGF5.sig_nature-0123"));
        assert_eq!(extract_token("no token here"), None);
    }

    #[test]
    fn test_valid_catalog_path() {
        assert!(valid_catalog_path("us/search"));
        assert!(valid_catalog_path("cn/search/suggestions"));
        assert!(valid_catalog_path("us/songs/1468058171"));
        assert!(valid_catalog_path("cn/groupings"));
        assert!(valid_catalog_path("cn/rooms/6818358937/contents"));
        assert!(valid_catalog_path("us/multirooms/1532467784"));
        assert!(!valid_catalog_path(""));
        assert!(!valid_catalog_path("../me/library"));
        assert!(!valid_catalog_path("us/search?x"));
        assert!(!valid_catalog_path("us/%2e%2e/x"));
    }

    fn jwt(payload: &str) -> String {
        let encode = |s: &str| base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(s);
        format!("{}.{}.signature", encode(r#"{"alg":"ES256"}"#), encode(payload))
    }

    #[test]
    fn test_refresh_delay() {
        let now = 1_000_000;
        assert_eq!(token_expiry(&jwt(r#"{"iss":"x","exp":1003600}"#)), Some(1_003_600));
        // 2 小时后过期：提前 1 小时刷新
        assert_eq!(refresh_delay(&jwt(r#"{"exp":1007200}"#), now), Duration::from_secs(3600));
        // 远期过期：不超过 12 小时
        assert_eq!(refresh_delay(&jwt(r#"{"exp":9000000}"#), now), TOKEN_TTL);
        // 即将或已经过期、没有 exp、无法解析：分别为 1 分钟下限与默认周期
        assert_eq!(refresh_delay(&jwt(r#"{"exp":1000100}"#), now), Duration::from_secs(60));
        assert_eq!(refresh_delay(&jwt(r#"{"iss":"x"}"#), now), TOKEN_TTL);
        assert_eq!(refresh_delay("not-a-jwt", now), TOKEN_TTL);
    }

    fn upstream(status: StatusCode, body: &'static [u8], ttl: Duration) -> Arc<Upstream> {
        Arc::new(Upstream {
            status,
            body: Bytes::from_static(body),
            expires_at: Instant::now() + ttl,
            elapsed: Duration::ZERO,
            version: reqwest::Version::HTTP_2,
            retry_after: None,
        })
    }

    #[test]
    fn test_response_cache() {
        let cache = ResponseCache::new(10);
        cache.put("a", upstream(StatusCode::OK, b"123456", CATALOG_TTL));
        assert!(cache.get("a").is_some());

        cache.put("err", upstream(StatusCode::NOT_FOUND, b"{}", CATALOG_TTL));
        assert!(cache.get("err").is_none(), "only successful responses are cached");

        cache.put("expired", upstream(StatusCode::OK, b"12", Duration::ZERO));
        assert!(cache.get("expired").is_none());
        assert_eq!(cache.lru.lock().unwrap().1, 6, "expired entries are dropped on lookup");

        cache.put("b", upstream(StatusCode::OK, b"abcdef", CATALOG_TTL));
        assert!(cache.get("a").is_none(), "oldest entry evicted once over capacity");
        assert!(cache.get("b").is_some());

        let disabled = ResponseCache::new(0);
        disabled.put("a", upstream(StatusCode::OK, b"1", CATALOG_TTL));
        assert!(disabled.get("a").is_none());
    }

    #[test]
    fn cooldown_backoff() {
        let cd = Cooldown::default();
        let t0 = Instant::now();
        let s = Duration::from_secs;
        assert_eq!(cd.remaining("a", t0), None);
        assert_eq!(cd.strike("a", t0, 0.0), s(60));
        assert_eq!(cd.remaining("a", t0 + s(2)), Some(s(58)));
        assert_eq!(cd.remaining("b", t0), None, "per host");
        // 冷却期内在途请求返回的 429 不再加码
        assert_eq!(cd.strike("a", t0 + s(1), 0.0), s(59));
        // 冷却结束后再次 429：翻倍，抖动最多 +25%
        assert_eq!(cd.strike("a", t0 + s(60), 0.0), s(120));
        assert_eq!(cd.strike("a", t0 + s(180), 0.999_999).as_secs(), 299);
        // 一直 429 时封顶 COOLDOWN_MAX
        let mut now = t0 + s(480);
        for _ in 0..10 {
            now += cd.strike("a", now, 0.0);
        }
        assert_eq!(cd.strike("a", now, 0.0), COOLDOWN_MAX);
        // 冷却期内的正常响应（冷却前发出的请求）不清除；冷却结束后的正常响应清除退避等级
        cd.clear("a", now + s(1));
        assert!(cd.remaining("a", now + s(1)).is_some());
        let after = now + COOLDOWN_MAX;
        cd.clear("a", after);
        assert_eq!(cd.strike("a", after, 0.0), s(60));
        // 若上游给出更大的 Retry-After 则尊重下限，仍受 COOLDOWN_MAX 封顶
        let cd2 = Cooldown::default();
        assert_eq!(cd2.strike_with_min("c", t0, 0.0, Some(s(120))), s(120));
        // 冷却期内后续在途 429 带更大的 Retry-After 时取 max 顺延冷却期，带更小值时不缩短
        assert_eq!(cd2.strike_with_min("c", t0 + s(10), 0.0, Some(s(30))), s(110));
        assert_eq!(cd2.strike_with_min("c", t0 + s(10), 0.0, Some(s(240))), s(240));
        assert_eq!(cd2.remaining("c", t0 + s(10)), Some(s(240)));
        assert_eq!(cd2.strike_with_min("c", t0 + s(10), 0.0, Some(s(9999))), COOLDOWN_MAX);
        assert_eq!(cd2.strike_with_min("d", t0, 0.0, Some(s(9999))), COOLDOWN_MAX);
        let j = jitter();
        assert!((0.0..1.0).contains(&j));
    }

    /// developer token 刷新遇到 429 时进入 Cooldown，冷却期内后续刷新不请求上游
    #[tokio::test]
    async fn token_refresh_respects_cooldown() {
        use std::sync::atomic::AtomicUsize;
        let calls = Arc::new(AtomicUsize::new(0));
        let counter = calls.clone();
        let app = axum::Router::new().fallback(move || {
            counter.fetch_add(1, Ordering::SeqCst);
            async {
                Response::builder()
                    .status(429)
                    .header("retry-after", "120")
                    .body(Body::from("too many requests"))
                    .unwrap()
            }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let amp = Amp::new(0);
        let err1 = amp.token.refresh_from(&amp.client, &amp.cooldown, &origin).await.unwrap_err();
        assert!(matches!(err1, TokenError::RateLimited(w) if w >= Duration::from_secs(119)));
        let err2 = amp.token.refresh_from(&amp.client, &amp.cooldown, &origin).await.unwrap_err();
        assert!(matches!(err2, TokenError::RateLimited(_)));
        assert_eq!(calls.load(Ordering::SeqCst), 1, "second token refresh during cooldown must not hit upstream");
        server.abort();
    }

    /// 上游 429 → 本地 429 + Retry-After，冷却期内的请求不到达上游（含 loopback），但缓存命中仍返回 200
    #[tokio::test]
    async fn upstream_429_pauses_forwarding() {
        use std::sync::atomic::AtomicUsize;
        let calls = Arc::new(AtomicUsize::new(0));
        let counter = calls.clone();
        let app = axum::Router::new().fallback(move || {
            counter.fetch_add(1, Ordering::SeqCst);
            async { Response::builder().status(429).body(Body::from("{}")).unwrap() }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let url = format!("{base}/v1/catalog/us/songs/1");
        let cached_url = format!("{base}/v1/catalog/us/songs/cached");
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let amp = Arc::new(Amp::new(1024));
        amp.cache.put(&cached_url, upstream(StatusCode::OK, b"{\"data\":[]}", CATALOG_TTL));
        let now = Instant::now();
        *amp.token.current.write().unwrap_or_else(|e| e.into_inner()) =
            Some(Token { value: "t".into(), refresh_at: now + TOKEN_TTL, fetched_at: now });
        for _ in 0..3 {
            let up = amp.request(&url, CATALOG_TTL).await.unwrap();
            assert_eq!(up.status, StatusCode::TOO_MANY_REQUESTS);
            let wait = up.retry_after.unwrap();
            assert!(wait > Duration::from_secs(58) && wait <= Duration::from_secs(75), "{wait:?}");
            assert!(api_error_summary(&up.body).contains("retry in"));
        }
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // 冷却期内已缓存的条目仍正常命中 200，不请求上游
        let (lookup, hit) = amp.fetch(cached_url, CATALOG_TTL).await;
        assert!(matches!(lookup, Lookup::Hit));
        assert_eq!(hit.unwrap().status, StatusCode::OK);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn token_invalidate_min_age() {
        let token = DeveloperToken::default();
        let t0 = Instant::now();
        let set = |value: &str| {
            *token.current.write().unwrap_or_else(|e| e.into_inner()) =
                Some(Token { value: value.into(), refresh_at: t0 + TOKEN_TTL, fetched_at: t0 });
        };
        set("old");
        // 刚抓到的 token 被拒：不丢弃、不重试
        assert!(!token.invalidate("old", t0 + Duration::from_secs(1)));
        assert_eq!(token.cached().as_deref(), Some("old"));
        // 抓到已有一阵：丢弃并重试
        assert!(token.invalidate("old", t0 + TOKEN_MIN_AGE));
        assert!(token.cached().is_none());
        // 已被其他请求换成新 token：保留新 token，用它重试
        set("new");
        assert!(token.invalidate("old", t0));
        assert_eq!(token.cached().as_deref(), Some("new"));
    }
}
