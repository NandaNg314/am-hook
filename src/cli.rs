use std::net::SocketAddr;
use std::time::Duration;

use clap::Parser;

use crate::state::Config;

#[derive(Parser, Debug, Clone)]
#[command(name = "am-hook", author, version, about = "Apple Music FairPlay HLS decryption: browser-side by default, optional server-side decrypting proxy (--hook)")]
pub struct Cli {
    /// Listen address (e.g. 0.0.0.0:8888 or 127.0.0.1:8888)
    #[arg(short, long, default_value = "0.0.0.0:8888")]
    pub listen: String,

    /// Optional port override (overrides port in listen address if specified)
    #[arg(short, long)]
    pub port: Option<u16>,

    /// URL of wrapper-lite key server
    #[arg(short, long, default_value = "http://127.0.0.1:12340")]
    pub wrapper_url: String,

    /// Max requests per second sent to wrapper-lite (any 1-second window); 0 = unlimited
    #[arg(long, default_value_t = 24)]
    pub wrapper_rate: u32,

    /// Max concurrent requests to wrapper-lite; 0 = unlimited
    #[arg(long, default_value_t = 24)]
    pub wrapper_concurrency: usize,

    /// Authorization header for wrapper-lite requests. A bare token is sent as
    /// "Bearer <token>"; a value with a scheme ("Bearer ...", "Basic ...") is sent as is.
    /// Not sent by default
    #[arg(long, env = "AM_HOOK_WRAPPER_AUTH", hide_env_values = true)]
    pub wrapper_auth: Option<String>,

    /// Max wrapper-lite requests relayed per client IP in any 60 seconds (/status not
    /// counted); further requests get HTTP 429 with Retry-After. 0 = unlimited
    #[arg(long, default_value_t = 0)]
    pub client_rate: u32,

    /// Max wrapper-lite requests relayed at once per client IP (/status not counted);
    /// further requests wait, so one visitor's burst cannot hold every
    /// --wrapper-concurrency permit. 0 = unlimited
    #[arg(long, default_value_t = 0)]
    pub client_concurrency: usize,

    /// Max amp-api proxy requests (/amp/*, /station/*; cache hits included) per client IP
    /// in any 60 seconds; further requests get HTTP 429 with Retry-After. Apple rate-limits
    /// this server's IP as a whole, so one visitor's flood would otherwise hit everyone.
    /// 0 = unlimited
    #[arg(long, default_value_t = 0)]
    pub amp_client_rate: u32,

    /// Max amp-api proxy requests handled at once per client IP; further requests wait.
    /// 0 = unlimited
    #[arg(long, default_value_t = 0)]
    pub amp_client_concurrency: usize,

    /// Request header holding the client IP, set by the local reverse proxy in front
    /// (e.g. X-Forwarded-For, X-Real-IP, CF-Connecting-IP; only read when the TCP peer is
    /// loopback, taking the rightmost valid IP of a comma-separated list).
    /// Default: the TCP peer address
    #[arg(long)]
    pub client_ip_header: Option<String>,

    /// Disable per-client rate/concurrency exemption for direct loopback connections
    /// (by default, local services connecting directly to 127.0.0.1/::1 without any
    /// proxy forwarding headers are exempt)
    #[arg(long)]
    pub no_exempt_loopback: bool,

    /// Enable server-side decryption: serve decrypted media m3u8 / media file URLs
    /// (for VLC, IDM, etc.). Off by default to save server bandwidth; the web UI
    /// then decrypts in the browser and the server only provides master m3u8 and
    /// decryption templates.
    #[arg(long)]
    pub hook: bool,

    /// Track context TTL in seconds since last access before eviction
    #[arg(long, default_value_t = 1800)]
    pub cache_ttl: u64,

    /// Decrypted segment in-memory LRU cache capacity in megabytes
    #[arg(long, default_value_t = 128)]
    pub lru_cache_mb: usize,

    /// Segments fetched and decrypted concurrently ahead of the one being sent
    #[arg(long, default_value_t = 4)]
    pub prefetch: usize,

    /// Seconds to wait for a track's decryption template before failing
    #[arg(long, default_value_t = 20)]
    pub template_timeout: u64,

    /// Seconds between keep-alive requests that keep the amp-api (catalog / search)
    /// connection warm while idle; 0 disables them
    #[arg(long, default_value_t = 30)]
    pub amp_keepalive: u64,

    /// amp-api response cache capacity in megabytes; 0 disables caching
    /// (identical concurrent requests are still merged)
    #[arg(long, default_value_t = 32)]
    pub amp_cache_mb: usize,

    /// Check for updates on startup
    #[arg(long)]
    pub check_update: bool,

    /// Automatically download and install updates if available
    #[arg(long)]
    pub auto_update: bool,
}

impl Cli {
    pub fn resolve_listen_addr(&self) -> Result<SocketAddr, String> {
        let mut addr: SocketAddr = self
            .listen
            .parse()
            .map_err(|e| format!("Invalid listen address '{}': {e}", self.listen))?;
        if let Some(port) = self.port {
            addr.set_port(port);
        }
        Ok(addr)
    }

    pub fn config(&self) -> Result<Config, String> {
        let wrapper_auth = match &self.wrapper_auth {
            Some(raw) => crate::wrapper::normalize_authorization(raw)?,
            None => None,
        };
        let client_ip_header = match &self.client_ip_header {
            Some(raw) => crate::limit::parse_ip_header(raw)?,
            None => None,
        };
        Ok(Config {
            wrapper_url: self.wrapper_url.trim_end_matches('/').to_string(),
            hook: self.hook,
            cache_ttl: Duration::from_secs(self.cache_ttl),
            prefetch: self.prefetch.max(1),
            template_timeout: Duration::from_secs(self.template_timeout),
            amp_keepalive: Duration::from_secs(self.amp_keepalive),
            amp_cache_mb: self.amp_cache_mb,
            wrapper_rate: self.wrapper_rate,
            wrapper_concurrency: self.wrapper_concurrency,
            wrapper_auth,
            client_rate: self.client_rate,
            client_concurrency: self.client_concurrency,
            amp_client_rate: self.amp_client_rate,
            amp_client_concurrency: self.amp_client_concurrency,
            client_ip_header,
            exempt_loopback: !self.no_exempt_loopback,
        })
    }
}
