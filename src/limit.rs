//! 按客户端 IP 限制转发 wrapper-lite 与 amp-api 代理的请求：
//! - `--client-rate`：任意 60 秒内的请求数，超出时返回 429（管一段时间内的总量）
//! - `--client-concurrency`：同时在处理的请求数，超出的排队（管同一时刻占多少全局名额，突发时不堵住其他用户）
//!
//! amp-api 代理（`/amp/*`、`/station/*`）另有一套同样的限制（`--amp-client-rate` / `--amp-client-concurrency`）：
//! Apple 按本服务器的出口 IP 限流，一个访问者刷爆会让所有人都拿到 429（上游 429 后的冷却见 amp.rs 的 `Cooldown`）。
//! 缓存命中的请求也计入。
//!
//! 安全加固（面向 Caddy + 本机 `am-cloud` / `am-tgbot` 架构）：
//! - 只有 TCP 对端为环回地址（可信本地反向代理）时才读取 `--client-ip-header`，并取逗号列表**最右边**的合法 IP，
//!   防止客户端在 `X-Forwarded-For` 左侧伪造 IP 或 `127.0.0.1` 绕过限流；非环回直连一律使用 TCP 对端地址。
//! - 默认豁免**纯本机直连**（`exempt_loopback = true`）：仅当 TCP 对端是环回地址且请求中完全不含配置的 IP 头及任何代理转发头
//!   （`x-forwarded-for`、`x-real-ip`、`cf-connecting-ip`、`forwarded`）时放行，避免本机内部服务互相误杀，同时阻断公网伪造。

