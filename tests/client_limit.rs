//! --client-rate / --client-concurrency / --amp-client-rate / --client-ip-header / loopback exemption:
//! relayed wrapper-lite and amp-api proxy requests are limited per client IP, /status is not counted,
//! requests over the limit never reach wrapper-lite, direct loopback internal services (am-cloud/am-tgbot)
//! are exempt while forged proxy headers (e.g. X-Forwarded-For: 127.0.0.1) are still blocked.

use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use am_hook::state::{AppState, Config};
use axum::routing::get;
use axum::Router;

const MOCK_MASTER_M3U8: &str = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=256000,CODECS=\"mp4a.40.2\"\naudio.m3u8\n";

fn config(wrapper_url: String, ip_header: Option<&str>) -> Config {
    Config {
        wrapper_url,
        hook: false,
        cache_ttl: Duration::from_secs(60),
        prefetch: 1,
        template_timeout: Duration::from_secs(1),
        amp_keepalive: Duration::ZERO,
        amp_cache_mb: 0,
        wrapper_rate: 0,
        wrapper_concurrency: 0,
        wrapper_auth: None,
        client_rate: 2,
        client_concurrency: 0,
        amp_client_rate: 0,
        amp_client_concurrency: 0,
        client_ip_header: ip_header.map(str::to_owned),
        exempt_loopback: true,
    }
}

/// 与 main.rs 相同，带上对端地址
async fn serve_app(state: AppState) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let app = am_hook::router(Arc::new(state)).into_make_service_with_connect_info::<SocketAddr>();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    url
}

/// 假的 wrapper-lite：记录对 API（`/m3u8`、`/status` 等）的调用次数，并提供同源 `/master.m3u8` 供 `master_handler` 解析
async fn fake_wrapper(calls: Arc<AtomicUsize>) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let master_url = format!("http://{addr}/master.m3u8");
    let app = Router::new()
        .route("/master.m3u8", get(|| async { MOCK_MASTER_M3U8 }))
        .fallback(move || {
            let master_url = master_url.clone();
            calls.fetch_add(1, Ordering::SeqCst);
            async move {
                format!(
                    r#"{{"code":0,"data":{{"m3u8":"{master_url}","regions":["us"]}},"msg":"SUCCESS"}}"#
                )
            }
        });
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    format!("http://{addr}")
}

#[tokio::test]
async fn relayed_requests_are_limited_per_client_ip() {
    let calls = Arc::new(AtomicUsize::new(0));
    let app = serve_app(AppState::with_config(config(fake_wrapper(calls.clone()).await, Some("x-real-ip")), 16)).await;
    let client = reqwest::Client::new();
    let song = |ip: &str| client.get(format!("{app}/parse/song/1440833098")).header("x-real-ip", ip).send();

    assert_eq!(song("198.51.100.1").await.unwrap().status(), 200);
    assert_eq!(song("198.51.100.1").await.unwrap().status(), 200);
    let limited = song("198.51.100.1").await.unwrap();
    assert_eq!(limited.status(), 429);
    let retry_after: u64 = limited.headers()["retry-after"].to_str().unwrap().parse().unwrap();
    assert!((59..=60).contains(&retry_after), "{retry_after}");
    let body: serde_json::Value = limited.json().await.unwrap();
    assert_eq!(body["code"], 1);
    assert!(body["msg"].as_str().unwrap_or_default().starts_with("Too many requests from this IP; retry in"));
    assert_eq!(calls.load(Ordering::SeqCst), 2, "the limited request did not reach wrapper-lite");

    // 其他 IP 不受影响；/status 不计入
    assert_eq!(song("198.51.100.2").await.unwrap().status(), 200);
    for _ in 0..3 {
        let status = client.get(format!("{app}/status")).header("x-real-ip", "198.51.100.1").send().await.unwrap();
        assert_eq!(status.status(), 200);
    }
}

