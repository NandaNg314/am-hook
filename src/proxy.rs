use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::extract::State;
use axum::http::header::{self, ACCEPT_RANGES, CONTENT_LENGTH, CONTENT_RANGE, CONTENT_TYPE, RANGE};
use axum::http::{HeaderMap, HeaderValue, Method, Response, StatusCode, Uri};
use bytes::Bytes;
use futures::stream::{self, StreamExt, TryStreamExt};
use tracing::{debug, info, warn};

use am_mp4::{alac_track, decrypt_fragment_with_key, fixed_key, patch_init_segment, repair_alac_fragment};

use crate::m3u8::{
    is_charts_path, is_editorial_link, is_library_path, parse_album_link, parse_artist_link, parse_media_m3u8, parse_mv_link, parse_playlist_link,
    parse_post_link, parse_song_link, to_compat_playlist,
};
use crate::log;
use crate::monitor::ensure_template;
use crate::source::{self, SourceKind};
use crate::state::{is_allowed_cdn_url, AppState, KeyKind, Track};
use crate::ui::app_handler;

const M3U8_TYPE: &str = "application/vnd.apple.mpegurl; charset=utf-8";
const BYTERANGE_PARAM: &str = "hook=byterange";

/// 解密代理入口（URL 前缀式：`/` 后面拼接完整的源地址，由客户端指定要访问的 CDN 文件），
/// 只处理白名单内的请求，按文件名特征分流
pub async fn handle_proxy(State(state): State<Arc<AppState>>, method: Method, uri: Uri, headers: HeaderMap) -> Response<Body> {
    let path = uri.path().strip_prefix('/').unwrap_or(uri.path());

    // Apple Music 页面路径本身也是 "https://..."：歌曲 / MV / post / 专辑 / 歌单 / 艺人页、编辑页与资料库页都返回单页应用（见 app_handler）
    if parse_song_link(path).is_ok()
        || parse_mv_link(path).is_ok()
        || parse_post_link(path).is_ok()
        || parse_album_link(path).is_ok()
        || parse_playlist_link(path).is_ok()
        || parse_artist_link(path).is_ok()
        || is_editorial_link(path)
        || is_charts_path(path)
        || is_library_path(path)
    {
        return app_handler(headers).await;
    }

    // 服务端解密默认关闭（节省服务器流量），此时不代理任何 CDN 请求，解密由浏览器完成
    if !state.config.hook {
        return text(
            StatusCode::NOT_FOUND,
            "Server-side decryption is disabled. Start am-hook with --hook to enable media m3u8 / media file URLs.\n".into(),
        );
    }

    // `hook=byterange` 是给 am-hook 自己的参数（media m3u8 保留原始 BYTERANGE 写法），不转发给 CDN
    let mut byterange = false;
    let query: Vec<&str> = uri
        .query()
        .unwrap_or("")
        .split('&')
        .filter(|p| !p.is_empty())
        .filter(|p| {
            let hit = *p == BYTERANGE_PARAM;
            byterange |= hit;
            !hit
        })
        .collect();
    let mut target = source::normalize_url(path);
    if !query.is_empty() {
        target.push('?');
        target.push_str(&query.join("&"));
    }

    if !is_allowed_cdn_url(&target) {
        return text(StatusCode::FORBIDDEN, "Only Apple Music audio CDN URLs are supported.\n".into());
    }

    let kind = source::classify(source::filename(&target));
    // 请求结果由请求日志输出，这里只在 debug 级别补充 Range / UA
    debug!(%method, ?kind, file = source::filename(&target), range = ?headers.get(RANGE), ua = ?headers.get(header::USER_AGENT), "Proxy request");

    // 全局并发上限：许可一直持有到流式响应结束，避免无上限地拉取 CDN
    let permit = match acquire_hook_permit(&state).await {
        Ok(permit) => permit,
        Err(response) => return response,
    };

    let response = match kind {
        SourceKind::MasterPlaylist => forward(&state, method, &target, None, Some(M3U8_TYPE)).await,
        SourceKind::MediaPlaylist => handle_media_m3u8(&state, &target, byterange).await,
        SourceKind::MediaFile => handle_media_file(state.clone(), method, target, &headers).await,
        SourceKind::MediaSegment => handle_media_segment(state.clone(), method, &target, &headers).await,
        SourceKind::Other => forward(&state, method, &target, headers.get(RANGE), None).await,
    };
    hold_permit(response, permit)
}

