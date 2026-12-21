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

/// 账号默认地区（仅上游未返回 region 时兜底）
const DEFAULT_REGION: &str = "tr";
const REGION_UNAVAILABLE_SONG_MSG: &str = "我们当前土耳其区账号没有这个资源（仅在部分其他地区上架）";
const REGION_UNAVAILABLE_MV_MSG: &str = "我们当前土耳其区账号没有这个 MV（仅在部分其他地区上架）";
const CLASSIC_M4P_MSG: &str = "Single-file M4P/M4A asset; use webplayback fallback";

/// Relay the original wrapper-lite webplayback response with normalized upstream error mapping.
pub async fn mv_webplayback_handler(
    State(state): State<Arc<AppState>>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Response<Body> {
    if id.is_empty() || id.len() > 20 || !id.bytes().all(|b| b.is_ascii_digit()) {
        return bad_request("Invalid adamId");
    }
    mv_forward_webplayback(&state, state.wrapper.get("/webplayback").query(&[("adamId", id)])).await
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
        return with_no_store(gateway_error("Invalid wrapper-lite response"));
    };
    if payload.get("code").and_then(serde_json::Value::as_i64) != Some(0) {
        return with_no_store(classify_wrapper_error(StatusCode::OK, Some(&payload), &[], None, true));
    }
    let Some(master_url) = payload.pointer("/data/m3u8").and_then(serde_json::Value::as_str).filter(|url| !url.is_empty()) else {
        return with_no_store(gateway_error("Missing MV master URL"));
    };
    let Ok(parsed_url) = reqwest::Url::parse(master_url) else {
        return with_no_store(gateway_error("Invalid MV master URL"));
    };
    let client = if crate::state::is_apple_https(&parsed_url) {
        &state.apple_client
    } else if same_origin_as_wrapper(&parsed_url, &state.config.wrapper_url) {
        &state.http_client
    } else {
        return with_no_store(log::note(gateway_error("Invalid MV master URL"), "MV master URL outside apple.com".to_string()));
    };
    fetch_mv_master(client, master_url).await
}

fn same_origin_as_wrapper(url: &reqwest::Url, wrapper_url: &str) -> bool {
    reqwest::Url::parse(wrapper_url).ok().is_some_and(|w| {
        url.scheme() == w.scheme() && url.host_str() == w.host_str() && url.port_or_known_default() == w.port_or_known_default()
    })
}

async fn fetch_mv_master(client: &reqwest::Client, master_url: &str) -> Response<Body> {
    let response = client
        .get(master_url)
        .header(axum::http::header::USER_AGENT, "AM")
        .timeout(std::time::Duration::from_secs(15))
        .send()
        .await;
    let response = match response {
        // 重定向策略遇到非 apple.com 目标会停下并原样返回 3xx，按失败处理
        Ok(response) if response.status().is_redirection() => {
            let response = with_no_store(gateway_error("Failed to fetch MV master playlist"));
            return log::note(response, "MV master redirected outside apple.com".to_string());
        }
        Ok(response) if response.status() == StatusCode::TOO_MANY_REQUESTS => {
            let retry_after = response.headers().get(axum::http::header::RETRY_AFTER).cloned();
            return with_no_store(rate_limited("Apple CDN rate limited MV master playlist (HTTP 429)", retry_after));
        }
        Ok(response) if !response.status().is_success() => {
            return with_no_store(upstream_failure(
                "Failed to fetch MV master playlist",
                format!("HTTP {}", response.status().as_u16()),
            ));
        }
        Ok(response) => response,
        Err(error) => {
            return with_no_store(upstream_error("Failed to fetch MV master playlist", error));
        }
    };
    // Resolve relative track URLs against the final CDN URL after any redirects.
    let master_url = response.url().to_string();
    let master_body = match read_text_limited(response, "MV master playlist").await {
        Ok(body) => body,
        Err(err) => return with_no_store(upstream_failure("Failed to read MV master playlist", err)),
    };
    with_no_store(json_response(StatusCode::OK, json!({
        "code": 0, "data": { "masterUrl": master_url, "masterBody": master_body }
    })))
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
    mv_forward_license(&state, state.wrapper.post("/license").json(&body)).await
}