use std::collections::{HashMap, VecDeque};
use std::net::{IpAddr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Body;
use axum::extract::{ConnectInfo, Request, State};
use axum::http::header::{CONTENT_TYPE, RETRY_AFTER};
use axum::http::{HeaderMap, HeaderName, Response, StatusCode};
use axum::middleware::Next;
use serde_json::json;
use tokio::sync::Semaphore;
use tokio::time::Instant;

use crate::state::AppState;
use crate::wrapper::QUEUED_MIN;

const WINDOW: Duration = Duration::from_secs(60);
/// 单台服务跟踪的最大活跃 IP 桶数：防止 IPv6/随机 IP 泛洪撑爆内存
const MAX_TRACKED_IPS: usize = 65_536;
/// 客户端并发名额排队等待上限：防止纯 `--client-concurrency` 模式下连接无限堆积耗尽 FD
const QUEUE_WAIT_TIMEOUT: Duration = Duration::from_secs(15);

/// 出现任一代理转发头即视为经由反向代理转发的外部流量，不能按纯本机直连豁免
const PROXY_HEADERS: [&str; 4] = ["x-forwarded-for", "x-real-ip", "cf-connecting-ip", "forwarded"];

/// 规范化 IP（消除 `::ffff:127.0.0.1` 双栈映射）并对非环回 IPv6 按 `/64` 前缀归桶（防 `/128` 轮换绕过与 OOM）
fn bucket_ip(ip: IpAddr) -> IpAddr {
    match ip.to_canonical() {
        IpAddr::V4(v4) => IpAddr::V4(v4),
        IpAddr::V6(v6) if v6.is_loopback() => IpAddr::V6(v6),
        IpAddr::V6(v6) => IpAddr::V6(Ipv6Addr::from(u128::from(v6) & 0xffff_ffff_ffff_ffff_0000_0000_0000_0000)),
    }
}

/// 每个 IP 的滑动窗口（任意 60 秒内最多 `per_minute` 个请求，被拒绝的请求不计入）与并发名额
pub struct ClientLimit {
    per_minute: usize,
    concurrency: usize,
    header: Option<HeaderName>,
    exempt_loopback: bool,
    queue_timeout: Duration,
    inner: Mutex<Windows>,
}

struct Windows {
    sent: HashMap<IpAddr, VecDeque<Instant>>,
    slots: HashMap<IpAddr, Arc<Semaphore>>,
    /// 上次清理的时间：移除窗口已过期、名额无人占用或等待的 IP，免得出现过的 IP 一直占着内存
    swept: Instant,
}

impl Windows {
    fn sweep(&mut self, now: Instant) {
        self.sent.retain(|_, sent| sent.back().is_some_and(|t| now.duration_since(*t) < WINDOW));
        // 只剩表中这一个引用时，没有请求占用或等待该 IP 的名额
        self.slots.retain(|_, slots| Arc::strong_count(slots) > 1);
        if self.sent.capacity() > self.sent.len().max(1024) * 4 {
            self.sent.shrink_to(self.sent.len().max(1024) * 2);
        }
        if self.slots.capacity() > self.slots.len().max(1024) * 4 {
            self.slots.shrink_to(self.slots.len().max(1024) * 2);
        }
        self.swept = now;
    }
}

impl ClientLimit {
    /// `per_minute`、`concurrency` 为 0 时不限；`header` 应已经过 [`parse_ip_header`]
    pub fn new(per_minute: u32, concurrency: usize, header: Option<&str>, exempt_loopback: bool) -> Self {
        Self {
            per_minute: per_minute as usize,
            concurrency,
            header: header.and_then(|name| HeaderName::from_bytes(name.as_bytes()).ok()),
            exempt_loopback,
            queue_timeout: QUEUE_WAIT_TIMEOUT,
            inner: Mutex::new(Windows { sent: HashMap::new(), slots: HashMap::new(), swept: Instant::now() }),
        }
    }

    fn enabled(&self) -> bool {
        self.per_minute > 0 || self.concurrency > 0
    }

    /// 持锁后再采样 `Instant::now()`，保证窗口内时间戳单调有序
    fn lock_with_now(&self) -> (std::sync::MutexGuard<'_, Windows>, Instant) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        if now.duration_since(inner.swept) >= WINDOW {
            inner.sweep(now);
        }
        (inner, now)
    }

    /// 该 IP 的并发名额：未限制时为 `Ok(None)`，追踪表满载时返回 `Err(())` 拒绝分配防 OOM
    fn slots(&self, ip: IpAddr) -> Result<Option<Arc<Semaphore>>, ()> {
        if self.concurrency == 0 {
            return Ok(None);
        }
        let key = bucket_ip(ip);
        let (mut inner, now) = self.lock_with_now();
        if let Some(sem) = inner.slots.get(&key) {
            return Ok(Some(sem.clone()));
        }
        if inner.slots.len() >= MAX_TRACKED_IPS {
            inner.sweep(now);
            if inner.slots.len() >= MAX_TRACKED_IPS {
                return Err(());
            }
        }
        let sem = Arc::new(Semaphore::new(self.concurrency));
        inner.slots.insert(key, sem.clone());
        Ok(Some(sem))
    }

    /// 是否为纯本机直连（如 `am-cloud` / `am-tgbot` 直连 `127.0.0.1`），而非经由反向代理转发的公网请求。
    /// 先用 `to_canonical()` 兼容双栈 `[::]` 的 `::ffff:127.0.0.1`；仅当不含任何代理转发头时返回 `true`。
    pub fn is_direct_loopback(&self, headers: &HeaderMap, peer: Option<SocketAddr>) -> bool {
        if !self.exempt_loopback || !peer.is_some_and(|addr| addr.ip().to_canonical().is_loopback()) {
            return false;
        }
        if self.header.as_ref().is_some_and(|name| headers.contains_key(name)) {
            return false;
        }
        !PROXY_HEADERS.iter().any(|&name| headers.contains_key(name))
    }

    /// 解析客户端 IP：仅当 TCP 对端（`to_canonical()` 后）是环回地址（可信本地反代）时，
    /// 读取**最后一条** `self.header` 的原始字节，并仅解析逗号最右侧的一段合法 `IpAddr`；
    /// 绝不因前段非 ASCII（obs-text）或末段不可解析而向左回溯采信客户端伪造的左侧 IP。
    /// 非环回对端或末段无效时直接回退到规范化后的 TCP 对端 IP。
    pub fn client_ip(&self, headers: &HeaderMap, peer: Option<SocketAddr>) -> Option<IpAddr> {
        let peer_ip = peer.map(|addr| addr.ip().to_canonical());
        let trusted_proxy = peer_ip.is_some_and(|ip| ip.is_loopback());
        let from_header = if trusted_proxy {
            self.header.as_ref().and_then(|name| {
                let last_value = headers.get_all(name).iter().next_back()?;
                let rightmost = last_value.as_bytes().rsplit(|&b| b == b',').next()?;
                std::str::from_utf8(rightmost).ok()?.trim().parse::<IpAddr>().ok().map(|ip| ip.to_canonical())
            })
        } else {
            None
        };
        from_header.or(peer_ip)
    }

    /// 计入一个请求；超出时返回还要等多久才有配额
    pub fn check(&self, ip: IpAddr) -> Result<(), Duration> {
        self.check_with_stamp(ip).map(|_| ())
    }

    /// 计入一个请求并返回本次记录的时间戳（`per_minute == 0` 时为 `None`），
    /// 供后续排队超时或槽位满载返回 503 时精确回滚配额
    fn check_with_stamp(&self, ip: IpAddr) -> Result<Option<Instant>, Duration> {
        if self.per_minute == 0 {
            return Ok(None);
        }
        let key = bucket_ip(ip);
        let (mut inner, now) = self.lock_with_now();
        if !inner.sent.contains_key(&key) && inner.sent.len() >= MAX_TRACKED_IPS {
            inner.sweep(now);
            if inner.sent.len() >= MAX_TRACKED_IPS {
                return Err(WINDOW);
            }
        }
        let sent = inner.sent.entry(key).or_default();
        while sent.front().is_some_and(|t| now.duration_since(*t) >= WINDOW) {
            sent.pop_front();
        }
        if sent.len() >= self.per_minute {
            return Err(*sent.front().expect("window is full") + WINDOW - now);
        }
        sent.push_back(now);
        Ok(Some(now))
    }

    /// 回滚之前由 [`Self::check_with_stamp`] 扣掉的单次速率计数（排队等待并发槽位超时返回 503 或被取消时调用）
    fn refund(&self, ip: IpAddr, stamp: Instant) {
        if self.per_minute == 0 {
            return;
        }
        let key = bucket_ip(ip);
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let empty = if let Some(sent) = inner.sent.get_mut(&key) {
            if let Some(pos) = sent.iter().rposition(|&t| t == stamp) {
                sent.remove(pos);
            }
            sent.is_empty()
        } else {
            false
        };
        if empty {
            inner.sent.remove(&key);
        }
    }
}