/// 取得 `--hook` 代理的全局并发许可：抢不到最多等 10s，仍失败返回 503（不无限排队）
async fn acquire_hook_permit(state: &Arc<AppState>) -> Result<tokio::sync::OwnedSemaphorePermit, Response<Body>> {
    if let Ok(permit) = state.hook_semaphore.clone().try_acquire_owned() {
        return Ok(permit);
    }
    match tokio::time::timeout(Duration::from_secs(10), state.hook_semaphore.clone().acquire_owned()).await {
        Ok(Ok(permit)) => Ok(permit),
        Ok(Err(_)) => Err(text(StatusCode::SERVICE_UNAVAILABLE, "Proxy concurrency limiter closed\n".into())),
        Err(_) => Err(text(StatusCode::SERVICE_UNAVAILABLE, "Too many concurrent proxy requests, retry later\n".into())),
    }
}

/// 让响应体持有并发许可，直到流结束（或响应/连接被丢弃）。
/// 空 body（HEAD / 204 / 304）不包装，避免把它们变成 chunked 响应。
fn hold_permit(response: Response<Body>, permit: tokio::sync::OwnedSemaphorePermit) -> Response<Body> {
    let empty = matches!(response.status(), StatusCode::NO_CONTENT | StatusCode::NOT_MODIFIED)
        || response
            .headers()
            .get(CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.trim() == "0");
    if empty {
        drop(permit);
        return response;
    }
    let (parts, body) = response.into_parts();
    let stream = body.into_data_stream().map(move |chunk| {
        let _held = &permit;
        chunk
    });
    Response::from_parts(parts, Body::from_stream(stream))
}

/// 原样流式转发（master m3u8 与其他白名单文件）
async fn forward(
    state: &AppState,
    method: Method,
    target: &str,
    range: Option<&HeaderValue>,
    content_type: Option<&'static str>,
) -> Response<Body> {
    let mut req = state.cdn_client.request(method, target);
    if let Some(r) = range {
        req = req.header(RANGE, r);
    }
    let resp = match req.send().await {
        Ok(r) if r.status().is_redirection() => {
            return text(StatusCode::BAD_GATEWAY, "Upstream CDN redirected outside allowed domains\n".into());
        }
        Ok(r) => r,
        Err(e) => return text(StatusCode::BAD_GATEWAY, format!("Upstream request failed: {e}\n")),
    };

    let mut builder = Response::builder().status(resp.status());
    // Builder::header 是「追加」语义：若上游已带 Content-Type，再 append 会发出两个同名头。
    // 需要覆盖时跳过透传，只在最后设置一次。
    for name in [CONTENT_TYPE, CONTENT_LENGTH, CONTENT_RANGE, ACCEPT_RANGES, header::LAST_MODIFIED, header::ETAG] {
        if content_type.is_some() && name == CONTENT_TYPE {
            continue;
        }
        if let Some(v) = resp.headers().get(&name) {
            builder = builder.header(name, v);
        }
    }
    if let Some(ct) = content_type {
        builder = builder.header(CONTENT_TYPE, ct);
    }
    finish_response(builder, Body::from_stream(resp.bytes_stream()))
}

async fn fetch_text(state: &AppState, url: &str) -> Result<String, String> {
    let resp = state.cdn_client.get(url).send().await.map_err(|e| format!("Failed to fetch {url}: {e}"))?;
    let status = resp.status();
    if status.is_redirection() {
        return Err(format!("Upstream CDN redirected outside allowed domains for {url}"));
    }
    if !status.is_success() {
        return Err(format!("Upstream returned HTTP {status} for {url}"));
    }
    resp.text().await.map_err(|e| format!("Failed to read {url}: {e}"))
}

/// 注册（或复用已存在的）轨道并立即触发模板拉取
async fn register_track(state: &Arc<AppState>, track: Track) -> Result<Arc<Track>, String> {
    let fileuri = track.fileuri.clone();
    let track = state.get_or_init_track(&fileuri, || async { Ok(track) }).await?;
    ensure_templates(state, &track);
    Ok(track)
}

/// 轨道注册失败时的统一响应（502 + 日志，绝不 panic）
fn track_init_failed(error: String) -> Response<Body> {
    warn!(error, "Failed to register track");
    text(StatusCode::BAD_GATEWAY, format!("Failed to register track: {error}\n"))
}