/// 转发 `/webplayback`：规范化透传上游 `451`/`429`/`503`/`504`/`502` 与 `errorCode`/`region`
async fn mv_forward_webplayback(state: &AppState, request: reqwest::RequestBuilder) -> Response<Body> {
    let reply = match state.wrapper.send(request.timeout(std::time::Duration::from_secs(15))).await {
        Ok(reply) => reply,
        Err(error) => return with_no_store(upstream_error("wrapper-lite request failed", error)),
    };
    let parsed = reply.json::<serde_json::Value>().ok();
    if !reply.status.is_success() {
        return with_no_store(classify_wrapper_error(
            reply.status,
            parsed.as_ref(),
            &reply.body,
            reply.retry_after,
            true,
        ));
    }
    if let Some(payload) = parsed.as_ref() {
        if payload.get("code").and_then(serde_json::Value::as_i64) != Some(0) {
            return with_no_store(classify_wrapper_error(
                reply.status,
                Some(payload),
                &reply.body,
                reply.retry_after,
                true,
            ));
        }
    }
    with_retry_after(
        Response::builder()
            .status(reply.status)
            .header(CONTENT_TYPE, "application/json")
            .header(axum::http::header::CACHE_CONTROL, "no-store")
            .body(Body::from(reply.body))
            .unwrap_or_else(|error| internal_error(&format!("failed to build response: {error}"))),
        reply.retry_after,
    )
}