/// 速率计数预扣守卫：在拿到并发名额并正式执行前若因排队超时（503）、槽位满载或客户端取消而提前退出，
/// `Drop` 自动回滚本次扣掉的速率配额，避免误伤正常用户配额。
struct RateReservation<'a> {
    limit: &'a ClientLimit,
    ip: IpAddr,
    stamp: Option<Instant>,
}

impl RateReservation<'_> {
    fn commit(mut self) {
        self.stamp = None;
    }
}

impl Drop for RateReservation<'_> {
    fn drop(&mut self) {
        if let Some(stamp) = self.stamp.take() {
            self.limit.refund(self.ip, stamp);
        }
    }
}

/// 校验 `--client-ip-header`，返回小写的请求头名；空值表示不使用
pub fn parse_ip_header(raw: &str) -> Result<Option<String>, String> {
    let name = raw.trim();
    if name.is_empty() {
        return Ok(None);
    }
    HeaderName::from_bytes(name.as_bytes())
        .map(|name| Some(name.as_str().to_owned()))
        .map_err(|_| format!("Invalid --client-ip-header '{name}'"))
}

/// 转发 wrapper-lite 接口的中间件。`/status`（所有客户端共用缓存，见 ui.rs）不限
pub async fn limit_clients(State(state): State<Arc<AppState>>, request: Request, next: Next) -> Response<Body> {
    if request.uri().path() == "/status" {
        return next.run(request).await;
    }
    apply(&state.client_limit, request, next).await
}