/// 为轨道的所有密钥槽位触发模板拉取：首个密钥沿用后台监控的路径，其余（多密钥轮换）
/// 在这里补齐，同一槽位并发只发一次请求。
fn ensure_templates(state: &Arc<AppState>, track: &Arc<Track>) {
    ensure_template(state, track);
    if track.adam_id.is_empty() {
        return;
    }
    for slot in track.keys.iter().skip(1) {
        if !slot.begin_fetch() {
            continue;
        }
        let (state, track, slot) = (state.clone(), track.clone(), slot.clone());
        tokio::spawn(async move {
            match state.wrapper.fetch_key_template(&track.adam_id, slot.uri()).await {
                Ok(template) => {
                    slot.set_template(template);
                    slot.end_fetch(true);
                    info!(adam_id = %track.adam_id, uri = %slot.uri(), "Rotated key template ready");
                }
                Err(error) => {
                    let retry_in = slot.end_fetch(false);
                    warn!(adam_id = %track.adam_id, uri = %slot.uri(), error = %error, ?retry_in, "Rotated key template fetch failed");
                }
            }
        });
    }
}

/// Media m3u8：补齐轨道信息，返回去掉加密标记的 m3u8。
/// 默认输出通用写法（每段独立 URL）；`byterange` 时保留原始的 EXT-X-MAP + BYTERANGE 写法。
async fn handle_media_m3u8(state: &Arc<AppState>, target: &str, byterange: bool) -> Response<Body> {
    let raw = match fetch_text(state, target).await {
        Ok(t) => t,
        Err(e) => return text(StatusCode::BAD_GATEWAY, format!("{e}\n")),
    };
    let (track, cleaned) = match parse_media_m3u8(target, &raw) {
        Ok(v) => v,
        Err(e) => return text(StatusCode::BAD_GATEWAY, format!("Failed to parse media m3u8: {e}\n")),
    };
    info!(
        adam_id = %track.adam_id, uri = %track.uri, fileuri = %track.fileuri,
        range1 = %track.range1, segments = track.segments.len(), "Media m3u8 parsed"
    );
    if let Err(e) = register_track(state, track).await {
        return track_init_failed(e);
    }

    let body = if byterange { cleaned } else { to_compat_playlist(&cleaned) };
    finish_response(Response::builder().header(CONTENT_TYPE, M3U8_TYPE), Body::from(body))
}

/// 取得 media file 对应的轨道：优先内存，其次拉取对应 m3u8 补齐（并发请求只拉一次）
async fn resolve_track(state: &Arc<AppState>, target: &str) -> Result<Arc<Track>, String> {
    let fileuri = source::filename(target);
    let track = state
        .get_or_init_track(fileuri, || async {
            let m3u8_url = source::media_file_to_playlist_url(target);
            info!(%m3u8_url, "Track unknown, fetching media m3u8");
            let raw = fetch_text(state, &m3u8_url).await?;
            Ok(parse_media_m3u8(&m3u8_url, &raw)?.0)
        })
        .await?;
    ensure_templates(state, &track);
    Ok(track)
}