/// 转发 `/license`：对标准化上游错误（451/429/503/504/502 或结构化 errorCode）按统一契约规范化，
/// 其余状态（如 200 OK 或 403 license denied）原样透传
async fn mv_forward_license(state: &AppState, request: reqwest::RequestBuilder) -> Response<Body> {
    let reply = match state.wrapper.send(request.timeout(std::time::Duration::from_secs(15))).await {
        Ok(reply) => reply,
        Err(error) => return with_no_store(upstream_error("wrapper-lite request failed", error)),
    };
    let parsed = reply.json::<serde_json::Value>().ok();
    let has_structured_error = parsed
        .as_ref()
        .and_then(|v| v.get("errorCode"))
        .and_then(serde_json::Value::as_str)
        .is_some_and(|code| {
            matches!(
                code.trim(),
                "REGION_UNAVAILABLE" | "UPSTREAM_RATE_LIMITED" | "SESSION_EXPIRED" | "UPSTREAM_TIMEOUT" | "UPSTREAM_ERROR"
            )
        });
    if has_structured_error
        || matches!(
            reply.status,
            StatusCode::UNAVAILABLE_FOR_LEGAL_REASONS
                | StatusCode::TOO_MANY_REQUESTS
                | StatusCode::SERVICE_UNAVAILABLE
                | StatusCode::GATEWAY_TIMEOUT
                | StatusCode::BAD_GATEWAY
        )
    {
        return with_no_store(classify_wrapper_error(
            reply.status,
            parsed.as_ref(),
            &reply.body,
            reply.retry_after,
            true,
        ));
    }
    with_retry_after(
        Response::builder()
            .status(reply.status)
            .header(CONTENT_TYPE, "application/json")
            .header(axum::http::header::CACHE_CONTROL, "no-store")
            .body(Body::from(reply.body))
            .unwrap_or_else(|error| internal_error(&format!("failed to build response: {error}"))),
        reply.retry_after,
    )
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
    let reply = match state.wrapper.send(request).await {
        Ok(reply) => reply,
        Err(error) => return upstream_error("failed to fetch master m3u8 from wrapper-lite", error),
    };

    let parsed_payload = reply.json::<serde_json::Value>().ok();
    if !reply.status.is_success() {
        return classify_wrapper_error(reply.status, parsed_payload.as_ref(), &reply.body, reply.retry_after, false);
    }

    let Some(payload) = parsed_payload else {
        return upstream_failure("invalid response from wrapper-lite", "non-JSON response body");
    };

    if payload.get("code").and_then(serde_json::Value::as_i64) != Some(0) {
        return classify_wrapper_error(reply.status, Some(&payload), &reply.body, reply.retry_after, false);
    }

    let master_url = payload
        .pointer("/data/m3u8")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default();
    let Ok(parsed_url) = reqwest::Url::parse(master_url) else {
        return upstream_failure("invalid master m3u8 URL from wrapper-lite", "invalid URL");
    };

    // 防线 1：明显是单文件音频/视频直链（.m4a/.m4p/.mp4/.movpkg/.aac）时 0 流量秒拒，直接返回 422 触发 webplayback 回退
    if is_single_file_media_url(&parsed_url) {
        return classic_m4p_only(master_url, CLASSIC_M4P_MSG, "media file extension");
    }

    let client = if crate::state::is_apple_https(&parsed_url) {
        &state.apple_client
    } else if same_origin_as_wrapper(&parsed_url, &state.config.wrapper_url) {
        &state.http_client
    } else {
        return upstream_failure("rejected non-Apple master m3u8 URL", master_url);
    };
    let master_response = client.get(master_url).timeout(std::time::Duration::from_secs(15)).send().await;
    let master_response = match master_response {
        Ok(response) if response.status().is_redirection() => {
            return upstream_failure("master m3u8 redirected outside apple.com", master_url);
        }
        Ok(response) if response.status() == StatusCode::TOO_MANY_REQUESTS => {
            let retry_after = response.headers().get(axum::http::header::RETRY_AFTER).cloned();
            return rate_limited("Apple CDN rate limited master m3u8 (HTTP 429)", retry_after);
        }
        Ok(response) if !response.status().is_success() => {
            return upstream_failure(
                "failed to fetch master m3u8 from Apple",
                format!("HTTP {}", response.status().as_u16()),
            );
        }
        Ok(response) => response,
        Err(error) => return upstream_error("failed to fetch master m3u8 from Apple", error),
    };

    // 防线 2：Content-Type 为二进制音频/视频/octet-stream 时不读 body，立即返回 422 CLASSIC_M4P_ONLY
    if is_binary_media_content_type(master_response.headers()) {
        return classic_m4p_only(master_url, CLASSIC_M4P_MSG, "binary content-type");
    }

    // 防线 3：流式读取首 chunk 校验 `#EXTM3U` 魔数，二进制 MP4 等非播放列表流立即中断下载并返回 422
    let master_body = match read_m3u8_limited(master_response, "master m3u8").await {
        Ok(text) => text,
        Err(ReadM3u8Error::NotPlaylist(reason)) => {
            return classic_m4p_only(master_url, CLASSIC_M4P_MSG, &reason);
        }
        Err(ReadM3u8Error::TooLarge(error)) => return upstream_failure("failed to read master m3u8", error),
        Err(ReadM3u8Error::Transport(error)) => return upstream_error("failed to read master m3u8", error),
    };

    // 防线 4：确为 `#EXTM3U` 但无 HLS 变体时同样返回 422 CLASSIC_M4P_ONLY，并在 msg 中保留 `No variants` 兼容旧调用方
    let variants = match parse_master_variants(&master_body) {
        Ok(variants) => variants,
        Err(error) => {
            if error.contains("No variants") {
                let compat_msg = format!("{error}; {CLASSIC_M4P_MSG}");
                return classic_m4p_only(master_url, &compat_msg, "no HLS variants");
            }
            return upstream_failure("failed to parse master m3u8", error);
        }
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
    log::note(
        json_response(
            StatusCode::BAD_GATEWAY,
            json!({ "code": 1, "errorCode": "UPSTREAM_ERROR", "msg": message }),
        ),
        message,
    )
}

fn region_unavailable(region: Option<&str>, is_mv: bool) -> Response<Body> {
    let region = region.map(str::trim).filter(|s| !s.is_empty()).unwrap_or(DEFAULT_REGION);
    let msg = if is_mv { REGION_UNAVAILABLE_MV_MSG } else { REGION_UNAVAILABLE_SONG_MSG };
    log::note(
        json_response(
            StatusCode::UNAVAILABLE_FOR_LEGAL_REASONS,
            json!({
                "code": 1,
                "errorCode": "REGION_UNAVAILABLE",
                "region": region,
                "msg": msg,
            }),
        ),
        format!("region unavailable ({region})"),
    )
}

fn classic_m4p_only(classic_url: &str, msg: &str, reason: &str) -> Response<Body> {
    let mut body = json!({
        "code": 1,
        "errorCode": "CLASSIC_M4P_ONLY",
        "msg": msg,
    });
    if !classic_url.is_empty() {
        body["classicUrl"] = json!(classic_url);
    }
    log::note_info(
        json_response(StatusCode::UNPROCESSABLE_ENTITY, body),
        format!("classic M4P/M4A ({reason})"),
    )
}

fn rate_limited(message: &str, retry_after: Option<axum::http::HeaderValue>) -> Response<Body> {
    let response = json_response(
        StatusCode::TOO_MANY_REQUESTS,
        json!({
            "code": 1,
            "errorCode": "UPSTREAM_RATE_LIMITED",
            "msg": message,
        }),
    );
    log::note(with_retry_after(response, retry_after), format!("upstream HTTP 429: {message}"))
}

fn session_expired(message: &str) -> Response<Body> {
    log::note(
        json_response(
            StatusCode::SERVICE_UNAVAILABLE,
            json!({
                "code": 1,
                "errorCode": "SESSION_EXPIRED",
                "msg": message,
            }),
        ),
        format!("session expired: {message}"),
    )
}

fn upstream_timeout(message: &str, detail: impl std::fmt::Display) -> Response<Body> {
    log::note(
        json_response(
            StatusCode::GATEWAY_TIMEOUT,
            json!({
                "code": 1,
                "errorCode": "UPSTREAM_TIMEOUT",
                "msg": message,
            }),
        ),
        format!("{message}: {detail}"),
    )
}

/// 统一分类上游（wrapper-lite / Hiro）错误，严格遵守跨端错误契约，绝不把模糊错误甩锅给地区
fn classify_wrapper_error(
    status: StatusCode,
    payload: Option<&serde_json::Value>,
    raw_body: &[u8],
    retry_after: Option<axum::http::HeaderValue>,
    is_mv: bool,
) -> Response<Body> {
    let error_code = payload
        .and_then(|v| v.get("errorCode"))
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let region = payload
        .and_then(|v| v.get("region").or_else(|| v.pointer("/data/region")))
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let upstream_msg = payload
        .and_then(|v| v.get("msg"))
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            if status.is_success() {
                None
            } else {
                let raw = String::from_utf8_lossy(raw_body);
                let trimmed = raw.trim();
                (!trimmed.is_empty()).then(|| trimmed.chars().take(256).collect())
            }
        });

    if status == StatusCode::UNAVAILABLE_FOR_LEGAL_REASONS || error_code == Some("REGION_UNAVAILABLE") {
        return region_unavailable(region, is_mv);
    }
    if status == StatusCode::UNPROCESSABLE_ENTITY || error_code == Some("CLASSIC_M4P_ONLY") {
        let classic_url = payload
            .and_then(|v| v.get("classicUrl").or_else(|| v.pointer("/data/m3u8")))
            .and_then(serde_json::Value::as_str)
            .unwrap_or("");
        return classic_m4p_only(classic_url, upstream_msg.as_deref().unwrap_or(CLASSIC_M4P_MSG), "upstream 422");
    }
    if status == StatusCode::TOO_MANY_REQUESTS || error_code == Some("UPSTREAM_RATE_LIMITED") {
        let msg = upstream_msg.as_deref().unwrap_or("wrapper-lite rate limited (HTTP 429)");
        return rate_limited(msg, retry_after);
    }
    if status == StatusCode::SERVICE_UNAVAILABLE || error_code == Some("SESSION_EXPIRED") {
        let msg = upstream_msg.as_deref().unwrap_or("wrapper-lite session or subscription expired");
        return session_expired(msg);
    }
    if status == StatusCode::GATEWAY_TIMEOUT || error_code == Some("UPSTREAM_TIMEOUT") {
        let msg = upstream_msg.as_deref().unwrap_or("wrapper-lite request timed out");
        return upstream_timeout(msg, format!("HTTP {}", status.as_u16()));
    }

    let msg = upstream_msg.unwrap_or_else(|| {
        if status.is_success() {
            "wrapper-lite returned an error".to_owned()
        } else {
            format!("wrapper-lite returned HTTP {}", status.as_u16())
        }
    });
    gateway_error(&msg)
}