/// amp-api 代理（`/amp/*`）的中间件（`--amp-client-rate` / `--amp-client-concurrency`）。
/// Apple 按服务器出口 IP 限流，所有访问者共用一份额度
pub async fn limit_amp_clients(State(state): State<Arc<AppState>>, request: Request, next: Next) -> Response<Body> {
    apply(&state.amp_client_limit, request, next).await
}

fn busy_response(note: String) -> Response<Body> {
    let body = json!({ "code": 1, "msg": "Server busy; too many queued requests from this IP" });
    let response = Response::builder()
        .status(StatusCode::SERVICE_UNAVAILABLE)
        .header(CONTENT_TYPE, "application/json; charset=utf-8")
        .header(RETRY_AFTER, 5)
        .body(Body::from(body.to_string()))
        .expect("static response parts are valid");
    crate::log::note(response, note)
}

async fn apply(limit: &ClientLimit, request: Request, next: Next) -> Response<Body> {
    if !limit.enabled() {
        return next.run(request).await;
    }
    let peer = request.extensions().get::<ConnectInfo<SocketAddr>>().map(|info| info.0);
    if limit.is_direct_loopback(request.headers(), peer) {
        return next.run(request).await;
    }
    // 识别不出客户端时（没有对端地址，如测试中直接调用 router）不限
    let Some(ip) = limit.client_ip(request.headers(), peer) else {
        return next.run(request).await;
    };
    match limit.check_with_stamp(ip) {
        Ok(stamp) => {
            let reservation = RateReservation { limit, ip, stamp };
            let slots = match limit.slots(ip) {
                Ok(Some(slots)) => slots,
                Ok(None) => {
                    reservation.commit();
                    return next.run(request).await;
                }
                Err(()) => return busy_response(format!("client {ip} slot table full")),
            };
            // 处理函数返回前已读完上游响应，名额占到这里为止；排队超时返回 503 防连接堆积 DoS，
            // 同时通过 reservation Drop 自动回滚刚扣掉的速率配额
            let queued = Instant::now();
            let _permit = match tokio::time::timeout(limit.queue_timeout, slots.acquire_owned()).await {
                Ok(Ok(permit)) => permit,
                Ok(Err(_)) | Err(_) => return busy_response(format!("client {ip} queue timeout")),
            };
            reservation.commit();
            let waited = queued.elapsed();
            let mut response = next.run(request).await;
            if waited >= QUEUED_MIN {
                let queued = format!("QUEUED {} by client concurrency", crate::log::format_elapsed(waited));
                let note = match response.extensions_mut().remove::<crate::log::LogNote>() {
                    Some(crate::log::LogNote(note)) if !note.is_empty() => format!("{note} · {queued}"),
                    _ => queued,
                };
                response = crate::log::note(response, note);
            }
            response
        }
        Err(wait) => {
            let retry_after = wait.as_secs_f64().ceil().max(1.0) as u64;
            let body = json!({ "code": 1, "msg": format!("Too many requests from this IP; retry in {retry_after} s") });
            let response = Response::builder()
                .status(StatusCode::TOO_MANY_REQUESTS)
                .header(CONTENT_TYPE, "application/json; charset=utf-8")
                .header(RETRY_AFTER, retry_after)
                .body(Body::from(body.to_string()))
                .expect("static response parts are valid");
            crate::log::note(response, format!("client {ip} over {}/min", limit.per_minute))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn test_sliding_window_per_ip() {
        let limit = ClientLimit::new(3, 0, None, true);
        let (a, b): (IpAddr, IpAddr) = ("203.0.113.1".parse().unwrap(), "203.0.113.2".parse().unwrap());
        for _ in 0..3 {
            limit.check(a).unwrap();
            tokio::time::advance(Duration::from_secs(10)).await;
        }
        // 第一个请求在 0 s，30 s 时还要等 30 s；被拒绝的请求不计入
        assert_eq!(limit.check(a), Err(Duration::from_secs(30)));
        assert_eq!(limit.check(a), Err(Duration::from_secs(30)));
        limit.check(b).unwrap();

        tokio::time::advance(Duration::from_secs(30)).await;
        limit.check(a).unwrap();
        assert_eq!(limit.check(a), Err(Duration::from_secs(10)));

        // 窗口全部过期的 IP 在清理时移除
        tokio::time::advance(Duration::from_secs(120)).await;
        limit.check(b).unwrap();
        assert_eq!(limit.inner.lock().unwrap().sent.len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn test_slots_per_ip_and_sweep() {
        let limit = ClientLimit::new(0, 2, None, true);
        let (a, b): (IpAddr, IpAddr) = ("203.0.113.1".parse().unwrap(), "203.0.113.2".parse().unwrap());
        assert!(limit.check(a).is_ok(), "--client-rate 0 never rejects");
        let held = limit.slots(a).unwrap().unwrap().acquire_owned().await.unwrap();
        assert!(Arc::ptr_eq(&limit.slots(a).unwrap().unwrap(), &limit.slots(a).unwrap().unwrap()), "one semaphore per IP");
        assert_eq!(limit.slots(a).unwrap().unwrap().available_permits(), 1);
        assert_eq!(limit.slots(b).unwrap().unwrap().available_permits(), 2);

        // 清理时只保留仍有名额被占用的 IP
        tokio::time::advance(WINDOW).await;
        drop(limit.slots(a));
        assert_eq!(limit.inner.lock().unwrap().slots.keys().collect::<Vec<_>>(), [&a]);
        drop(held);
        tokio::time::advance(WINDOW).await;
        drop(limit.slots(b));
        assert_eq!(limit.inner.lock().unwrap().slots.keys().collect::<Vec<_>>(), [&b], "a swept, b just added");
        assert!(ClientLimit::new(5, 0, None, true).slots(a).unwrap().is_none());
    }

    #[test]
    fn test_ipv6_slash64_bucketing_and_mapped_v4() {
        let limit = ClientLimit::new(2, 0, Some("x-forwarded-for"), true);
        let v6_a: IpAddr = "2001:db8:1:2::1".parse().unwrap();
        let v6_b: IpAddr = "2001:db8:1:2::ffff".parse().unwrap();
        let v6_other: IpAddr = "2001:db8:1:3::1".parse().unwrap();
        limit.check(v6_a).unwrap();
        limit.check(v6_b).unwrap();
        assert!(limit.check(v6_b).is_err(), "same /64 prefix must share one bucket");
        assert!(limit.check(v6_other).is_ok(), "different /64 prefix gets its own bucket");

        // 双栈 IPv4-mapped IPv6 ::ffff:127.0.0.1 必须被识别为 loopback
        let mapped_loopback: SocketAddr = "[::ffff:127.0.0.1]:5000".parse().unwrap();
        assert!(limit.is_direct_loopback(&HeaderMap::new(), Some(mapped_loopback)));
        let mut h = HeaderMap::new();
        h.insert("x-forwarded-for", "198.51.100.77".parse().unwrap());
        assert!(!limit.is_direct_loopback(&h, Some(mapped_loopback)));
        assert_eq!(limit.client_ip(&h, Some(mapped_loopback)), "198.51.100.77".parse().ok());
    }

    #[test]
    fn test_xff_no_leftward_backtrack_on_obs_text_or_invalid_rightmost() {
        use axum::http::HeaderValue;
        let loopback: SocketAddr = "127.0.0.1:5000".parse().unwrap();
        let xff = ClientLimit::new(1, 0, Some("x-forwarded-for"), true);

        // 1. 多条 XFF，末条前段含非 ASCII obs-text + 末段真实 IP -> 必须只解析末段真实 IP，绝不回溯到前一条伪造 IP
        let mut h1 = HeaderMap::new();
        h1.append("x-forwarded-for", HeaderValue::from_static("10.0.0.1"));
        h1.append("x-forwarded-for", HeaderValue::from_bytes(b"\x80, 203.0.113.5").unwrap());
        assert_eq!(xff.client_ip(&h1, Some(loopback)), "203.0.113.5".parse().ok());

        // 2. 末段不可解析（如 unknown）-> 必须直接回退到 peer (127.0.0.1)，绝不向左回溯采信 10.0.0.1
        let mut h2 = HeaderMap::new();
        h2.append("x-forwarded-for", HeaderValue::from_static("10.0.0.1, unknown"));
        assert_eq!(xff.client_ip(&h2, Some(loopback)), Some(loopback.ip()));
    }

    #[test]
    fn test_client_ip_rightmost_and_spoofing() {
        let loopback: SocketAddr = "127.0.0.1:5000".parse().unwrap();
        let loopback_v6: SocketAddr = "[::1]:5000".parse().unwrap();
        let external: SocketAddr = "203.0.113.50:5000".parse().unwrap();

        let mut headers = HeaderMap::new();
        headers.insert("cf-connecting-ip", "198.51.100.7".parse().unwrap());
        headers.insert("x-forwarded-for", "127.0.0.1, 1.2.3.4, 198.51.100.8".parse().unwrap());

        // 没有配置请求头时不信任请求头
        assert_eq!(ClientLimit::new(1, 0, None, true).client_ip(&headers, Some(loopback)), Some(loopback.ip()));

        // 可信本地反代（loopback peer）：单值头正常解析
        let cf = ClientLimit::new(1, 0, Some("cf-connecting-ip"), true);
        assert_eq!(cf.client_ip(&headers, Some(loopback)), "198.51.100.7".parse().ok());
        assert_eq!(cf.client_ip(&headers, Some(loopback_v6)), "198.51.100.7".parse().ok());

        // 可信本地反代（loopback peer）：XFF 取最右边合法 IP，客户端伪造在左侧的 127.0.0.1 / 1.2.3.4 无效
        let xff = ClientLimit::new(1, 0, Some("x-forwarded-for"), true);
        assert_eq!(xff.client_ip(&headers, Some(loopback)), "198.51.100.8".parse().ok());

        // 多条同名 XFF 头时同样取最右侧合法 IP
        let mut multi_xff = HeaderMap::new();
        multi_xff.append("x-forwarded-for", "127.0.0.1".parse().unwrap());
        multi_xff.append("x-forwarded-for", "198.51.100.9".parse().unwrap());
        assert_eq!(xff.client_ip(&multi_xff, Some(loopback)), "198.51.100.9".parse().ok());

        // 非环回对端直连：绝不信任任何转发头，一律使用 TCP 对端地址防伪造
        assert_eq!(cf.client_ip(&headers, Some(external)), Some(external.ip()));
        assert_eq!(xff.client_ip(&headers, Some(external)), Some(external.ip()));

        // 请求头缺失或不是 IP 时退回对端地址；无对端地址时返回 None
        assert_eq!(cf.client_ip(&HeaderMap::new(), Some(loopback)), Some(loopback.ip()));
        headers.insert("cf-connecting-ip", "not-an-ip".parse().unwrap());
        assert_eq!(cf.client_ip(&headers, Some(loopback)), Some(loopback.ip()));
        assert_eq!(cf.client_ip(&headers, None), None);
    }

    #[test]
    fn test_direct_loopback_exemption_and_forged_headers() {
        let loopback: SocketAddr = "127.0.0.1:5000".parse().unwrap();
        let loopback_v6: SocketAddr = "[::1]:5000".parse().unwrap();
        let external: SocketAddr = "203.0.113.50:5000".parse().unwrap();
        let empty = HeaderMap::new();

        let limit = ClientLimit::new(10, 2, Some("x-custom-client-ip"), true);
        // 纯本机直连（无代理头）豁免
        assert!(limit.is_direct_loopback(&empty, Some(loopback)));
        assert!(limit.is_direct_loopback(&empty, Some(loopback_v6)));

        // 非环回对端或无对端不豁免
        assert!(!limit.is_direct_loopback(&empty, Some(external)));
        assert!(!limit.is_direct_loopback(&empty, None));

        // 关闭 exempt_loopback 时本机直连也不豁免
        let strict = ClientLimit::new(10, 2, Some("x-forwarded-for"), false);
        assert!(!strict.is_direct_loopback(&empty, Some(loopback)));

        // 存在任一代理头（含伪造的 X-Forwarded-For: 127.0.0.1 或自定义 header）一律拒绝豁免
        for (name, value) in [
            ("x-forwarded-for", "127.0.0.1"),
            ("x-forwarded-for", "127.0.0.1, 198.51.100.1"),
            ("x-real-ip", "127.0.0.1"),
            ("cf-connecting-ip", "127.0.0.1"),
            ("forwarded", "for=127.0.0.1"),
            ("x-custom-client-ip", "127.0.0.1"),
        ] {
            let mut headers = HeaderMap::new();
            headers.insert(HeaderName::from_bytes(name.as_bytes()).unwrap(), value.parse().unwrap());
            assert!(!limit.is_direct_loopback(&headers, Some(loopback)), "header {name}: {value} must disable loopback exemption");
        }
    }

    #[test]
    fn test_parse_ip_header() {
        assert_eq!(parse_ip_header(" ").unwrap(), None);
        assert_eq!(parse_ip_header("CF-Connecting-IP").unwrap().as_deref(), Some("cf-connecting-ip"));
        assert!(parse_ip_header("bad header").is_err());
    }

    #[tokio::test]
    async fn test_queue_timeout_refunds_rate_quota() {
        use axum::routing::get;
        use axum::Router;

        let mut limit = ClientLimit::new(2, 1, Some("x-real-ip"), true);
        limit.queue_timeout = Duration::from_millis(60);
        let limit = Arc::new(limit);

        let gate = Arc::new(tokio::sync::Notify::new());
        let g = gate.clone();
        let lim = limit.clone();
        let app = Router::new()
            .route(
                "/slow",
                get(move || {
                    let g = g.clone();
                    async move {
                        g.notified().await;
                        "ok"
                    }
                }),
            )
            .route("/fast", get(|| async { "ok" }))
            .route_layer(axum::middleware::from_fn(move |req, next| {
                let lim = lim.clone();
                async move { apply(&lim, req, next).await }
            }));

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>())
                .await
                .unwrap();
        });

        let client = reqwest::Client::new();
        let ip = "198.51.100.55";

        // 1. 第一个慢请求占住唯一并发名额（消耗 1/2 速率配额）
        let slow_fut = tokio::spawn({
            let client = client.clone();
            async move {
                client
                    .get(format!("http://{addr}/slow"))
                    .header("x-real-ip", ip)
                    .send()
                    .await
                    .unwrap()
                    .status()
            }
        });
        tokio::time::sleep(Duration::from_millis(20)).await;

        // 2. 第二个请求排队等待并发槽位超时返回 503，刚扣掉的速率计数必须回滚
        let busy = client
            .get(format!("http://{addr}/fast"))
            .header("x-real-ip", ip)
            .send()
            .await
            .unwrap();
        assert_eq!(busy.status(), StatusCode::SERVICE_UNAVAILABLE);

        // 3. 放行第一个慢请求
        gate.notify_one();
        assert_eq!(slow_fut.await.unwrap(), StatusCode::OK);

        // 4. 速率配额仅消耗了 1/2，因此下一次请求必须放行（200），再下一次才触达 429
        let ok = client
            .get(format!("http://{addr}/fast"))
            .header("x-real-ip", ip)
            .send()
            .await
            .unwrap();
        assert_eq!(ok.status(), StatusCode::OK, "503 queue timeout must have refunded the rate quota");

        let limited = client
            .get(format!("http://{addr}/fast"))
            .header("x-real-ip", ip)
            .send()
            .await
            .unwrap();
        assert_eq!(limited.status(), StatusCode::TOO_MANY_REQUESTS);
        server.abort();
    }
}