/// Media file：按 Range 映射到 segment，拉取、解密并流式返回
async fn handle_media_file(state: Arc<AppState>, method: Method, target: String, headers: &HeaderMap) -> Response<Body> {
    let track = match resolve_track(&state, &target).await {
        Ok(t) => t,
        Err(e) => return text(StatusCode::BAD_GATEWAY, format!("Failed to resolve track: {e}\n")),
    };
    let total = track.total_size;

    let (start, end, partial) = match parse_range(headers.get(RANGE), total) {
        Some(r) => r,
        None => {
            return finish_response(
                Response::builder()
                    .status(StatusCode::RANGE_NOT_SATISFIABLE)
                    .header(CONTENT_RANGE, format!("bytes */{total}")),
                Body::empty(),
            );
        }
    };

    let mut builder = Response::builder()
        .header(CONTENT_TYPE, "video/mp4")
        .header(ACCEPT_RANGES, "bytes")
        .header(CONTENT_LENGTH, end - start + 1);
    builder = if partial {
        builder.status(StatusCode::PARTIAL_CONTENT).header(CONTENT_RANGE, format!("bytes {start}-{end}/{total}"))
    } else {
        builder.status(StatusCode::OK)
    };
    if method == Method::HEAD {
        return finish_response(builder, Body::empty());
    }

    let segs = track.segments_overlapping(start, end);

    // 请求区间内若存在需要轨道模板的分片且其模板尚未就绪，先等模板，失败时返回明确错误码。
    // 不能按分片下标判断：固定密钥 / 明文分片不需要轨道模板，等它只会白等 20 秒再 504；
    // 多密钥轮换时还要按各分片自己的密钥槽位分别等待。
    let mut pending_keys: Vec<u8> = track.segments[segs.clone()]
        .iter()
        .filter(|s| s.key == KeyKind::Track)
        .map(|s| s.key_index)
        .collect();
    pending_keys.sort_unstable();
    pending_keys.dedup();
    for key_index in pending_keys {
        if track.template_for(key_index).is_some() {
            continue;
        }
        if let Err(e) = track.wait_template_for(key_index, state.config.template_timeout).await {
            return text(StatusCode::GATEWAY_TIMEOUT, format!("Decryption template not ready: {e}\n"));
        }
    }

    // 播放器逐段请求时，预热下一个 segment
    if partial {
        spawn_readahead(&state, &track, &target, segs.end);
    }

    let prefetch = state.config.prefetch.max(1);
    let body = stream::iter(segs)
        .map(move |idx| {
            let (state, track, target) = (state.clone(), track.clone(), target.clone());
            async move {
                let data = load_segment(&state, &track, &target, idx).await?;
                let seg = track.segments[idx];
                let lo = usize::try_from(start.saturating_sub(seg.offset)).unwrap_or(usize::MAX).min(data.len());
                let hi = usize::try_from(end.saturating_add(1).min(seg.end()).saturating_sub(seg.offset))
                    .unwrap_or(data.len())
                    .min(data.len())
                    .max(lo);
                Ok::<_, String>(data.slice(lo..hi))
            }
        })
        // 顺序输出，同时最多并发 prefetch 个 segment；客户端断开时整个流被丢弃，未完成的拉取随之取消
        .buffered(prefetch)
        .inspect_err(|e| warn!(error = %e, "Aborting media file stream"))
        .map_err(std::io::Error::other);

    finish_response(builder, Body::from_stream(body))
}

/// 通用 m3u8 的独立分片：init 段 + 第 idx 个 frag 拼接返回，播放器可逐段单独解码
async fn handle_media_segment(state: Arc<AppState>, method: Method, target: &str, headers: &HeaderMap) -> Response<Body> {
    let Some((file_target, idx)) = source::segment_to_media_file_url(target) else {
        return text(StatusCode::NOT_FOUND, "Invalid segment URL\n".into());
    };
    let track = match resolve_track(&state, &file_target).await {
        Ok(t) => t,
        Err(e) => return text(StatusCode::BAD_GATEWAY, format!("Failed to resolve track: {e}\n")),
    };
    if idx == 0 || idx >= track.segments.len() {
        return text(StatusCode::NOT_FOUND, format!("Segment {idx} out of range\n"));
    }

    // box 替换保持字节长度不变，无需解密即可得知总长
    let total = track.segments[0].length.saturating_add(track.segments[idx].length);
    let Some((start, end, partial)) = parse_range(headers.get(RANGE), total) else {
        return finish_response(
            Response::builder()
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(CONTENT_RANGE, format!("bytes */{total}")),
            Body::empty(),
        );
    };

    let mut builder = Response::builder()
        .header(CONTENT_TYPE, "video/mp4")
        .header(ACCEPT_RANGES, "bytes")
        .header(CONTENT_LENGTH, end - start + 1);
    builder = if partial {
        builder.status(StatusCode::PARTIAL_CONTENT).header(CONTENT_RANGE, format!("bytes {start}-{end}/{total}"))
    } else {
        builder.status(StatusCode::OK)
    };
    if method == Method::HEAD {
        return finish_response(builder, Body::empty());
    }

    spawn_readahead(&state, &track, &file_target, idx + 1);
    let loaded = tokio::try_join!(
        load_segment(&state, &track, &file_target, 0),
        load_segment(&state, &track, &file_target, idx)
    );
    let (init, frag) = match loaded {
        Ok(v) => v,
        Err(e) => return text(StatusCode::BAD_GATEWAY, format!("Failed to load segment {idx}: {e}\n")),
    };
    let mut data = Vec::with_capacity(init.len().saturating_add(frag.len()));
    data.extend_from_slice(&init);
    data.extend_from_slice(&frag);
    let Ok(lo) = usize::try_from(start) else {
        return text(StatusCode::BAD_GATEWAY, "Segment offset out of range\n".into());
    };
    let Some(hi) = usize::try_from(end).ok().and_then(|e| e.checked_add(1)) else {
        return text(StatusCode::BAD_GATEWAY, "Segment range overflow\n".into());
    };
    if lo > hi || hi > data.len() {
        return text(StatusCode::BAD_GATEWAY, "Segment length mismatch\n".into());
    }
    let data = Bytes::from(data).slice(lo..hi);
    finish_response(builder, Body::from(data))
}