fn with_no_store(mut response: Response<Body>) -> Response<Body> {
    response
        .headers_mut()
        .insert(axum::http::header::CACHE_CONTROL, axum::http::HeaderValue::from_static("no-store"));
    response
}

/// 带上 wrapper-lite 给出的 `Retry-After`（限流时），调用方据此退避
fn with_retry_after(mut response: Response<Body>, retry_after: Option<axum::http::HeaderValue>) -> Response<Body> {
    if let Some(value) = retry_after {
        response.headers_mut().insert(axum::http::header::RETRY_AFTER, value);
    }
    response
}

/// 上游 HTTP 请求失败：超时返 504 UPSTREAM_TIMEOUT，其他网络/上游失败返 502 UPSTREAM_ERROR（绝不返 500）
fn upstream_error(message: &str, error: reqwest::Error) -> Response<Body> {
    if error.is_timeout() {
        upstream_timeout(message, error)
    } else {
        log::note(gateway_error(message), format!("{message}: {error}"))
    }
}

/// 上游返回非法/不可用内容：返 502 UPSTREAM_ERROR，并在请求日志中记录具体原因
fn upstream_failure(message: &str, detail: impl std::fmt::Display) -> Response<Body> {
    log::note(gateway_error(message), format!("{message}: {detail}"))
}

/// URL path（去除 query/fragment 后）是否为单文件媒体直链而非 HLS m3u8
fn is_single_file_media_url(url: &reqwest::Url) -> bool {
    let path = url.path().to_ascii_lowercase();
    [".m4a", ".m4p", ".mp4", ".movpkg", ".aac"]
        .iter()
        .any(|ext| path.ends_with(ext))
}

/// 响应 `Content-Type` 是否明确为二进制音频/视频/字节流（绝非 HLS 播放列表）
fn is_binary_media_content_type(headers: &reqwest::header::HeaderMap) -> bool {
    headers
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ct| {
            let mime = ct.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
            mime.starts_with("audio/") || mime.starts_with("video/") || mime == "application/octet-stream"
        })
}

enum ReadM3u8Error {
    NotPlaylist(String),
    TooLarge(String),
    Transport(reqwest::Error),
}

const MAX_M3U8_LEADING_WS: usize = 256;
const MAX_M3U8_PREFIX_PROBE: usize = 64 * 1024;