/// /status 不计入按 IP 限流，改由共用缓存挡住：多少客户端、刷得多快都只请求一次 wrapper-lite
#[tokio::test]
async fn status_is_shared_across_clients() {
    let calls = Arc::new(AtomicUsize::new(0));
    let app = serve_app(AppState::with_config(config(fake_wrapper(calls.clone()).await, Some("x-real-ip")), 16)).await;
    let client = reqwest::Client::new();
    let status = |i: usize| client.get(format!("{app}/status")).header("x-real-ip", format!("198.51.100.{i}")).send();

    let burst = futures::future::join_all((0..30).map(status)).await;
    for _ in 0..5 {
        assert_eq!(status(99).await.unwrap().status(), 200);
    }
    for response in burst {
        let body: serde_json::Value = response.unwrap().json().await.unwrap();
        assert_eq!(body["regions"], serde_json::json!(["us"]));
    }
    assert_eq!(calls.load(Ordering::SeqCst), 1, "one wrapper-lite /status for all clients");
}

/// --client-concurrency：同一 IP 超出的请求排队（不返回错误），其他 IP 不受影响
#[tokio::test]
async fn client_concurrency_queues_per_ip() {
    let active = Arc::new(AtomicUsize::new(0));
    let peak = Arc::new(AtomicUsize::new(0));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let wrapper_url = format!("http://{addr}");
    let master_url = format!("http://{addr}/master.m3u8");
    let (a, p) = (active.clone(), peak.clone());
    let wrapper = Router::new()
        .route("/master.m3u8", get(|| async { MOCK_MASTER_M3U8 }))
        .fallback(move || {
            let (active, peak, master_url) = (a.clone(), p.clone(), master_url.clone());
            async move {
                peak.fetch_max(active.fetch_add(1, Ordering::SeqCst) + 1, Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(200)).await;
                active.fetch_sub(1, Ordering::SeqCst);
                format!(r#"{{"code":0,"data":{{"m3u8":"{master_url}"}},"msg":"SUCCESS"}}"#)
            }
        });
    tokio::spawn(async move { axum::serve(listener, wrapper).await.unwrap() });

    let mut config = config(wrapper_url, Some("x-real-ip"));
    config.client_rate = 0;
    config.client_concurrency = 1;
    let app = serve_app(AppState::with_config(config, 16)).await;
    let client = reqwest::Client::new();
    let song = |ip: &'static str| client.get(format!("{app}/parse/song/1440833098")).header("x-real-ip", ip).send();

    // 同一 IP 的 3 个请求依次处理
    let start = std::time::Instant::now();
    let same = futures::future::join_all([song("198.51.100.1"), song("198.51.100.1"), song("198.51.100.1")]).await;
    assert!(same.iter().all(|r| r.as_ref().unwrap().status() == 200), "queued, not rejected");
    assert!(start.elapsed() >= Duration::from_millis(600));
    assert_eq!(peak.swap(0, Ordering::SeqCst), 1);

    // 不同 IP 同时处理
    let start = std::time::Instant::now();
    let different = futures::future::join_all([song("198.51.100.1"), song("198.51.100.2"), song("198.51.100.3")]).await;
    assert!(different.iter().all(|r| r.as_ref().unwrap().status() == 200));
    assert!(start.elapsed() < Duration::from_millis(500));
    assert_eq!(peak.load(Ordering::SeqCst), 3);
}

/// --amp-client-rate：amp-api 代理另有一套按 IP 的限额，与 wrapper-lite 的互不影响。
/// 非法的 catalog 路径在本地即返回 400（不请求 Apple），用来精确计数
#[tokio::test]
async fn amp_proxy_is_limited_per_client_ip() {
    let calls = Arc::new(AtomicUsize::new(0));
    let mut config = config(fake_wrapper(calls).await, Some("x-real-ip"));
    config.amp_client_rate = 2;
    let app = serve_app(AppState::with_config(config, 16)).await;
    let client = reqwest::Client::new();
    let amp = |ip: &str| client.get(format!("{app}/amp/v1/catalog/bad!path")).header("x-real-ip", ip).send();

    assert_eq!(amp("198.51.100.1").await.unwrap().status(), 400);
    assert_eq!(amp("198.51.100.1").await.unwrap().status(), 400);
    let limited = amp("198.51.100.1").await.unwrap();
    assert_eq!(limited.status(), 429);
    assert!(limited.headers().contains_key("retry-after"));
    assert_eq!(amp("198.51.100.2").await.unwrap().status(), 400, "other IPs unaffected");
    // wrapper-lite 的限额独立计算
    let song = client.get(format!("{app}/parse/song/1440833098")).header("x-real-ip", "198.51.100.1").send().await.unwrap();
    assert_eq!(song.status(), 200);
}

#[tokio::test]
async fn without_ip_header_the_peer_address_is_used() {
    let calls = Arc::new(AtomicUsize::new(0));
    let app = serve_app(AppState::with_config(config(fake_wrapper(calls.clone()).await, None), 16)).await;
    let client = reqwest::Client::new();
    // 没有配置 --client-ip-header 时，带代理头的请求不会享受本机直连豁免，且无法通过伪造请求头绕过限制
    for (ip, expected) in [("198.51.100.1", 200), ("198.51.100.2", 200), ("198.51.100.3", 429)] {
        let response = client.get(format!("{app}/parse/song/1440833098")).header("x-real-ip", ip).send().await.unwrap();
        assert_eq!(response.status(), expected, "{ip}");
    }

    // 显式关闭 exempt_loopback 时，即使不带任何代理头也按 TCP 对端地址限流
    let mut strict = config(fake_wrapper(calls).await, None);
    strict.exempt_loopback = false;
    let strict_app = serve_app(AppState::with_config(strict, 16)).await;
    for expected in [200, 200, 429] {
        let response = client.get(format!("{strict_app}/parse/song/1440833098")).send().await.unwrap();
        assert_eq!(response.status(), expected);
    }
}

/// 纯本机直连（无任何代理转发头）为内部服务（am-cloud / am-tgbot）豁免限流，
/// 而经 Caddy 转发并伪造 `X-Forwarded-For: 127.0.0.1` 的请求仍被识别并按最右端真实 IP 拦截返回 429
#[tokio::test]
async fn direct_loopback_is_exempt_for_internal_services() {
    let calls = Arc::new(AtomicUsize::new(0));
    let mut cfg = config(fake_wrapper(calls.clone()).await, Some("x-forwarded-for"));
    cfg.client_rate = 2;
    cfg.amp_client_rate = 2;
    cfg.exempt_loopback = true;
    let app = serve_app(AppState::with_config(cfg, 16)).await;
    let client = reqwest::Client::new();

    // 1. 本机内部服务（am-cloud / am-tgbot）直连 127.0.0.1 且不带任何代理头：全部豁免
    for _ in 0..5 {
        let song = client.get(format!("{app}/parse/song/1440833098")).send().await.unwrap();
        assert_eq!(song.status(), 200, "direct loopback wrapper relay must be exempt");
        let amp = client.get(format!("{app}/amp/v1/catalog/bad!path")).send().await.unwrap();
        assert_eq!(amp.status(), 400, "direct loopback amp proxy must be exempt");
    }

    // 2. 伪造 X-Forwarded-For: 127.0.0.1：因存在代理转发头不再豁免，第 3 次被 429 拦截
    for expected in [200, 200, 429] {
        let resp = client
            .get(format!("{app}/parse/song/1440833098"))
            .header("x-forwarded-for", "127.0.0.1")
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), expected, "forged X-Forwarded-For: 127.0.0.1 must be rate limited");
    }

    // 3. 客户端伪造左侧 127.0.0.1，Caddy 在右侧追加真实公网 IP：取最右端 198.51.100.42 独立计数，
    //    更换左侧伪造前缀（10.0.0.99）依然命中 198.51.100.42 返回 429
    for (xff, expected) in [
        ("127.0.0.1, 198.51.100.42", 200),
        ("127.0.0.1, 198.51.100.42", 200),
        ("10.0.0.99, 198.51.100.42", 429),
    ] {
        let resp = client
            .get(format!("{app}/parse/song/1440833098"))
            .header("x-forwarded-for", xff)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), expected, "rightmost XFF IP must be enforced ({xff})");
    }

    // 4. 伪造 X-Forwarded-For: 127.0.0.1 打 /amp/* 同样会被 amp_client_limit 拦截（不豁免）
    for expected in [400, 400, 429] {
        let resp = client
            .get(format!("{app}/amp/v1/catalog/bad!path"))
            .header("x-forwarded-for", "127.0.0.1")
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), expected, "forged XFF on /amp/* must be rate limited");
    }
}