fn spawn_readahead(state: &Arc<AppState>, track: &Arc<Track>, target: &str, idx: usize) {
    if idx >= track.segments.len() || state.segments.contains(&(track.fileuri.clone(), idx)) {
        return;
    }
    // 预读属于尽力而为的优化：槽位已满时直接跳过，不堆积无界后台任务与并发拉流
    let Ok(permit) = state.readahead_semaphore.clone().try_acquire_owned() else {
        debug!(idx, "Readahead skipped: concurrency limit reached");
        return;
    };
    let (state, track, target) = (state.clone(), track.clone(), target.to_string());
    tokio::spawn(async move {
        let _permit = permit;
        if let Err(e) = load_segment(&state, &track, &target, idx).await {
            debug!(idx, error = %e, "Readahead failed");
        }
    });
}

/// 取得解密后的 segment：命中缓存直接返回，否则下载 + 解密（同一 segment 并发只做一次）
async fn load_segment(state: &AppState, track: &Arc<Track>, target: &str, idx: usize) -> Result<Bytes, String> {
    if idx == 0 { return load_init(state, track, target).await; }
    state
        .segments
        .get_or_load((track.fileuri.clone(), idx), || async {
            let seg = track.segments[idx];
            // 下载与等待模板并行；按该分片实际声明的 EXT-X-KEY 取对应密钥槽位的模板
            let (raw, init, tmpl) = tokio::try_join!(download(state, target, seg.offset, seg.length), load_init(state, track, target), async {
                if seg.key == KeyKind::Track {
                    track.wait_template_for(seg.key_index, state.config.template_timeout).await.map(Some)
                } else {
                    Ok(None)
                }
            })?;

            // 解密是 CPU 密集操作（内部用 temari 线程池并行），不能占用 async worker
            let out = tokio::task::spawn_blocking(move || {
                let mut out = match (seg.key, tmpl) {
                    (KeyKind::None, _) => raw.to_vec(),
                    (KeyKind::Fixed, _) => decrypt_fragment_with_key(&raw, fixed_key())?,
                    (KeyKind::Track, Some(t)) => decrypt_fragment_with_key(&raw, &t)?,
                    (KeyKind::Track, None) => {
                        return Err(format!("decryption template missing for segment {idx} (key #{})", seg.key_index));
                    }
                };
                if let Some(codec) = alac_track(&init) { repair_alac_fragment(&mut out, &codec)?; }
                Ok::<_, String>(out)
            })
            .await
            .map_err(|e| format!("Decrypt task failed: {e}"))??;
            debug!(fileuri = %track.fileuri, idx, bytes = out.len(), "Segment decrypted");
            Ok(Bytes::from(out))
        })
        .await
}

async fn load_init(state: &AppState, track: &Track, target: &str) -> Result<Bytes, String> {
    track.init.get_or_try_init(|| async {
        let seg = track.segments.first().ok_or("Track has no init segment")?;
        let raw = download(state, target, seg.offset, seg.length).await?;
        // EXT-X-MAP 处已经声明了密钥时，init 段在实际流中仍是明文（moov 不参与 SAMPLE-AES）。
        // 若字节形态不是合法的 fMP4 box，说明 init 真的被加密了：明确报错，而不是当明文继续走。
        if track.init_key != KeyKind::None && !looks_like_plain_mp4(&raw) {
            return Err(format!(
                "EXT-X-MAP init segment looks encrypted (key={:?}), encrypted init segments are not supported",
                track.init_key
            ));
        }
        Ok(Bytes::from(patch_init_segment(&raw)))
    }).await.cloned()
}