/// 检查已读取的前缀字节是否以（可选 UTF-8 BOM + 可选 ASCII 空白 +）`#EXTM3U` 开头：
/// - `Ok(true)`：已确认是 HLS 文本播放列表
/// - `Ok(false)`：当前 chunk 字节尚不足以判定，需继续读取
/// - `Err(reason)`：确定非 HLS 播放列表（如二进制 MP4 `ftyp` 头），调用方应立即中断流读取
fn check_m3u8_prefix(buf: &[u8]) -> Result<bool, String> {
    const BOM: &[u8] = &[0xEF, 0xBB, 0xBF];
    const MAGIC: &[u8] = b"#EXTM3U";

    if buf.is_empty() {
        return Ok(false);
    }
    let after_bom = if buf.starts_with(BOM) {
        &buf[BOM.len()..]
    } else if buf.len() < BOM.len() && BOM.starts_with(buf) {
        return Ok(false);
    } else {
        buf
    };
    let ws_len = after_bom
        .iter()
        .take_while(|&&b| matches!(b, b' ' | b'\t' | b'\r' | b'\n'))
        .count();
    if ws_len > MAX_M3U8_LEADING_WS {
        return Err("excessive leading whitespace before #EXTM3U".into());
    }
    let rest = &after_bom[ws_len..];
    if rest.is_empty() {
        return Ok(false);
    }
    let cmp_len = rest.len().min(MAGIC.len());
    if &rest[..cmp_len] != &MAGIC[..cmp_len] {
        return Err(format!("missing #EXTM3U header (prefix {:02x?})", &rest[..rest.len().min(8)]));
    }
    Ok(rest.len() >= MAGIC.len())
}

