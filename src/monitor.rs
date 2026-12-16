use std::sync::Arc;
use std::time::Duration;

use tracing::{info, warn};

use crate::state::{AppState, Track};

/// Return freed glibc arena memory to the OS. Long-lived tokio blocking threads
/// each grow their own arena, and glibc keeps the high-water mark indefinitely
/// without an explicit trim, inflating RSS far above the configured caches.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn trim_heap() {
    extern "C" {
        fn malloc_trim(pad: usize) -> i32;
    }
    // SAFETY: malloc_trim(0) is a glibc allocator maintenance call with no preconditions.
    unsafe {
        malloc_trim(0);
    }
}

/// 每 60 秒归还一次已释放的堆内存；非 glibc 平台无操作。
fn trim_heap_if_supported() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    trim_heap();
}

/// adamId 与 uri 补齐后立即向 wrapper-lite 请求模板（去重，失败按退避重试）
pub fn ensure_template(state: &Arc<AppState>, track: &Arc<Track>) {
    if !track.begin_fetch() {
        return;
    }
    let state = state.clone();
    let track = track.clone();
    tokio::spawn(async move {
        match state.wrapper.fetch_key_template(&track.adam_id, &track.uri).await {
            Ok(tmpl) => {
                track.set_template(tmpl);
                track.end_fetch(true);
                info!(adam_id = %track.adam_id, fileuri = %track.fileuri, "Decryption template ready");
            }
            Err(e) => {
                let retry_in = track.end_fetch(false);
                warn!(adam_id = %track.adam_id, uri = %track.uri, error = %e, ?retry_in, "Template fetch failed");
            }
        }
    });
}

/// 全局监控：为缺模板的轨道补拉（含失败重试），并按 TTL 淘汰长期未访问的轨道。
/// 新轨道在创建时已立即触发拉取，这里只负责兜底，因此 1s 周期足够。
pub async fn run_background_monitor(state: Arc<AppState>) {
    let mut ticker = tokio::time::interval(Duration::from_secs(1));
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut ticks = 0u32;
    loop {
        ticker.tick().await;
        for track in state.tracks() {
            ensure_template(&state, &track);
        }
        let evicted = state.evict_expired();
        if evicted > 0 {
            info!(evicted, "Evicted expired track contexts");
        }
        ticks = ticks.wrapping_add(1);
        if ticks % 60 == 0 {
            trim_heap_if_supported();
        }
    }
}