/// 明文的 fMP4 init 一定以 `ftyp` / `styp` / `moov` 等 box 开头（前 4 字节为大端长度）
fn looks_like_plain_mp4(raw: &[u8]) -> bool {
    const BOXES: [&[u8]; 7] = [b"ftyp", b"styp", b"moov", b"free", b"skip", b"wide", b"mdat"];
    let Some(header) = raw.get(..8) else {
        return false;
    };
    let size = u32::from_be_bytes([header[0], header[1], header[2], header[3]]) as usize;
    size >= 8 && BOXES.iter().any(|b| *b == &header[4..8])
}

async fn download(state: &AppState, url: &str, offset: u64, length: u64) -> Result<Bytes, String> {
    if length == 0 {
        return Err(format!("Invalid zero-length segment @{offset}"));
    }
    let range_end = offset
        .checked_add(length - 1)
        .ok_or_else(|| format!("Segment @{offset} range overflow"))?;
    let resp = state
        .cdn_client
        .get(url)
        .header(RANGE, format!("bytes={offset}-{range_end}"))
        .send()
        .await
        .map_err(|e| format!("Failed to download segment: {e}"))?;
    let status = resp.status();
    if status.is_redirection() {
        return Err(format!("Upstream CDN redirected outside allowed domains for segment @{offset}"));
    }
    if !status.is_success() {
        return Err(format!("Upstream returned HTTP {status} for segment @{offset}"));
    }

    // 上游忽略 Range 返回 200 时整个文件是 40–80 MB：不能先 bytes() 收全量，
    // 只流式读到 offset + length 为止（读到就断开，剩余部分丢弃）。
    let full_body = status == StatusCode::OK;
    if full_body {
        if let Some(total) = resp.content_length() {
            let need = offset.saturating_add(length);
            if total < need {
                return Err(format!("Segment @{offset} truncated 200 OK body: Content-Length {total} expected at least {need}"));
            }
        }
    }
    let stop_at = if full_body { offset.checked_add(length).ok_or_else(|| format!("Segment @{offset} range overflow"))? } else { length };
    let mut buf = Vec::with_capacity(usize::try_from(length.min(1 << 20)).unwrap_or(0));
    let mut stream = resp.bytes_stream();
    let mut read = 0u64;
    while read < stop_at {
        let Some(chunk) = stream.next().await else { break };
        let chunk = chunk.map_err(|e| format!("Failed to read segment: {e}"))?;
        let take = usize::try_from((stop_at - read).min(chunk.len() as u64)).unwrap_or(0);
        buf.extend_from_slice(&chunk[..take]);
        read += take as u64;
    }
    drop(stream);
    let mut body = Bytes::from(buf);

    if full_body {
        // 200 全量响应：自行截取 [offset, offset+length)
        let start = usize::try_from(offset).map_err(|_| format!("Segment @{offset} offset out of range"))?;
        if body.len() <= start {
            return Err(format!("Segment @{offset} truncated 200 OK body: got {} expected at least {}", body.len(), offset + length));
        }
        body = body.slice(start..);
    }
    if body.len() as u64 != length {
        if full_body {
            return Err(format!("Segment @{offset} truncated 200 OK body: got {} expected at least {}", read, offset + length));
        }
        return Err(format!("Segment @{offset} size mismatch: got {} expected {length}", body.len()));
    }
    Ok(body)
}

/// 解析单段 Range，返回 (start, end 闭区间, 是否部分响应)。
/// - 无法识别/多段/语法畸形 → 按规范忽略，返回整个文件；
/// - 语法合法但确实越界 → None（调用方回 416 + Content-Range: bytes */total）。
fn parse_range(header: Option<&HeaderValue>, total: u64) -> Option<(u64, u64, bool)> {
    let full = Some((0, total.saturating_sub(1), false));
    let Some(spec) = header.and_then(|v| v.to_str().ok()).and_then(|s| s.trim().strip_prefix("bytes=")) else {
        return full;
    };
    if spec.contains(',') {
        return full;
    }
    let Some((a, b)) = spec.split_once('-') else { return full };
    let (a, b) = (a.trim(), b.trim());
    // "bytes=-" 既无起点也无终点，视为畸形头，忽略
    if a.is_empty() && b.is_empty() {
        return full;
    }
    if total == 0 {
        return None;
    }
    let (start, end) = if a.is_empty() {
        let Ok(n) = b.parse::<u64>() else { return full };
        if n == 0 {
            return None;
        }
        (total.saturating_sub(n), total - 1)
    } else {
        let Ok(start) = a.parse::<u64>() else { return full };
        let end = if b.is_empty() {
            total - 1
        } else {
            match b.parse::<u64>() {
                Ok(v) => v.min(total - 1),
                Err(_) => return full,
            }
        };
        (start, end)
    };
    (start <= end && start < total).then_some((start, end, true))
}

