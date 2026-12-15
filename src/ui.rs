use std::sync::Arc;

use axum::body::Body;
use axum::extract::State;
use axum::http::header::CONTENT_TYPE;
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use futures::StreamExt;
use serde::Deserialize;
use serde_json::json;
use crate::log;
use crate::m3u8::{parse_master_variants, parse_song_link};
use crate::state::AppState;
use crate::wrapper::Lyrics;

/// 站内页面（首页、新发现与歌曲 / MV / 专辑 / 歌单 / 艺人页、编辑页）。与 music.apple.com 相同，整站是单页应用：
/// 所有页面地址都返回 app.html，页面视图（/assets/views/）由前端路由（app.mjs）切换，
/// 播放条与歌词界面常驻，站内跳转时播放不中断。目录数据由前端经 `/amp` 代理获取。
pub async fn app_handler(headers: HeaderMap) -> Response<Body> {
    static_response(&headers, "text/html; charset=utf-8", include_bytes!("ui/app.html"))
}

/// 前端路由
pub async fn app_js_handler(headers: HeaderMap) -> Response<Body> {
    static_response(&headers, "text/javascript; charset=utf-8", include_bytes!("ui/app.mjs"))
}

/// 主地区与曲库语言的选择面板
pub async fn settings_js_handler(headers: HeaderMap) -> Response<Body> {
    static_response(&headers, "text/javascript; charset=utf-8", include_bytes!("ui/settings.mjs"))
}

/// 资料库与歌单的存储（浏览器 IndexedDB，服务端不保存任何资料库数据）
pub async fn library_js_handler(headers: HeaderMap) -> Response<Body> {
    static_response(&headers, "text/javascript; charset=utf-8", include_bytes!("ui/library.mjs"))
}

/// 页面视图（src/ui/views/）：`<name>.html` 为页面内容，`<name>.mjs` 为页面脚本（导出 mount，见 app.mjs）
pub async fn view_asset_handler(
    headers: HeaderMap,
    axum::extract::Path(file): axum::extract::Path<String>,
) -> Response<Body> {
    const JS: &str = "text/javascript; charset=utf-8";
    const HTML: &str = "text/html; charset=utf-8";
    let (content_type, body): (&'static str, &'static [u8]) = match file.as_str() {
        "home.html" => (HTML, include_bytes!("ui/views/home.html")),
        "home.mjs" => (JS, include_bytes!("ui/views/home.mjs")),
        "song.html" => (HTML, include_bytes!("ui/views/song.html")),
        "song.mjs" => (JS, include_bytes!("ui/views/song.mjs")),
        "mv.html" => (HTML, include_bytes!("ui/views/mv.html")),
        "mv.mjs" => (JS, include_bytes!("ui/views/mv.mjs")),
        "album.html" => (HTML, include_bytes!("ui/views/album.html")),
        "album.mjs" => (JS, include_bytes!("ui/views/album.mjs")),
        "playlist.html" => (HTML, include_bytes!("ui/views/playlist.html")),
        "playlist.mjs" => (JS, include_bytes!("ui/views/playlist.mjs")),
        "artist.html" => (HTML, include_bytes!("ui/views/artist.html")),
        "artist.mjs" => (JS, include_bytes!("ui/views/artist.mjs")),
        // 编辑页：新发现、room、multi-room、grouping 与 curator 共用（与官网一样由 editorial-elements 区块组成）
        "browse.html" => (HTML, include_bytes!("ui/views/browse.html")),
        "browse.mjs" => (JS, include_bytes!("ui/views/browse.mjs")),
        "browse.css" => ("text/css; charset=utf-8", include_bytes!("ui/views/browse.css")),
        // 各页面共用的条目操作（封面悬停按钮、「更多」菜单）
        "actions.mjs" => (JS, include_bytes!("ui/views/actions.mjs")),
        // 专辑页与歌单页共用的头部（主题色、动态封面）
        "detail-header.mjs" => (JS, include_bytes!("ui/views/detail-header.mjs")),
        // 资料库（最近添加、艺人、专辑、歌曲、音乐视频、全部歌单）与本地歌单页
        "library.html" => (HTML, include_bytes!("ui/views/library.html")),
        "library.mjs" => (JS, include_bytes!("ui/views/library.mjs")),
        "library.css" => ("text/css; charset=utf-8", include_bytes!("ui/views/library.css")),
        "library-playlist.html" => (HTML, include_bytes!("ui/views/library-playlist.html")),
        "library-playlist.mjs" => (JS, include_bytes!("ui/views/library-playlist.mjs")),
        // 资料库的对话框、歌单封面拼图、导入与导出（导航与各页面共用）
        "library-ui.mjs" => (JS, include_bytes!("ui/views/library-ui.mjs")),
        // 本机（浏览器端）下载共享逻辑：解密 + m4a 标签/封面/歌词注入（四个视图共用）
        "local-download.mjs" => (JS, include_bytes!("ui/views/local-download.mjs")),
        // 专辑页区域可用性检测对话框
        "region-check-dialog.mjs" => (JS, include_bytes!("ui/views/region-check-dialog.mjs")),
        _ => return json_response(StatusCode::NOT_FOUND, json!({ "code": 1, "msg": "Not found" })),
    };
    static_response(&headers, content_type, body)
}