/// 流式读取 master m3u8：先检验首段是否为 `#EXTM3U`，遇到单文件 MP4/M4A 二进制流立即停止下载
///（即使 `Content-Length` 达 100–239 MB 也优先识别为 `NotPlaylist` 而非 `too large`）
async fn read_m3u8_limited(response: reqwest::Response, what: &str) -> Result<String, ReadM3u8Error> {
    let declared_len = response.content_length();
    let mut stream = response.bytes_stream();
    let mut buf: Vec<u8> = Vec::new();
    let mut prefix_ok = false;

    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(ReadM3u8Error::Transport)?;
        if chunk.is_empty() {
            continue;
        }
        if !prefix_ok {
            let probe_room = MAX_M3U8_PREFIX_PROBE.saturating_sub(buf.len());
            let probe_take = chunk.len().min(probe_room);
            buf.extend_from_slice(&chunk[..probe_take]);
            match check_m3u8_prefix(&buf) {
                Ok(true) => {
                    prefix_ok = true;
                    if let Some(len) = declared_len {
                        if len > MAX_TEXT_BYTES as u64 {
                            return Err(ReadM3u8Error::TooLarge(format!("{what} too large: {len} bytes")));
                        }
                    }
                    let rest = &chunk[probe_take..];
                    if buf.len().saturating_add(rest.len()) > MAX_TEXT_BYTES {
                        return Err(ReadM3u8Error::TooLarge(format!("{what} too large (> {MAX_TEXT_BYTES} bytes)")));
                    }
                    buf.extend_from_slice(rest);
                }
                Ok(false) => {
                    if buf.len() >= MAX_M3U8_PREFIX_PROBE {
                        return Err(ReadM3u8Error::NotPlaylist("missing #EXTM3U header".into()));
                    }
                }
                Err(reason) => return Err(ReadM3u8Error::NotPlaylist(reason)),
            }
        } else {
            if buf.len().saturating_add(chunk.len()) > MAX_TEXT_BYTES {
                return Err(ReadM3u8Error::TooLarge(format!("{what} too large (> {MAX_TEXT_BYTES} bytes)")));
            }
            buf.extend_from_slice(&chunk);
        }
    }

    if !prefix_ok {
        return Err(ReadM3u8Error::NotPlaylist("empty or truncated non-HLS body".into()));
    }
    Ok(String::from_utf8_lossy(&buf).into_owned())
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

    async fn json_body(response: Response<Body>) -> serde_json::Value {
        let bytes = axum::body::to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[tokio::test]
    async fn test_master_upstream_error_passthrough_and_contract() {
        let mock = axum::Router::new().route(
            "/m3u8",
            axum::routing::get(|axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>| async move {
                match q.get("adamId").map(String::as_str).unwrap_or("") {
                    "4511" => (
                        StatusCode::UNAVAILABLE_FOR_LEGAL_REASONS,
                        HeaderMap::new(),
                        axum::Json(json!({"code": 1, "errorCode": "REGION_UNAVAILABLE", "region": "tr", "msg": "not available in tr"})),
                    ),
                    "4512" => (
                        StatusCode::OK,
                        HeaderMap::new(),
                        axum::Json(json!({"code": 1, "errorCode": "REGION_UNAVAILABLE", "region": "us", "msg": "region locked"})),
                    ),
                    "4291" => {
                        let mut h = HeaderMap::new();
                        h.insert(axum::http::header::RETRY_AFTER, "12".parse().unwrap());
                        (
                            StatusCode::TOO_MANY_REQUESTS,
                            h,
                            axum::Json(json!({"code": 1, "errorCode": "UPSTREAM_RATE_LIMITED", "msg": "Apple throttled"})),
                        )
                    }
                    "5031" => (
                        StatusCode::SERVICE_UNAVAILABLE,
                        HeaderMap::new(),
                        axum::Json(json!({"code": 1, "errorCode": "SESSION_EXPIRED", "msg": "subscription expired"})),
                    ),
                    "5041" => (
                        StatusCode::GATEWAY_TIMEOUT,
                        HeaderMap::new(),
                        axum::Json(json!({"code": 1, "errorCode": "UPSTREAM_TIMEOUT", "msg": "Apple request timed out"})),
                    ),
                    "5021" => (
                        StatusCode::OK,
                        HeaderMap::new(),
                        axum::Json(json!({"code": 1, "msg": "failed to get m3u8"})),
                    ),
                    _ => (
                        StatusCode::BAD_GATEWAY,
                        HeaderMap::new(),
                        axum::Json(json!({"code": 1, "msg": "upstream socket reset"})),
                    ),
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
        let state = Arc::new(AppState::new(format!("http://{addr}"), 60, 1));

        // 1. 451 REGION_UNAVAILABLE（HTTP 451 + 透传 region）
        let resp = master_handler(State(state.clone()), axum::extract::Path("4511".into())).await;
        assert_eq!(resp.status(), StatusCode::UNAVAILABLE_FOR_LEGAL_REASONS);
        let v = json_body(resp).await;
        assert_eq!(v["code"], 1);
        assert_eq!(v["errorCode"], "REGION_UNAVAILABLE");
        assert_eq!(v["region"], "tr");
        assert_eq!(v["msg"], REGION_UNAVAILABLE_SONG_MSG);

        // 2. HTTP 200 + errorCode == REGION_UNAVAILABLE 也升级为 451 并透传 region
        let resp = master_handler(State(state.clone()), axum::extract::Path("4512".into())).await;
        assert_eq!(resp.status(), StatusCode::UNAVAILABLE_FOR_LEGAL_REASONS);
        let v = json_body(resp).await;
        assert_eq!(v["errorCode"], "REGION_UNAVAILABLE");
        assert_eq!(v["region"], "us");

        // 3. 429 UPSTREAM_RATE_LIMITED + Retry-After
        let resp = master_handler(State(state.clone()), axum::extract::Path("4291".into())).await;
        assert_eq!(resp.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(resp.headers()[axum::http::header::RETRY_AFTER], "12");
        let v = json_body(resp).await;
        assert_eq!(v["errorCode"], "UPSTREAM_RATE_LIMITED");

        // 4. 503 SESSION_EXPIRED
        let resp = master_handler(State(state.clone()), axum::extract::Path("5031".into())).await;
        assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
        let v = json_body(resp).await;
        assert_eq!(v["errorCode"], "SESSION_EXPIRED");
        assert_eq!(v["msg"], "subscription expired");

        // 5. 504 UPSTREAM_TIMEOUT
        let resp = master_handler(State(state.clone()), axum::extract::Path("5041".into())).await;
        assert_eq!(resp.status(), StatusCode::GATEWAY_TIMEOUT);
        let v = json_body(resp).await;
        assert_eq!(v["errorCode"], "UPSTREAM_TIMEOUT");
        assert_eq!(v["msg"], "Apple request timed out");

        // 6. 模糊的 "failed to get m3u8" 必须返回 502 UPSTREAM_ERROR，绝不甩锅给地区
        let resp = master_handler(State(state.clone()), axum::extract::Path("5021".into())).await;
        assert_eq!(resp.status(), StatusCode::BAD_GATEWAY);
        let v = json_body(resp).await;
        assert_eq!(v["errorCode"], "UPSTREAM_ERROR");
        assert_eq!(v["msg"], "failed to get m3u8");

        // 7. 其他上游 502 保留原始 msg
        let resp = master_handler(State(state), axum::extract::Path("9999".into())).await;
        assert_eq!(resp.status(), StatusCode::BAD_GATEWAY);
        let v = json_body(resp).await;
        assert_eq!(v["errorCode"], "UPSTREAM_ERROR");
        assert_eq!(v["msg"], "upstream socket reset");
        server.abort();
    }

    #[tokio::test]
    async fn test_upstream_error_distinguishes_timeout_from_connect_failure() {
        let app = axum::Router::new().route(
            "/hang",
            axum::routing::get(|| async {
                tokio::time::sleep(std::time::Duration::from_secs(5)).await;
                "late"
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let client = reqwest::Client::new();
        let timeout_err = client
            .get(format!("http://{addr}/hang"))
            .timeout(std::time::Duration::from_millis(40))
            .send()
            .await
            .unwrap_err();
        let resp = upstream_error("wrapper timed out", timeout_err);
        assert_eq!(resp.status(), StatusCode::GATEWAY_TIMEOUT);
        let v = json_body(resp).await;
        assert_eq!(v["errorCode"], "UPSTREAM_TIMEOUT");

        let closed = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed_addr = closed.local_addr().unwrap();
        drop(closed);
        let conn_err = client.get(format!("http://{closed_addr}/")).send().await.unwrap_err();
        let resp = upstream_error("wrapper unreachable", conn_err);
        assert_eq!(resp.status(), StatusCode::BAD_GATEWAY);
        let v = json_body(resp).await;
        assert_eq!(v["errorCode"], "UPSTREAM_ERROR");
        server.abort();
    }

    #[tokio::test]
    async fn test_master_classic_m4p_zero_traffic_content_type_binary_and_no_variants() {
        let cdn_hits = Arc::new(AtomicUsize::new(0));
        let hits = cdn_hits.clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let mock = axum::Router::new()
            .route(
                "/m3u8",
                axum::routing::get(
                    move |axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>| async move {
                        let url = match q.get("adamId").map(String::as_str).unwrap_or("") {
                            "1001" => format!("http://{addr}/track.m4a?accessKey=secret123"),
                            "1002" => format!("http://{addr}/track.m4p"),
                            "1003" => format!("http://{addr}/asset-audio-ct"),
                            "1004" => format!("http://{addr}/asset-binary-mp4"),
                            "1005" => format!("http://{addr}/empty-playlist.m3u8"),
                            _ => format!("http://{addr}/valid.m3u8"),
                        };
                        axum::Json(json!({"code": 0, "data": {"m3u8": url}}))
                    },
                ),
            )
            .route(
                "/track.m4a",
                axum::routing::get(move || {
                    let hits = hits.clone();
                    async move {
                        hits.fetch_add(1, Ordering::SeqCst);
                        "should never be fetched"
                    }
                }),
            )
            .route(
                "/asset-audio-ct",
                axum::routing::get(|| async {
                    // 模拟永不结束的大音频流：Content-Type 命中后必须不读 body 立即返回 422
                    let stream = futures::stream::pending::<Result<bytes::Bytes, std::io::Error>>();
                    Response::builder()
                        .status(StatusCode::OK)
                        .header(CONTENT_TYPE, "audio/mp4")
                        .body(Body::from_stream(stream))
                        .unwrap()
                }),
            )
            .route(
                "/asset-binary-mp4",
                axum::routing::get(|| async {
                    // 无后缀 + text/plain + 200 MB 声称大小 + 首 chunk 为 MP4 ftyp：首 chunk 必须立刻中止返回 422
                    let head = futures::stream::iter(vec![Ok::<bytes::Bytes, std::io::Error>(
                        bytes::Bytes::from_static(b"\x00\x00\x00\x1cftypM4A \x00\x00\x00\x00M4A mp42"),
                    )])
                    .chain(futures::stream::pending());
                    Response::builder()
                        .status(StatusCode::OK)
                        .header(CONTENT_TYPE, "text/plain")
                        .header(axum::http::header::CONTENT_LENGTH, "239000000")
                        .body(Body::from_stream(head))
                        .unwrap()
                }),
            )
            .route(
                "/empty-playlist.m3u8",
                axum::routing::get(|| async { "#EXTM3U\n#EXT-X-VERSION:7\n" }),
            );
        let server = tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
        let state = Arc::new(AppState::new(format!("http://{addr}"), 60, 1));

        // 1. .m4a 后缀：0 流量直返 422 CLASSIC_M4P_ONLY + classicUrl + INFO 日志级别
        let resp = master_handler(State(state.clone()), axum::extract::Path("1001".into())).await;
        assert_eq!(resp.status(), StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(
            resp.extensions().get::<log::LogLevel>().map(|l| l.0),
            Some(tracing::Level::INFO),
            "classic M4P/M4A 422 must log at INFO"
        );
        let v = json_body(resp).await;
        assert_eq!(v["errorCode"], "CLASSIC_M4P_ONLY");
        assert_eq!(v["classicUrl"], format!("http://{addr}/track.m4a?accessKey=secret123"));
        assert_eq!(cdn_hits.load(Ordering::SeqCst), 0, ".m4a URL must not issue any CDN GET");

        // 2. .m4p 后缀：同样 0 流量返回 422
        let resp = master_handler(State(state.clone()), axum::extract::Path("1002".into())).await;
        assert_eq!(resp.status(), StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(json_body(resp).await["errorCode"], "CLASSIC_M4P_ONLY");

        // 3. Content-Type: audio/mp4 立即返回 422（不等待 pending body）
        let resp = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            master_handler(State(state.clone()), axum::extract::Path("1003".into())),
        )
        .await
        .expect("audio/mp4 response must not block reading body");
        assert_eq!(resp.status(), StatusCode::UNPROCESSABLE_ENTITY);
        let v = json_body(resp).await;
        assert_eq!(v["errorCode"], "CLASSIC_M4P_ONLY");
        assert_eq!(v["classicUrl"], format!("http://{addr}/asset-audio-ct"));

        // 4. 无后缀 + 非 audio Content-Type + 239MB MP4 二进制流：读首 chunk 后立即返回 422（不是 too large 502）
        let resp = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            master_handler(State(state.clone()), axum::extract::Path("1004".into())),
        )
        .await
        .expect("binary MP4 stream must abort after first chunk");
        assert_eq!(resp.status(), StatusCode::UNPROCESSABLE_ENTITY);
        let v = json_body(resp).await;
        assert_eq!(v["errorCode"], "CLASSIC_M4P_ONLY");
        assert_eq!(v["classicUrl"], format!("http://{addr}/asset-binary-mp4"));

        // 5. 合法 #EXTM3U 但 No variants：返 422 CLASSIC_M4P_ONLY 且 msg 保留 "No variants" 兼容旧调用方
        let resp = master_handler(State(state), axum::extract::Path("1005".into())).await;
        assert_eq!(resp.status(), StatusCode::UNPROCESSABLE_ENTITY);
        let v = json_body(resp).await;
        assert_eq!(v["errorCode"], "CLASSIC_M4P_ONLY");
        assert!(v["msg"].as_str().unwrap_or("").contains("No variants"));
        assert_eq!(v["classicUrl"], format!("http://{addr}/empty-playlist.m3u8"));
        server.abort();
    }

    #[tokio::test]
    async fn test_mv_handlers_passthrough_structured_errors() {
        let mock = axum::Router::new().route(
            "/webplayback",
            axum::routing::get(|axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>| async move {
                match q.get("adamId").map(String::as_str).unwrap_or("") {
                    "451" => (
                        StatusCode::UNAVAILABLE_FOR_LEGAL_REASONS,
                        HeaderMap::new(),
                        axum::Json(json!({"code": 1, "errorCode": "REGION_UNAVAILABLE", "region": "tr", "msg": "mv unavailable"})),
                    ),
                    "429" => {
                        let mut h = HeaderMap::new();
                        h.insert(axum::http::header::RETRY_AFTER, "5".parse().unwrap());
                        (
                            StatusCode::TOO_MANY_REQUESTS,
                            h,
                            axum::Json(json!({"code": 1, "errorCode": "UPSTREAM_RATE_LIMITED", "msg": "too fast"})),
                        )
                    }
                    "503" => (
                        StatusCode::SERVICE_UNAVAILABLE,
                        HeaderMap::new(),
                        axum::Json(json!({"code": 1, "errorCode": "SESSION_EXPIRED", "msg": "relogin required"})),
                    ),
                    "504" => (
                        StatusCode::GATEWAY_TIMEOUT,
                        HeaderMap::new(),
                        axum::Json(json!({"code": 1, "errorCode": "UPSTREAM_TIMEOUT", "msg": "timed out"})),
                    ),
                    _ => (
                        StatusCode::BAD_GATEWAY,
                        HeaderMap::new(),
                        axum::Json(json!({"code": 1, "msg": "raw mv failure"})),
                    ),
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
        let state = Arc::new(AppState::new(format!("http://{addr}"), 60, 1));

        for handler_is_master in [false, true] {
            let call = |id: &str| {
                let state = state.clone();
                let id = id.to_owned();
                async move {
                    if handler_is_master {
                        mv_master_handler(State(state), axum::extract::Path(id)).await
                    } else {
                        mv_webplayback_handler(State(state), axum::extract::Path(id)).await
                    }
                }
            };

            let r451 = call("451").await;
            assert_eq!(r451.status(), StatusCode::UNAVAILABLE_FOR_LEGAL_REASONS);
            let v = json_body(r451).await;
            assert_eq!(v["errorCode"], "REGION_UNAVAILABLE");
            assert_eq!(v["region"], "tr");
            assert_eq!(v["msg"], REGION_UNAVAILABLE_MV_MSG);

            let r429 = call("429").await;
            assert_eq!(r429.status(), StatusCode::TOO_MANY_REQUESTS);
            assert_eq!(r429.headers()[axum::http::header::RETRY_AFTER], "5");
            assert_eq!(json_body(r429).await["errorCode"], "UPSTREAM_RATE_LIMITED");

            let r503 = call("503").await;
            assert_eq!(r503.status(), StatusCode::SERVICE_UNAVAILABLE);
            assert_eq!(json_body(r503).await["errorCode"], "SESSION_EXPIRED");

            let r504 = call("504").await;
            assert_eq!(r504.status(), StatusCode::GATEWAY_TIMEOUT);
            assert_eq!(json_body(r504).await["errorCode"], "UPSTREAM_TIMEOUT");

            let r502 = call("502").await;
            assert_eq!(r502.status(), StatusCode::BAD_GATEWAY);
            let v = json_body(r502).await;
            assert_eq!(v["errorCode"], "UPSTREAM_ERROR");
            assert_eq!(v["msg"], "raw mv failure");
        }
        server.abort();
    }
}