fn finish_response(builder: axum::http::response::Builder, body: Body) -> Response<Body> {
    builder.body(body).unwrap_or_else(|e| {
        warn!(error = %e, "Failed to build HTTP response");
        Response::new(Body::empty())
    })
}

fn text(status: StatusCode, body: String) -> Response<Body> {
    let note = body.trim_end().to_owned();
    let response = finish_response(
        Response::builder()
            .status(status)
            .header(CONTENT_TYPE, "text/plain; charset=utf-8"),
        Body::from(body),
    );
    log::note(response, note)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_range() {
        let h = |s: &'static str| HeaderValue::from_static(s);
        assert_eq!(parse_range(Some(&h("bytes=0-499")), 1000), Some((0, 499, true)));
        assert_eq!(parse_range(Some(&h("bytes=500-")), 1000), Some((500, 999, true)));
        assert_eq!(parse_range(Some(&h("bytes=-100")), 1000), Some((900, 999, true)));
        assert_eq!(parse_range(Some(&h("bytes=900-5000")), 1000), Some((900, 999, true)));
        assert_eq!(parse_range(Some(&h("bytes=0-1,5-6")), 1000), Some((0, 999, false)));
        assert_eq!(parse_range(Some(&h("bytes=1000-")), 1000), None);
        assert_eq!(parse_range(Some(&h("bytes=5-2")), 1000), None);
        assert_eq!(parse_range(None, 1000), Some((0, 999, false)));
    }

    #[tokio::test]
    async fn test_proxy_ssrf_whitelist_rejects_bypass() {
        let state = Arc::new(AppState::new("http://127.0.0.1:12340".into(), 60, 1));
        for bad in [
            "/http://127.0.0.1:12340/status?aod.itunes.apple.com/itunes-assets/",
            "/https://evil.com/aod.itunes.apple.com/itunes-assets/x.m3u8",
            "/http://aod.itunes.apple.com/itunes-assets/x.m3u8",
            "/https://aod.itunes.apple.com:8443/itunes-assets/x.m3u8",
            "/https://user@aod.itunes.apple.com/itunes-assets/x.m3u8",
        ] {
            let uri: Uri = bad.parse().unwrap();
            let resp = handle_proxy(State(state.clone()), Method::GET, uri, HeaderMap::new()).await;
            assert_eq!(resp.status(), StatusCode::FORBIDDEN, "expected 403 for {bad}");
        }
    }

    #[tokio::test]
    async fn test_download_rejects_short_200_ok_without_panic() {
        let app = axum::Router::new().route("/seg", axum::routing::get(|| async { "0123456789" }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let state = AppState::new("http://127.0.0.1:12340".into(), 60, 1);
        let err = download(&state, &format!("http://{addr}/seg"), 8, 5).await.unwrap_err();
        assert!(err.contains("truncated 200 OK body"), "got {err}");
        server.abort();
    }

    /// CDN 忽略 Range 返回 200 全量时，只截取需要的区间
    #[tokio::test]
    async fn test_download_slices_full_200_body() {
        let app = axum::Router::new().route("/seg", axum::routing::get(|| async { "0123456789abcdefghij" }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let state = AppState::new("http://127.0.0.1:12340".into(), 60, 1);
        let bytes = download(&state, &format!("http://{addr}/seg"), 8, 4).await.unwrap();
        assert_eq!(&bytes[..], b"89ab");
        server.abort();
    }

    /// 200 全量响应不能先收进内存：读够 offset+length 就停（后面的 chunk 永远不会结束）
    #[tokio::test]
    async fn test_download_200_ok_stops_reading_after_needed_range() {
        let app = axum::Router::new().route(
            "/seg",
            axum::routing::get(|| async {
                let chunks = futures::stream::iter(vec![Ok::<Bytes, std::io::Error>(Bytes::from_static(b"01234567"))])
                    .chain(futures::stream::pending());
                Response::new(Body::from_stream(chunks))
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let state = AppState::new("http://127.0.0.1:12340".into(), 60, 1);
        let got = tokio::time::timeout(Duration::from_secs(5), download(&state, &format!("http://{addr}/seg"), 0, 8)).await;
        let bytes = got.expect("must stop after the needed range instead of reading the whole body").unwrap();
        assert_eq!(&bytes[..], b"01234567");
        server.abort();
    }

    #[test]
    fn test_looks_like_plain_mp4() {
        assert!(looks_like_plain_mp4(b"\x00\x00\x00\x18ftypmp42"));
        assert!(looks_like_plain_mp4(b"\x00\x00\x00\x08moov"));
        assert!(!looks_like_plain_mp4(b""), "空 body 不是合法 box");
        assert!(!looks_like_plain_mp4(b"\x00\x00\x00\x04free"), "box size < 8");
        assert!(!looks_like_plain_mp4(&[0xAB; 64]), "加密后的字节不是合法 box 头");
    }

    /// 轨道注册失败必须返回 502（旧实现会 panic）
    #[tokio::test]
    async fn test_register_track_error_returns_502() {
        let resp = track_init_failed("track init failed".into());
        assert_eq!(resp.status(), StatusCode::BAD_GATEWAY);
    }

    /// 并发许可挂在 body 上：响应头与 body 原样透传
    #[tokio::test]
    async fn test_hold_permit_preserves_response() {
        let state = Arc::new(AppState::new("http://127.0.0.1:12340".into(), 60, 1));
        let permit = match acquire_hook_permit(&state).await {
            Ok(permit) => permit,
            Err(_) => panic!("permit must be available"),
        };
        assert_eq!(state.hook_semaphore.available_permits(), crate::state::HOOK_MAX_CONCURRENCY - 1);
        let response = Response::builder()
            .header(CONTENT_LENGTH, "5")
            .body(Body::from("hello"))
            .expect("response");
        let response = hold_permit(response, permit);
        assert_eq!(response.headers()[CONTENT_LENGTH], "5");
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
        assert_eq!(&bytes[..], b"hello");
        assert_eq!(state.hook_semaphore.available_permits(), crate::state::HOOK_MAX_CONCURRENCY, "body 读完后许可归还");
    }

    #[tokio::test]
    async fn test_hook_permit_closed_limiter_returns_503() {
        let state = Arc::new(AppState::new("http://127.0.0.1:12340".into(), 60, 1));
        state.hook_semaphore.close();
        let response = acquire_hook_permit(&state).await.err().expect("closed limiter must fail");
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    }

    #[tokio::test]
    async fn test_spawn_readahead_respects_bounded_semaphore() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let hits = Arc::new(AtomicUsize::new(0));
        let counter = hits.clone();
        let app = axum::Router::new().route(
            "/seg",
            axum::routing::get(move || {
                let counter = counter.clone();
                async move {
                    counter.fetch_add(1, Ordering::SeqCst);
                    "0123456789abcdef"
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let state = Arc::new(AppState::new("http://127.0.0.1:12340".into(), 60, 1));
        let track = Arc::new(Track::new(
            "123".into(),
            String::new(),
            "test_m.mp4".into(),
            "8@8".into(),
            vec![
                crate::state::Segment { offset: 0, length: 8, key: KeyKind::None, key_index: 0 },
                crate::state::Segment { offset: 8, length: 8, key: KeyKind::None, key_index: 0 },
            ],
        ));
        let target = format!("http://{addr}/seg");

        // 占满全部预读槽位后，spawn_readahead 必须直接跳过，不触发任何上游请求
        let held = state
            .readahead_semaphore
            .clone()
            .acquire_many_owned(crate::state::READAHEAD_MAX_CONCURRENCY as u32)
            .await
            .unwrap();
        spawn_readahead(&state, &track, &target, 1);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(hits.load(Ordering::SeqCst), 0, "saturated readahead semaphore must drop readahead");

        // 释放槽位后可正常发起预读，并缓存到 segments
        drop(held);
        spawn_readahead(&state, &track, &target, 1);
        tokio::time::timeout(Duration::from_secs(2), async {
            while !state.segments.contains(&(track.fileuri.clone(), 1)) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("readahead should complete once semaphore permits are free");
        assert!(hits.load(Ordering::SeqCst) >= 1);
        assert_eq!(state.readahead_semaphore.available_permits(), crate::state::READAHEAD_MAX_CONCURRENCY);
        server.abort();
    }
}