/// 专辑动态封面播放（editorialVideo 的 HLS，MSE 播放）
pub async fn motion_art_handler(headers: HeaderMap) -> Response<Body> {
    static_response(&headers, "text/javascript; charset=utf-8", include_bytes!("ui/motion-art.mjs"))
}

pub async fn mv_asset_handler(
    headers: HeaderMap,
    axum::extract::Path(file): axum::extract::Path<String>,
) -> Response<Body> {
    let (mime, body): (&str, &[u8]) = match file.as_str() {
        "hls.mjs" => ("text/javascript", include_bytes!("ui/mv-hls.mjs")),
        "engine.mjs" => ("text/javascript", include_bytes!("ui/mv-engine.mjs")),
        "captions.mjs" => ("text/javascript", include_bytes!("ui/mv-captions.mjs")),
        "cea608.mjs" => ("text/javascript", include_bytes!("ui/mv-cea608.mjs")),
        "style.css" => ("text/css", include_bytes!("ui/mv.css")),
        _ => return bad_request("Unknown MV asset"),
    };
    static_response(&headers, mime, body)
}

/// Relay the original wrapper-lite webplayback response.
pub async fn mv_webplayback_handler(
    State(state): State<Arc<AppState>>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Response<Body> {
    if id.is_empty() || id.len() > 20 || !id.bytes().all(|b| b.is_ascii_digit()) {
        return bad_request("Invalid adamId");
    }
    mv_forward(&state, state.wrapper.get("/webplayback").query(&[("adamId", id)])).await
}

/// Fetch the MV master on the server so its User-Agent is not controlled by the browser.
pub async fn mv_master_handler(
    State(state): State<Arc<AppState>>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Response<Body> {
    let response = mv_webplayback_handler(State(state.clone()), axum::extract::Path(id)).await;
    if !response.status().is_success() {
        return response;
    }
    let payload = match axum::body::to_bytes(response.into_body(), 1024 * 1024).await {
        Ok(body) => serde_json::from_slice::<serde_json::Value>(&body).ok(),
        Err(_) => None,
    };
    let Some(payload) = payload else {
        return gateway_error("Invalid wrapper-lite response");
    };
    if payload.get("code").and_then(serde_json::Value::as_i64) != Some(0) {
        let msg = payload.get("msg").and_then(serde_json::Value::as_str).unwrap_or("wrapper-lite returned an error").to_owned();
        return log::note(json_response(StatusCode::BAD_GATEWAY, payload), msg);
    }
    let Some(master_url) = payload.pointer("/data/m3u8").and_then(serde_json::Value::as_str).filter(|url| !url.is_empty()) else {
        return gateway_error("Missing MV master URL");
    };
    let Ok(parsed_url) = reqwest::Url::parse(master_url) else {
        return gateway_error("Invalid MV master URL");
    };
    let client = if crate::state::is_apple_https(&parsed_url) {
        &state.apple_client
    } else if same_origin_as_wrapper(&parsed_url, &state.config.wrapper_url) {
        &state.http_client
    } else {
        return log::note(gateway_error("Invalid MV master URL"), "MV master URL outside apple.com".to_string());
    };
    fetch_mv_master(client, master_url).await
}

fn same_origin_as_wrapper(url: &reqwest::Url, wrapper_url: &str) -> bool {
    reqwest::Url::parse(wrapper_url).ok().is_some_and(|w| {
        url.scheme() == w.scheme() && url.host_str() == w.host_str() && url.port_or_known_default() == w.port_or_known_default()
    })
}

async fn fetch_mv_master(client: &reqwest::Client, master_url: &str) -> Response<Body> {
    let response = client.get(master_url)
        .header(axum::http::header::USER_AGENT, "AM")
        .timeout(std::time::Duration::from_secs(15))
        .send().await.and_then(reqwest::Response::error_for_status);
    let response = match response {
        // 重定向策略遇到非 apple.com 目标会停下并原样返回 3xx，按失败处理
        Ok(response) if response.status().is_redirection() => {
            let response = gateway_error("Failed to fetch MV master playlist");
            return log::note(response, "MV master redirected outside apple.com".to_string());
        }
        Ok(response) => response,
        Err(error) => {
            let response = gateway_error("Failed to fetch MV master playlist");
            return log::note(response, format!("Failed to fetch MV master playlist: {error}"));
        }
    };
    // Resolve relative track URLs against the final CDN URL after any redirects.
    let master_url = response.url().to_string();
    let master_body = match read_text_limited(response, "MV master playlist").await {
        Ok(body) => body,
        Err(_) => return gateway_error("Failed to read MV master playlist"),
    };
    let mut response = json_response(StatusCode::OK, json!({
        "code": 0, "data": { "masterUrl": master_url, "masterBody": master_body }
    }));
    response.headers_mut().insert(axum::http::header::CACHE_CONTROL, "no-store".parse().unwrap());
    response
}

#[derive(Deserialize, serde::Serialize)]
pub struct MvLicenseRequest {
    #[serde(rename = "adamId")]
    adam_id: String,
    challenge: String,
    uri: String,
    #[serde(rename = "drm-type")]
    drm_type: String,
}

pub async fn mv_license_handler(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<MvLicenseRequest>,
) -> Response<Body> {
    if body.adam_id.is_empty()
        || body.adam_id.len() > 20
        || !body.adam_id.bytes().all(|b| b.is_ascii_digit())
        || body.drm_type != "pr"
        || body.challenge.is_empty()
        || body.challenge.len() > 256 * 1024
        || !body.uri.starts_with("data:")
        || body.uri.len() > 64 * 1024
    {
        return bad_request("Invalid PlayReady license request");
    }
    mv_forward(&state, state.wrapper.post("/license").json(&body)).await
}

async fn mv_forward(state: &AppState, request: reqwest::RequestBuilder) -> Response<Body> {
    match state.wrapper.send(request.timeout(std::time::Duration::from_secs(15))).await {
        Ok(reply) => with_retry_after(
            Response::builder()
                .status(reply.status)
                .header(CONTENT_TYPE, "application/json")
                .header(axum::http::header::CACHE_CONTROL, "no-store")
                .body(Body::from(reply.body))
                .unwrap_or_else(|error| internal_error(&format!("failed to build response: {error}"))),
            reply.retry_after,
        ),
        Err(error) => log::note(gateway_error("wrapper-lite request failed"), format!("wrapper-lite request failed: {error}")),
    }
}

pub async fn css_handler(headers: HeaderMap) -> Response<Body> {
    static_response(&headers, "text/css; charset=utf-8", include_bytes!("ui/app.css"))
}

pub async fn player_js_handler(headers: HeaderMap) -> Response<Body> {
    static_response(&headers, "text/javascript; charset=utf-8", include_bytes!("ui/player.js"))
}

pub async fn i18n_js_handler(headers: HeaderMap) -> Response<Body> {
    static_response(&headers, "text/javascript; charset=utf-8", include_bytes!("ui/i18n.js"))
}

pub async fn decrypt_js_handler(headers: HeaderMap) -> Response<Body> {
    static_response(&headers, "text/javascript; charset=utf-8", include_bytes!("ui/decrypt.js"))
}

pub async fn worker_js_handler(headers: HeaderMap) -> Response<Body> {
    static_response(&headers, "text/javascript; charset=utf-8", include_bytes!("ui/hook-worker.js"))
}

pub async fn flac_worker_handler(headers: HeaderMap) -> Response<Body> {
    static_response(&headers, "text/javascript; charset=utf-8", include_bytes!("ui/flac-transcode-worker.js"))
}

pub async fn flac_wasm_handler(headers: HeaderMap) -> Response<Body> {
    static_response(&headers, "application/wasm", include_bytes!("ui/flac.wasm"))
}

pub async fn flac_init_handler(headers: HeaderMap) -> Response<Body> {
    static_response(&headers, "application/octet-stream", include_bytes!("ui/flac-init.bin"))
}

pub async fn ec3_worker_handler(headers: HeaderMap) -> Response<Body> {
    static_response(&headers, "text/javascript; charset=utf-8", include_bytes!("ui/ec3-decode-worker.js"))
}

pub async fn ec3_runtime_handler(headers: HeaderMap) -> Response<Body> {
    static_response(&headers, "text/javascript; charset=utf-8", include_bytes!("ui/ec3-runtime.mjs"))
}

pub async fn ec3_wasm_handler(headers: HeaderMap) -> Response<Body> {
    static_response(&headers, "application/wasm", include_bytes!("ui/ec3.wasm"))
}

/// 浏览器端解密核心（crates/am-wasm 编译产物，见 scripts/build-wasm.sh）
pub async fn wasm_handler(headers: HeaderMap) -> Response<Body> {
    static_response(&headers, "application/wasm", include_bytes!("ui/hook.wasm"))
}

/// MV 与歌曲下载共用的媒体 Worker：PlayReady、CENC/CBCS 解密、合并与 defrag
pub async fn media_worker_handler(headers: HeaderMap) -> Response<Body> {
    static_response(&headers, "text/javascript; charset=utf-8", include_bytes!("ui/media-worker.js"))
}

/// 媒体核心（crates/am-media-wasm 编译产物，见 scripts/build-wasm.sh）
pub async fn media_wasm_handler(headers: HeaderMap) -> Response<Body> {
    static_response(&headers, "application/wasm", include_bytes!("ui/media.wasm"))
}

/// 歌词界面（src/ui/lyrics/）：TTML 解析、接入播放器的 panel.mjs、打包好的 AMLL（见 browser/amll）与原来的封面背景（backdrop*.mjs）
pub async fn lyrics_asset_handler(
    headers: HeaderMap,
    axum::extract::Path(file): axum::extract::Path<String>,
) -> Response<Body> {
    const JS: &str = "text/javascript; charset=utf-8";
    let (content_type, body): (&'static str, &'static [u8]) = match file.as_str() {
        "panel.mjs" => (JS, include_bytes!("ui/lyrics/panel.mjs")),
        "ttml.mjs" => (JS, include_bytes!("ui/lyrics/ttml.mjs")),
        "amll-core.mjs" => (JS, include_bytes!("ui/lyrics/amll-core.mjs")),
        "amll.css" => ("text/css; charset=utf-8", include_bytes!("ui/lyrics/amll.css")),
        "backdrop.mjs" => (JS, include_bytes!("ui/lyrics/backdrop.mjs")),
        "backdrop-render.mjs" => (JS, include_bytes!("ui/lyrics/backdrop-render.mjs")),
        "backdrop-worker.mjs" => (JS, include_bytes!("ui/lyrics/backdrop-worker.mjs")),
        _ => return json_response(StatusCode::NOT_FOUND, json!({ "code": 1, "msg": "Not found" })),
    };
    static_response(&headers, content_type, body)
}

#[derive(Deserialize)]
pub struct LyricsQuery {
    /// 歌曲所在地区的默认语言（BCP 47，如 `zh-Hans-CN`），转发给 wrapper-lite
    pub language: Option<String>,
}

/// 歌曲的 TTML 歌词：向 wrapper-lite `/lyrics` 获取后原样返回 XML。没有歌词时返回 404。
pub async fn lyrics_handler(
    State(state): State<Arc<AppState>>,
    axum::extract::Path(adam_id): axum::extract::Path<String>,
    axum::extract::Query(query): axum::extract::Query<LyricsQuery>,
) -> Response<Body> {
    if adam_id.is_empty() || !adam_id.chars().all(|c| c.is_ascii_digit()) {
        return bad_request("Invalid adamId");
    }
    let language = query.language.as_deref().filter(|l| !l.is_empty());
    if language.is_some_and(|l| l.len() > 35 || !l.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')) {
        return bad_request("Invalid language");
    }
    match state.wrapper.fetch_lyrics(&adam_id, language).await {
        Ok(Lyrics::Found(ttml)) => Response::builder()
            .status(StatusCode::OK)
            .header(CONTENT_TYPE, "application/ttml+xml; charset=utf-8")
            .header(axum::http::header::CACHE_CONTROL, "private, max-age=3600")
            .body(Body::from(ttml))
            .unwrap_or_else(|error| internal_error(&format!("failed to build response: {error}"))),
        Ok(Lyrics::NotFound) => log::note(
            json_response(StatusCode::NOT_FOUND, json!({ "code": 1, "msg": "lyrics not found" })),
            "no lyrics",
        ),
        Err(error) => gateway_error(&error),
    }
}

#[derive(Deserialize)]
pub struct KeyQuery {
    #[serde(rename = "adamId")]
    pub adam_id: String,
    pub uri: String,
}

/// 浏览器端解密所需的轨道模板：转发 wrapper-lite `/key` 返回的 `data`。
/// 固定 key 的模板已内嵌在 wasm 中，不经过这里。
pub async fn key_handler(
    State(state): State<Arc<AppState>>,
    axum::extract::Query(query): axum::extract::Query<KeyQuery>,
) -> Response<Body> {
    if query.adam_id.is_empty() || !query.adam_id.chars().all(|c| c.is_ascii_digit()) {
        return bad_request("Invalid adamId");
    }
    if !query.uri.starts_with("skd://") || query.uri == am_mp4::FIXED_KEY_URI {
        return bad_request("Invalid key uri");
    }
    match state.wrapper.fetch_key_json(&query.adam_id, &query.uri).await {
        Ok(data) => Response::builder()
            .status(StatusCode::OK)
            .header(CONTENT_TYPE, "application/json; charset=utf-8")
            .header(axum::http::header::CACHE_CONTROL, "private, max-age=3600")
            .body(Body::from(data))
            .unwrap_or_else(|error| internal_error(&format!("failed to build response: {error}"))),
        Err(error) => gateway_error(&error),
    }
}

/// `/status` 的结果在所有客户端间共用 10 秒，避免多端轮询打满 wrapper-lite 额度
const STATUS_TTL: std::time::Duration = std::time::Duration::from_secs(10);

#[derive(Default)]
pub struct StatusCache(tokio::sync::Mutex<Option<(tokio::time::Instant, StatusCode, serde_json::Value, String)>>);

pub async fn status_handler(State(state): State<Arc<AppState>>) -> Response<Body> {
    let mut cached = state.status_cache.0.lock().await;
    if let Some((_, status, body, note)) = cached.as_ref().filter(|(at, ..)| at.elapsed() < STATUS_TTL) {
        return log::note(json_response(*status, body.clone()), format!("{note} · cached"));
    }

    let mut body = json!({
        "code": 1,
        "msg": "wrapper-lite unavailable",
        "regions": [],
        "wrapperUrl": state.config.wrapper_url,
        "hook": state.config.hook,
    });
    let mut status = StatusCode::BAD_GATEWAY;
    let mut note = String::from("wrapper-lite unavailable");

    match state.wrapper.send(state.wrapper.get("/status").timeout(std::time::Duration::from_secs(10))).await {
        Ok(reply) => {
            if let Ok(value) = reply.json::<serde_json::Value>() {
                if value.get("code").and_then(serde_json::Value::as_i64) == Some(0) {
                    note = format!("regions {}", log::regions_summary(&value));
                    status = StatusCode::OK;
                    body["code"] = json!(0);
                    body["msg"] = value
                        .get("msg")
                        .and_then(serde_json::Value::as_str)
                        .unwrap_or("SUCCESS")
                        .into();
                    body["regions"] = value
                        .pointer("/data/regions")
                        .cloned()
                        .unwrap_or_else(|| json!([]));
                    if let Some(backend) = value.pointer("/data/backend").and_then(serde_json::Value::as_str) {
                        if !backend.trim().is_empty() {
                            body["backend"] = json!(backend.trim());
                        }
                    }
                }
            }
        }
        Err(error) => note = format!("wrapper-lite request failed: {error}"),
    }

    *cached = Some((tokio::time::Instant::now(), status, body.clone(), note.clone()));
    log::note(json_response(status, body), note)
}

pub async fn master_handler(
    State(state): State<Arc<AppState>>,
    axum::extract::Path(adam_id): axum::extract::Path<String>,
) -> Response<Body> {
    if parse_song_link(&adam_id).is_err() && !adam_id.chars().all(|c| c.is_ascii_digit()) {
        return bad_request("Invalid song URL or adamId");
    }

    let request = state
        .wrapper
        .get("/m3u8")
        .query(&[("adamId", adam_id.as_str())])
        .timeout(std::time::Duration::from_secs(15));
    let reply = state.wrapper.send(request).await;
    let reply = match reply {
        Ok(reply) => reply,
        Err(error) => return upstream_error("failed to fetch master m3u8 from wrapper-lite", error),
    };

    // 限流原样转给调用方（429 + Retry-After），避免被当作 500 掩盖限流信号
    if reply.status == StatusCode::TOO_MANY_REQUESTS {
        let response = json_response(StatusCode::TOO_MANY_REQUESTS, json!({ "code": 1, "msg": "wrapper-lite rate limited (HTTP 429)" }));
        return log::note(with_retry_after(response, reply.retry_after), "wrapper-lite HTTP 429");
    }

    let payload = match reply.json::<serde_json::Value>() {
        Ok(value) => value,
        Err(error) => return upstream_error("invalid response from wrapper-lite", error),
    };

    if payload.get("code").and_then(serde_json::Value::as_i64) != Some(0) {
        let msg = payload
            .get("msg")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("wrapper-lite returned an error");
        let friendly_msg = if msg == "failed to get m3u8" {
            "当前歌曲在解析账号所属地区无资源或未上架（可能为日区/美区等特定区域独占版权）"
        } else {
            msg
        };
        return internal_error(friendly_msg);
    }

    let master_url = payload
        .pointer("/data/m3u8")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default();
    let Ok(parsed_url) = reqwest::Url::parse(master_url) else {
        return upstream_error("invalid master m3u8 URL from wrapper-lite", "invalid URL");
    };
    let client = if crate::state::is_apple_https(&parsed_url) {
        &state.apple_client
    } else if same_origin_as_wrapper(&parsed_url, &state.config.wrapper_url) {
        &state.http_client
    } else {
        return upstream_error("rejected non-Apple master m3u8 URL", master_url);
    };
    let master_response = client.get(master_url).timeout(std::time::Duration::from_secs(15)).send().await;
    let master_response = match master_response {
        Ok(response) if response.status().is_redirection() => {
            return upstream_error("master m3u8 redirected outside apple.com", master_url);
        }
        Ok(response) => response,
        Err(error) => return upstream_error("failed to fetch master m3u8 from Apple", error),
    };
    let master_body = match read_text_limited(master_response, "master m3u8").await {
        Ok(text) => text,
        Err(error) => return upstream_error("failed to read master m3u8", error),
    };

    let variants = match parse_master_variants(&master_body) {
        Ok(variants) => variants,
        Err(error) => return internal_error(&error),
    };

    let mut codecs: Vec<&str> = variants.iter().filter_map(|v| v.codecs.as_deref()).collect();
    codecs.sort_unstable();
    codecs.dedup();
    let note = format!("{} variants ({})", variants.len(), codecs.join(", "));
    let response = json_response(
        StatusCode::OK,
        json!({
            "adamId": adam_id,
            "masterUrl": master_url,
            "variants": variants,
            // 为 true 时前端额外提供服务端解密地址（VLC / IDM / 原生 HLS）
            "hook": state.config.hook,
        }),
    );
    log::note(response, note)
}

/// 内嵌静态资源：`no-cache` + 内容 ETag。每次使用前都向服务器确认（未变化时 304），
/// 升级后页面、decrypt.js、Worker 与 wasm 不会因缓存而版本错配。
fn static_response(headers: &HeaderMap, content_type: &'static str, body: &'static [u8]) -> Response<Body> {
    // FNV-1a 64：内容指纹，资源最大只有几百 KB，逐请求计算的开销可以忽略
    let hash = body.iter().fold(0xcbf2_9ce4_8422_2325u64, |h, &b| (h ^ b as u64).wrapping_mul(0x0100_0000_01b3));
    let etag = format!("\"{hash:016x}\"");
    let fresh = headers
        .get(axum::http::header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.split(',').any(|t| t.trim() == etag));
    let builder = Response::builder()
        .header(axum::http::header::CACHE_CONTROL, "no-cache")
        .header(axum::http::header::ETAG, &etag);
    let response = if fresh {
        builder.status(StatusCode::NOT_MODIFIED).body(Body::empty())
    } else {
        builder.status(StatusCode::OK).header(CONTENT_TYPE, content_type).body(Body::from(body))
    };
    response.unwrap_or_else(|error| internal_error(&format!("failed to build response: {error}")))
}

fn json_response(status: StatusCode, value: serde_json::Value) -> Response<Body> {
    Response::builder()
        .status(status)
        .header(CONTENT_TYPE, "application/json; charset=utf-8")
        .body(Body::from(value.to_string()))
        .unwrap_or_else(|error| internal_error(&format!("failed to build response: {error}")))
}

fn bad_request(message: &str) -> Response<Body> {
    log::note(json_response(StatusCode::BAD_REQUEST, json!({ "code": 1, "msg": message })), message)
}

fn internal_error(message: &str) -> Response<Body> {
    log::note(json_response(StatusCode::INTERNAL_SERVER_ERROR, json!({ "code": 1, "msg": message })), message)
}

fn gateway_error(message: &str) -> Response<Body> {
    log::note(json_response(StatusCode::BAD_GATEWAY, json!({ "code": 1, "msg": message })), message)
}

/// 带上 wrapper-lite 给出的 `Retry-After`（限流时），调用方据此退避
fn with_retry_after(mut response: Response<Body>, retry_after: Option<axum::http::HeaderValue>) -> Response<Body> {
    if let Some(value) = retry_after {
        response.headers_mut().insert(axum::http::header::RETRY_AFTER, value);
    }
    response
}

/// 上游请求失败：响应只带概要，请求日志中附上具体原因
fn upstream_error(message: &str, error: impl std::fmt::Display) -> Response<Body> {
    log::note(internal_error(message), format!("{message}: {error}"))
}

/// 文本响应（master m3u8 / MV master）的读取上限，避免异常上游把超大 body 读进内存
// Apple master m3u8 可能非常大（实测 7–13MB，部分多语种/多音轨发行更大），
// 上限只用于防异常上游，绝不能设成 1MiB 否则正常曲目会被拒。
const MAX_TEXT_BYTES: usize = 64 * 1024 * 1024;

/// 流式读取文本响应并限制总大小（不信任上游的 Content-Length）
async fn read_text_limited(response: reqwest::Response, what: &str) -> Result<String, String> {
    if let Some(len) = response.content_length() {
        if len > MAX_TEXT_BYTES as u64 {
            return Err(format!("{what} too large: {len} bytes"));
        }
    }
    let mut stream = response.bytes_stream();
    let mut buf: Vec<u8> = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("{what}: {e}"))?;
        if buf.len().saturating_add(chunk.len()) > MAX_TEXT_BYTES {
            return Err(format!("{what} too large (> {MAX_TEXT_BYTES} bytes)"));
        }
        buf.extend_from_slice(&chunk);
    }
    // 上游可能返回 M4P 二进制（audio/x-m4p）而不是 m3u8；用 lossy 转成文本，
    // 让 parse_master_variants 返回 "No variants..."，触发 cloud-service 的 webplayback 回退。
    // 严格 UTF-8 校验会把这个正常回退路径变成 500。
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

const MAX_GOFILE_UPLOAD_BYTES: u64 = 4 * 1024 * 1024 * 1024;

fn is_same_origin_request(headers: &HeaderMap) -> bool {
    if let Some(site) = headers.get("sec-fetch-site").and_then(|v| v.to_str().ok()) {
        if site != "same-origin" {
            return false;
        }
    }
    let origin = headers.get(axum::http::header::ORIGIN).and_then(|v| v.to_str().ok());
    let forwarded_host = headers.get("x-forwarded-host").and_then(|v| v.to_str().ok()).map(str::trim);
    // Origin 与 X-Forwarded-Host 都缺失时无从判断是否同源，按拒绝处理（旧实现直接放行）
    if origin.is_none() && forwarded_host.is_none() {
        return false;
    }
    if let Some(origin) = origin {
        let Ok(origin_url) = reqwest::Url::parse(origin) else {
            return false;
        };
        let host_hdr = forwarded_host.or_else(|| headers.get(axum::http::header::HOST).and_then(|v| v.to_str().ok()).map(str::trim));
        if let Some(expected_host) = host_hdr {
            let Some(origin_host) = origin_url.host_str() else {
                return false;
            };
            let origin_authority = match origin_url.port() {
                Some(port) => format!("{origin_host}:{port}"),
                None => origin_host.to_owned(),
            };
            if !origin_authority.eq_ignore_ascii_case(expected_host) && !origin_host.eq_ignore_ascii_case(expected_host) {
                return false;
            }
        }
    }
    true
}

/// Gofile 服务器列表代理（解决部分网络环境下直连 api.gofile.io 超时的问题）
pub async fn gofile_servers_handler(State(state): State<Arc<AppState>>) -> Response<Body> {
    match state
        .gofile_client
        .get("https://api.gofile.io/servers")
        .timeout(std::time::Duration::from_secs(10))
        .send()
        .await
    {
        Ok(resp) => {
            let status = StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let content_type = resp
                .headers()
                .get(CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("application/json; charset=utf-8")
                .to_owned();
            let bytes = match resp.bytes().await {
                Ok(b) => b,
                Err(e) => return gateway_error(&format!("Failed to read Gofile servers response: {e}")),
            };
            Response::builder()
                .status(status)
                .header(CONTENT_TYPE, content_type)
                .body(Body::from(bytes))
                .unwrap_or_else(|e| internal_error(&format!("failed to build response: {e}")))
        }
        Err(e) => gateway_error(&format!("Failed to reach Gofile servers: {e}")),
    }
}

/// Gofile 上传文件流式代理（直接流式转发客户端的 multipart 请求体至指定的 Gofile 存储服务器，不落盘、不占内存）
pub async fn gofile_upload_handler(
    State(state): State<Arc<AppState>>,
    axum::extract::Query(params): axum::extract::Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
    body: Body,
) -> Response<Body> {
    if !is_same_origin_request(&headers) {
        return log::note(
            json_response(StatusCode::FORBIDDEN, json!({ "code": 1, "msg": "Cross-origin Gofile upload is forbidden" })),
            "cross-origin gofile upload",
        );
    }

    if let Some(len) = headers
        .get(axum::http::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
    {
        if len > MAX_GOFILE_UPLOAD_BYTES {
            return log::note(
                json_response(StatusCode::PAYLOAD_TOO_LARGE, json!({ "code": 1, "msg": "Upload exceeds 4 GiB limit" })),
                "gofile upload too large",
            );
        }
    }

    let server = match params.get("server") {
        Some(s) if !s.is_empty() && s.len() <= 32 && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') => s,
        _ => return bad_request("Invalid or missing 'server' parameter"),
    };

    let Ok(_permit) = state.gofile_upload_semaphore.clone().try_acquire_owned() else {
        return log::note(
            json_response(StatusCode::TOO_MANY_REQUESTS, json!({ "code": 1, "msg": "Too many concurrent Gofile uploads" })),
            "gofile upload busy",
        );
    };

    let target_url = format!("https://{server}.gofile.io/contents/uploadfile");
    let content_type = headers
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("multipart/form-data");

    let mut streamed = 0u64;
    let stream = body.into_data_stream().map(move |chunk| {
        let chunk = chunk?;
        streamed = streamed.saturating_add(chunk.len() as u64);
        // 分块上传（无 Content-Length）也要有硬上限：超限即中断，不把超量数据转给 Gofile
        if streamed > MAX_GOFILE_UPLOAD_BYTES {
            return Err(axum::Error::new(std::io::Error::other("upload exceeds 4 GiB limit")));
        }
        Ok(chunk)
    });
    let reqwest_body = reqwest::Body::wrap_stream(stream);

    match state
        .gofile_client
        .post(&target_url)
        .header(CONTENT_TYPE, content_type)
        .body(reqwest_body)
        .send()
        .await
    {
        Ok(resp) => {
            let status = StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let resp_ct = resp
                .headers()
                .get(CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("application/json; charset=utf-8")
                .to_owned();
            let resp_stream = resp.bytes_stream();
            Response::builder()
                .status(status)
                .header(CONTENT_TYPE, resp_ct)
                .body(Body::from_stream(resp_stream))
                .unwrap_or_else(|e| internal_error(&format!("failed to build response: {e}")))
        }
        Err(e) => gateway_error(&format!("Failed to upload to Gofile: {e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn test_status_cache_and_429_passthrough() {
        let status_hits = Arc::new(AtomicUsize::new(0));
        let hits = status_hits.clone();
        let mock = axum::Router::new()
            .route(
                "/status",
                axum::routing::get(move || {
                    let hits = hits.clone();
                    async move {
                        hits.fetch_add(1, Ordering::SeqCst);
                        axum::Json(json!({"code":0,"msg":"SUCCESS","data":{"regions":["cn"]}}))
                    }
                }),
            )
            .route(
                "/m3u8",
                axum::routing::get(|| async {
                    (
                        StatusCode::TOO_MANY_REQUESTS,
                        [(axum::http::header::RETRY_AFTER, "7")],
                        axum::Json(json!({"code":429,"msg":"rate limited"})),
                    )
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });

        let state = Arc::new(AppState::new(format!("http://{addr}"), 60, 1));
        let r1 = status_handler(State(state.clone())).await;
        let r2 = status_handler(State(state.clone())).await;
        assert_eq!(r1.status(), StatusCode::OK);
        assert_eq!(r2.status(), StatusCode::OK);
        assert_eq!(status_hits.load(Ordering::SeqCst), 1, "/status must be cached for 10 s");

        let m = master_handler(State(state), axum::extract::Path("1468058171".into())).await;
        assert_eq!(m.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(m.headers()[axum::http::header::RETRY_AFTER], "7");
        server.abort();
    }

    #[tokio::test]
    async fn test_gofile_upload_origin_and_size_checks() {
        let state = Arc::new(AppState::new("http://127.0.0.1:12340".into(), 60, 1));
        let upload = |state: Arc<AppState>, headers: HeaderMap| async move {
            gofile_upload_handler(
                State(state),
                axum::extract::Query([("server".into(), "store1".into())].into()),
                headers,
                Body::empty(),
            )
            .await
        };

        let mut cross = HeaderMap::new();
        cross.insert("sec-fetch-site", "cross-site".parse().unwrap());
        assert_eq!(upload(state.clone(), cross).await.status(), StatusCode::FORBIDDEN);

        // Origin 与 X-Forwarded-Host 同时缺失：无从判断同源，必须拒绝
        let mut anonymous = HeaderMap::new();
        anonymous.insert("sec-fetch-site", "same-origin".parse().unwrap());
        assert_eq!(upload(state.clone(), anonymous).await.status(), StatusCode::FORBIDDEN);

        // Origin 与 Host 不一致
        let mut mismatch = HeaderMap::new();
        mismatch.insert("sec-fetch-site", "same-origin".parse().unwrap());
        mismatch.insert(axum::http::header::ORIGIN, "https://evil.example".parse().unwrap());
        mismatch.insert("x-forwarded-host", "am.example".parse().unwrap());
        assert_eq!(upload(state.clone(), mismatch).await.status(), StatusCode::FORBIDDEN);

        // 同源但声明体积超限
        let mut huge = HeaderMap::new();
        huge.insert("sec-fetch-site", "same-origin".parse().unwrap());
        huge.insert(axum::http::header::ORIGIN, "https://am.example".parse().unwrap());
        huge.insert("x-forwarded-host", "am.example".parse().unwrap());
        huge.insert(axum::http::header::CONTENT_LENGTH, (MAX_GOFILE_UPLOAD_BYTES + 1).to_string().parse().unwrap());
        assert_eq!(upload(state, huge).await.status(), StatusCode::PAYLOAD_TOO_LARGE);
    }

    #[tokio::test]
    async fn test_read_text_limited_rejects_oversized_body() {
        let app = axum::Router::new().route("/big", axum::routing::get(|| async { "x".repeat(MAX_TEXT_BYTES + 1) }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let response = reqwest::get(format!("http://{addr}/big")).await.unwrap();
        let err = read_text_limited(response, "master m3u8").await.unwrap_err();
        assert!(err.contains("too large"), "got {err}");
        server.abort();
    }
}

