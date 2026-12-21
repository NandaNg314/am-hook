/**
 * utils/mvTransfer.mjs
 *
 * Apple Music MV (music video) cloud transfer core module.
 *
 * Pure ESM, Node built-ins only (node:fs / node:path / node:crypto / node:child_process / node:util):
 *   1. isAllowedAppleMediaUrl   — SSRF guard for every media URL we fetch (Apple CDN only, or same-origin mock)
 *   2. parseMvMaster / parseMvMedia — HLS MV master & media playlist parsers (isomorphic to src/ui/mv-hls.mjs)
 *   3. selectMvTracks / buildMvPresets — track selection by quality + TG bot quality tiers
 *   4. createMediaWasmSession   — PlayReady CDM + fMP4 decrypt via the repo's bundled src/ui/media.wasm
 *   5. downloadAndDecryptMvTrack — bounded-concurrency streaming fetch + in-order decrypt + disk write
 *   6. downloadDirectVideo      — plain progressive MP4 (Apple "post" assets) streaming download
 *   7. muxMvToMp4               — ffmpeg -c copy mux, tags, cover, ffprobe validation, TG thumbnail
 *   8. processMvDownload        — high-level orchestrator used by cloud-service.mjs
 *
 * Notes / traps:
 *   - The PlayReady WASM module is compiled once (cached WebAssembly.Module) but every task gets its own
 *     WebAssembly.Instance, because the Rust CDM/stream state lives in instance thread-local storage.
 *   - WASM memory can grow, which detaches any previously created TypedArray view: every memory access
 *     creates a fresh `new Uint8Array(wasm.memory.buffer)`.
 *   - media_license already closes the CDM session in Rust on success; media_close_session is only
 *     called when we never reached media_license (challenge ok, license fetch or parse failed).
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** Default bundled PlayReady WASM binary (compiled from crates/am-media-wasm). */
export const MV_DEFAULT_WASM_PATH = path.resolve(__dirname, '../src/ui/media.wasm');

const MV_USER_AGENT = 'AM';
const MV_PLAYLIST_TIMEOUT_MS = 30000;
const MV_SEGMENT_TIMEOUT_MS = 60000;
const MV_SEGMENT_RETRIES = 2;
const MV_MAX_BYTES_DEFAULT = 2 * 1024 * 1024 * 1024; // 2GB
const MV_MAX_PLAYLIST_BYTES = 8 * 1024 * 1024;

/* ==================== 1. SSRF guard ==================== */

const APPLE_SUFFIXES = ['.apple.com', '.mzstatic.com', '.cdn-apple.com'];

/**
 * Only https URLs on apple.com / mzstatic.com / cdn-apple.com (no userinfo), or a URL sharing
 * the origin of `hookBase` (used for local test mocks and the local hook gateway).
 * @param {string} rawUrl
 * @param {string} [hookBase] e.g. http://127.0.0.1:31408
 * @returns {boolean}
 */
export function isAllowedAppleMediaUrl(rawUrl, hookBase) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return false;
  }
  if (u.username || u.password) return false;

  if (hookBase) {
    try {
      const base = new URL(hookBase);
      if (u.origin === base.origin) return true;
    } catch {}
  }

  if (u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase();
  if (!host) return false;
  if (host === 'apple.com' || host === 'mzstatic.com' || host === 'cdn-apple.com') return true;
  return APPLE_SUFFIXES.some((s) => host.endsWith(s));
}

function assertAllowedMediaUrl(rawUrl, hookBase) {
  const url = String(rawUrl || '');
  if (!isAllowedAppleMediaUrl(url, hookBase)) {
    const err = new Error(`Blocked non-Apple media URL: ${url.slice(0, 160)}`);
    err.code = 'MV_BLOCKED_URL';
    throw err;
  }
  return url;
}

/* ==================== 2. HLS parsing ==================== */

/** Parse an HLS attribute list (`KEY=value,KEY="quoted,value"`) into a plain object (upper-case keys). */
export function parseHlsAttributes(value) {
  const result = {};
  const re = /([A-Z0-9-]+)=(?:"([^"]*)"|([^,]*))(?:,|$)/g;
  for (const m of String(value || '').matchAll(re)) result[m[1]] = m[2] ?? m[3];
  return result;
}

function resolveHlsUri(uri, base) {
  const baseUrl = new URL(base);
  const u = new URL(uri, baseUrl);
  // Apple's mvod CDN signs media playlists with a directory-scoped ?accessKey=... token;
  // relative init/segment URIs omit the query string and fail with 403 unless inherited.
  if (u.origin === baseUrl.origin && !u.search && baseUrl.search) u.search = baseUrl.search;
  return u.href;
}

function videoHeightOf(track) {
  const fromRes = Number(String(track.resolution || '').split('x')[1]) || 0;
  return fromRes;
}

function videoWidthOf(track) {
  const fromRes = Number(String(track.resolution || '').split('x')[0]) || 0;
  return fromRes;
}

function isDolbyVisionCodecs(codecs) {
  return /(^|,)\s*dv(h1|he|av|he|h1)/i.test(String(codecs || '')) || /(^|,)\s*(dvh1|dvhe)/i.test(String(codecs || ''));
}

function videoRangeLabel(track) {
  const codecs = String(track.codecs || '');
  if (/(^|,)\s*(dvh1|dvhe)/i.test(codecs)) return 'Dolby Vision';
  const range = String(track.videoRange || '').toUpperCase();
  if (range === 'PQ') return 'HDR10';
  if (range === 'HLG') return 'HLG';
  return '';
}

function isHdrTrack(track) {
  const range = String(track.videoRange || '').toUpperCase();
  if (range === 'PQ' || range === 'HLG') return true;
  return /(^|,)\s*(dvh1|dvhe)/i.test(String(track.codecs || ''));
}

function audioCodecOf(a) {
  return String(a.codec || '');
}

function isAtmosAudio(a) {
  const codec = audioCodecOf(a);
  if (/^ec-3/i.test(codec)) return true;
  if (/atmos/i.test(String(a.name || '')) || /atmos/i.test(String(a.groupId || '')) || /atmos/i.test(String(a.language || ''))) return true;
  // CHANNELS="16/JOC" style lists sometimes appear in master playlists
  if (/joc/i.test(String(a.channels || ''))) return true;
  return false;
}

/**
 * Parse an HLS master playlist for an Apple Music video.
 * @param {string} masterBody
 * @param {string} masterUrl
 * @returns {{videos: Array, audios: Array, captions: Array}}
 */
export function parseMvMaster(masterBody, masterUrl) {
  const text = String(masterBody || '');
  if (!text.trimStart().startsWith('#EXTM3U')) throw new Error('Invalid HLS master playlist');
  const base = String(masterUrl || '');
  const videos = [];
  const audios = [];
  const captions = [];
  let pending = null;

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-MEDIA:')) {
      const a = parseHlsAttributes(line.slice(13));
      if (a.TYPE === 'AUDIO' && a.URI) {
        let url = '';
        try { url = resolveHlsUri(a.URI, base); } catch { continue; }
        audios.push({
          groupId: a['GROUP-ID'] || '',
          name: a.NAME || '',
          language: a.LANGUAGE || '',
          channels: a.CHANNELS || '',
          isDefault: a.DEFAULT === 'YES',
          url,
          codec: '',
          _raw: a
        });
      } else if (a.TYPE === 'CLOSED-CAPTIONS' || a.TYPE === 'SUBTITLES') {
        captions.push({ ...a });
      }
    } else if (line.startsWith('#EXT-X-STREAM-INF:')) {
      pending = parseHlsAttributes(line.slice(18));
    } else if (line && !line.startsWith('#') && pending) {
      const attrs = pending;
      pending = null;
      let url = '';
      try { url = resolveHlsUri(line, base); } catch { continue; }
      const bandwidth = Number(attrs.BANDWIDTH) || 0;
      const averageBandwidth = Number(attrs['AVERAGE-BANDWIDTH']) || 0;
      const resolution = attrs.RESOLUTION || '';
      const [w, h] = resolution.split('x').map((n) => Number(n) || 0);
      const codecs = attrs.CODECS || '';
      const audioGroup = attrs.AUDIO || '';
      const videoCodecs = codecs.split(',').map((c) => c.trim()).filter(Boolean)
        .filter((c) => /^(avc|hvc|hev|dvh|dvhe|av01|vp09)/i.test(c)).join(',');
      const videoRange = attrs['VIDEO-RANGE'] || '';
      const frameRate = Number(attrs['FRAME-RATE']) || 0;
      if (!w && !h) continue; // STREAM-INF without resolution is not a video variant
      videos.push({
        bandwidth,
        averageBandwidth,
        width: w,
        height: h,
        resolution,
        codecs,
        videoCodecs: videoCodecs || codecs,
        videoRange,
        frameRate,
        audioGroup,
        url
      });
    }
  }

  videos.sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth));

  // Attach audio codec by looking at the video variants of each audio group.
  for (const a of audios) {
    a.codec = videos
      .filter((v) => v.audioGroup === a.groupId)
      .flatMap((v) => String(v.codecs || '').split(',').map((c) => c.trim()))
      .find((c) => /^(mp4a|ac-3|ec-3|ac-4|flac|opus)/i.test(c)) || '';
  }

  return { videos, audios, captions };
}

/**
 * Parse an HLS media (variant) playlist for an MV track.
 * @param {string} mediaBody
 * @param {string} mediaUrl
 * @returns {{init: object, segments: Array, duration: number}}
 */
export function parseMvMedia(mediaBody, mediaUrl) {
  const text = String(mediaBody || '');
  if (!text.trimStart().startsWith('#EXTM3U')) throw new Error('Invalid HLS media playlist');
  const base = String(mediaUrl || '');
  const segments = [];
  let init = null;
  let key = null;
  let encrypted = false;
  let duration;
  let range = null;
  let time = 0;
  let previous = null;

  const resource = (uri, spec) => {
    const r = { url: resolveHlsUri(uri, base) };
    if (spec) {
      const m = /^(\d+)(?:@(\d+))?$/.exec(String(spec));
      if (!m) throw new Error('Invalid HLS byte range');
      const offset = m[2] === undefined ? (previous?.url === r.url ? previous.end : NaN) : Number(m[2]);
      const length = Number(m[1]);
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || length <= 0) {
        throw new Error('Invalid HLS byte range offset');
      }
      r.range = { offset, length };
      previous = { url: r.url, end: offset + length };
    } else {
      previous = null;
    }
    return r;
  };

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-KEY:')) {
      const a = parseHlsAttributes(line.slice(11));
      encrypted = a.METHOD !== 'NONE';
      if (!encrypted) {
        key = null;
      } else {
        // PlayReady: explicit KEYFORMAT, or URI/FORMAT carrying the PlayReady system id + data: URI.
        const uri = a.URI || '';
        const isPlayReady = a.KEYFORMAT === 'com.microsoft.playready'
          || /9a04f079-9840-4286-ab92-e65be0885f95/i.test(uri)
          || /9a04f079-9840-4286-ab92-e65be0885f95/i.test(a.KEYFORMAT || '');
        if (isPlayReady && uri.startsWith('data:')) {
          key = uri;
        }
        // 注意：绝不能在 else 里把 key 置 null！Apple MV 会连续声明 FairPlay / PlayReady / Widevine
        // 多条 #EXT-X-KEY，遇到紧随其后的 Widevine 行时必须保留已解析的 PlayReady 密钥。
      }
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const a = parseHlsAttributes(line.slice(11));
      if (!a.URI) throw new Error('EXT-X-MAP without URI');
      init = resource(a.URI, a.BYTERANGE);
    } else if (line.startsWith('#EXTINF:')) {
      duration = Number(line.slice(8).split(',')[0]);
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      range = line.slice(17).trim();
    } else if (line === '#EXT-X-DISCONTINUITY') {
      throw new Error('Discontinuous MV playlists are not supported');
    } else if (line.startsWith('#')) {
      // ignore other tags
    } else {
      if (!init) throw new Error('Missing EXT-X-MAP init segment');
      if (!Number.isFinite(duration) || duration <= 0) throw new Error('Missing segment duration');
      if (encrypted && !key) throw new Error('No PlayReady key for encrypted MV media');
      segments.push({
        ...resource(line, range),
        init,
        key,
        encrypted,
        start: time,
        duration
      });
      time += duration;
      duration = undefined;
      range = null;
    }
  }
  if (!segments.length) throw new Error('No MV media segments found');
  if (!text.includes('#EXT-X-ENDLIST')) throw new Error('Only completed MV playlists are supported');
  return { init: segments[0].init || init, segments, duration: time, encrypted: segments.some((s) => s.encrypted) };
}

/* ==================== 3. Track selection & presets ==================== */

function qualityHeightFor(quality) {
  const q = String(quality || '').toLowerCase();
  if (q === 'best') return Infinity;
  if (q === '4k' || q === '2160p') return 2160;
  if (q === '1080p' || q === 'hd') return 1080;
  if (q === '720p') return 720;
  if (q === '480p' || q === 'sd') return 480;
  if (q === '360p') return 360;
  return 1080;
}

function qualityTagFor(video) {
  const h = videoHeightOf(video);
  if (h >= 2160) return '2160p';
  if (h >= 1440) return '1440p';
  if (h >= 1080) return '1080p';
  if (h >= 720) return '720p';
  if (h >= 480) return '480p';
  if (h >= 360) return '360p';
  return h ? `${h}p` : 'SD';
}

function audioSpecPart(audio) {
  if (!audio) return '';
  if (isAtmosAudio(audio)) return 'Atmos';
  const [channels, joc] = String(audio.channels || '').split('/');
  if (joc === 'JOC') return 'Atmos';
  const ch = Number(channels) || 0;
  if (ch === 6) return '5.1';
  if (ch === 8) return '7.1';
  if (ch > 2) return `${ch}ch`;
  return '';
}

/**
 * Build the readable spec/quality strings for a video (+ audio) selection.
 */
function describeSelection(video, audio, audioChosen = true) {
  const height = videoHeightOf(video);
  const range = videoRangeLabel(video);
  const tag = qualityTagFor(video);
  let res = height ? `${height}p` : 'SD';
  if (height >= 2160) res = '2160p';
  if (range) res = `${res} ${range}`;
  const audioPart = audioChosen ? audioSpecPart(audio) : '';
  const spec = [res, audioPart].filter(Boolean).join(' · ');
  return { spec, qualityTag: tag };
}

function normalizeTrackUrlParts(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    const pathname = u.pathname;
    const slash = pathname.lastIndexOf('/');
    const baseName = slash >= 0 ? pathname.slice(slash + 1) : pathname;
    return { originPath: `${u.origin}${pathname}`, pathname, baseName };
  } catch {
    return null;
  }
}

/**
 * 将调用方传入的轨道 URL 映射到服务端最新拉取的 master 轨道。
 * Apple webPlayback 每次签发的子清单都携带动态 ?accessKey=...（且可能轮换边缘域名），
 * 仅做全字符串相等会导致 Web MV 云转存与 TG Bot 按钮 100% 匹配失败；
 * 分级匹配后始终返回新 master 中带有效签名的受信轨道，不放宽白名单边界。
 */
function matchTrackByUrl(tracks, targetUrl) {
  if (!targetUrl || !Array.isArray(tracks) || !tracks.length) return null;
  const exact = tracks.find((t) => t?.url === targetUrl);
  if (exact) return exact;
  const target = normalizeTrackUrlParts(targetUrl);
  if (!target) return null;
  const parsed = tracks
    .map((t) => ({ track: t, parts: normalizeTrackUrlParts(t?.url) }))
    .filter((x) => x.parts);
  const byOriginPath = parsed.find((x) => x.parts.originPath === target.originPath);
  if (byOriginPath) return byOriginPath.track;
  if (target.pathname && target.pathname !== '/') {
    const byPath = parsed.find((x) => x.parts.pathname === target.pathname);
    if (byPath) return byPath.track;
  }
  if (target.baseName && target.baseName.length > 4) {
    const byBase = parsed.find((x) => x.parts.baseName === target.baseName);
    if (byBase) return byBase.track;
  }
  return null;
}

/**
 * Select video + audio tracks from a parsed master playlist.
 * @param {{videos: Array, audios: Array}} master
 * @param {{quality?: string, videoUrl?: string, audioUrl?: string, preferSdr?: boolean, preferAtmos?: boolean}} [opts]
 */
export function selectMvTracks(master, opts = {}) {
  const { quality = '1080p', videoUrl, audioUrl, preferSdr = false, preferAtmos = false } = opts || {};
  const videos = Array.isArray(master?.videos) ? master.videos : [];
  const audios = Array.isArray(master?.audios) ? master.audios : [];
  if (!videos.length) throw new Error('No video tracks in MV master playlist');

  let video;
  if (videoUrl) {
    video = matchTrackByUrl(videos, videoUrl);
    if (!video) throw new Error('Requested videoUrl not found in MV master playlist');
  } else {
    const maxHeight = qualityHeightFor(quality);
    let candidates = videos.filter((v) => videoHeightOf(v) <= maxHeight);
    if (!candidates.length) candidates = videos.slice(); // requested quality unavailable: fall back to best available
    if (preferSdr) {
      const sdr = candidates.filter((v) => !isHdrTrack(v));
      if (sdr.length) candidates = sdr;
    }
    // Highest resolution first, then highest bandwidth; also prefer SDR inside a same-height tie when asked.
    candidates.sort((a, b) => {
      const dh = videoHeightOf(b) - videoHeightOf(a);
      if (dh !== 0) return dh;
      if (preferSdr) {
        const sa = isHdrTrack(a) ? 0 : 1;
        const sb = isHdrTrack(b) ? 0 : 1;
        if (sa !== sb) return sb - sa;
      }
      return (Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0);
    });
    video = candidates[0];
  }

  let audio = null;
  if (audioUrl) {
    audio = matchTrackByUrl(audios, audioUrl);
    if (!audio) throw new Error('Requested audioUrl not found in MV master playlist');
  } else if (audios.length) {
    const inGroup = audios.filter((a) => a.groupId && a.groupId === video.audioGroup);
    const pick = () => {
      if (preferAtmos) {
        const atmos = audios.find((a) => isAtmosAudio(a))
          || inGroup.find((a) => isAtmosAudio(a));
        if (atmos) return atmos;
      }
      const groupDefault = inGroup.find((a) => a.isDefault)
        || audios.find((a) => a.groupId === video.audioGroup && a.isDefault);
      if (groupDefault) return groupDefault;
      const firstInGroup = inGroup[0] || audios.find((a) => a.groupId === video.audioGroup);
      if (firstInGroup) return firstInGroup;
      const nonAtmos = audios.find((a) => !isAtmosAudio(a));
      if (nonAtmos) return nonAtmos;
      return audios[0];
    };
    audio = pick();
  }

  const { spec, qualityTag } = describeSelection(video, audio, Boolean(audio));
  const height = videoHeightOf(video);
  const width = videoWidthOf(video);

  return {
    video,
    audio,
    spec,
    qualityTag,
    height,
    width,
    resolution: video.resolution || (width && height ? `${width}x${height}` : ''),
    videoRange: videoRangeLabel(video),
    codecs: video.codecs || '',
    audioCodec: audio ? audioCodecOf(audio) : '',
    audioGroup: video.audioGroup || ''
  };
}

/**
 * Aggregate the video variants into de-duplicated quality tiers for the TG bot.
 * @param {{videos: Array, audios: Array}} master
 * @returns {Array<{key: string, label: string, height: number, width: number, videoRange: string, codecs: string, bandwidth: number, videoUrl: string, audioUrl: string, spec: string}>}
 */
export function buildMvPresets(master) {
  const videos = Array.isArray(master?.videos) ? master.videos.slice() : [];
  const audios = Array.isArray(master?.audios) ? master.audios : [];
  if (!videos.length) return [];

  // Group by height (2160/1440/1080/720/480/SD) and keep the best representative stream per group.
  const byHeight = new Map();
  for (const v of videos) {
    const h = videoHeightOf(v);
    const bucket = String(h || 0);
    if (!byHeight.has(bucket)) byHeight.set(bucket, []);
    byHeight.get(bucket).push(v);
  }
  const groups = [...byHeight.entries()].map(([bucket, list]) => {
    // prefer SDR representative with highest bandwidth for a stable single label per height
    const sorted = list.slice().sort((a, b) => {
      const sa = isHdrTrack(a) ? 0 : 1;
      const sb = isHdrTrack(b) ? 0 : 1;
      if (sa !== sb) return sb - sa;
      return (Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0);
    });
    return { height: Number(bucket), best: sorted[0], all: sorted };
  }).sort((a, b) => b.height - a.height);

  const presets = [];
  const seenKeys = new Set();
  for (const g of groups) {
    const v = g.best;
    const h = videoHeightOf(v);
    let key;
    if (h >= 2160) key = '4k';
    else if (h >= 1440) key = '1440p';
    else if (h >= 1080) key = '1080p';
    else if (h >= 720) key = '720p';
    else if (h >= 480) key = '480p';
    else if (h > 0) key = `${h}p`;
    else key = 'sd';
    if (seenKeys.has(key)) key = `${key}-${h}`;
    seenKeys.add(key);
    const label = h >= 2160 ? '4K' : h >= 1440 ? '2K' : h > 0 ? `${h}p` : 'SD';
    let audioUrl = '';
    if (audios.length) {
      const inGroup = audios.filter((a) => a.groupId && a.groupId === v.audioGroup);
      const a = inGroup.find((x) => x.isDefault) || inGroup[0] || audios[0];
      audioUrl = a?.url || '';
    }
    const rangeLabel = videoRangeLabel(v);
    const spec = [h ? `${h}p` : 'SD', rangeLabel].filter(Boolean).join(' ');
    presets.push({
      key,
      label,
      height: h,
      width: videoWidthOf(v),
      videoRange: rangeLabel,
      codecs: v.codecs || '',
      bandwidth: Number(v.bandwidth) || 0,
      videoUrl: v.url,
      audioUrl,
      spec
    });
  }
  return presets;
}

/* ==================== 4. PlayReady WASM wrapper ==================== */

const wasmModuleCache = new Map(); // wasmPath -> Promise<WebAssembly.Module>
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function loadWasmModule(wasmPath) {
  const key = path.resolve(wasmPath || MV_DEFAULT_WASM_PATH);
  let p = wasmModuleCache.get(key);
  if (!p) {
    p = fs.promises.readFile(key).then((bytes) => WebAssembly.compile(bytes));
    // do not cache failures (e.g. file temporarily missing)
    p.catch(() => { if (wasmModuleCache.get(key) === p) wasmModuleCache.delete(key); });
    wasmModuleCache.set(key, p);
  }
  return p;
}

/**
 * Compile (and cache) the PlayReady WASM module for `wasmPath`.
 * @param {string} [wasmPath]
 */
export async function getMvWasmModule(wasmPath) {
  return loadWasmModule(wasmPath);
}

class MediaWasmSessionImpl {
  constructor(wasm, importedFiles) {
    this.wasm = wasm;
    this._files = importedFiles;
    this._released = false;
  }

  /** Fresh view every time: WASM memory growth detaches previously created views. */
  _mem() {
    return new Uint8Array(this.wasm.memory.buffer);
  }

  /** Copy byte/string args into WASM memory (each as ptr, len) and return a copy of the result. */
  _invoke(fn, args) {
    const wasm = this.wasm;
    const held = [];
    const flat = [];
    for (const a of args) {
      if (typeof a === 'number') {
        flat.push(a);
        continue;
      }
      let bytes;
      if (typeof a === 'string') bytes = encoder.encode(a);
      else if (a instanceof Uint8Array) bytes = a;
      else if (ArrayBuffer.isView(a)) bytes = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
      else if (a instanceof ArrayBuffer) bytes = new Uint8Array(a);
      else { flat.push(a); continue; }
      const ptr = wasm.media_alloc(bytes.length);
      if (!ptr) throw new Error('WASM out of memory');
      this._mem().set(bytes, ptr);
      held.push([ptr, bytes.length]);
      flat.push(ptr, bytes.length);
    }
    try {
      const ok = wasm[fn](...flat);
      if (!ok) {
        const ePtr = wasm.media_error_ptr();
        const eLen = wasm.media_error_len();
        const msg = decoder.decode(this._mem().subarray(ePtr, ePtr + eLen));
        const err = new Error(msg || `WASM ${fn} failed`);
        err.wasm = true;
        throw err;
      }
      const rPtr = wasm.media_result_ptr();
      const rLen = wasm.media_result_len();
      return this._mem().slice(rPtr, rPtr + rLen);
    } finally {
      for (const [ptr, len] of held) {
        try { wasm.media_free(ptr, len); } catch {}
      }
    }
  }

  /**
   * Build a PlayReady license challenge for an HLS key URI.
   * @returns {{session: string, uri: string, challenge: string}}
   */
  challenge(prUri) {
    const out = this._invoke('media_challenge', [String(prUri), Math.floor(Date.now() / 1000)]);
    return JSON.parse(decoder.decode(out));
  }

  /**
   * Parse a license response for `sessionId` and return the 16-byte content key.
   * NOTE: on success the Rust side has already closed the CDM session.
   * @returns {Uint8Array}
   */
  license(sessionId, licenseB64) {
    const out = this._invoke('media_license', [String(sessionId), String(licenseB64)]);
    if (out.length !== 16) throw new Error(`Unexpected content key length: ${out.length}`);
    return out;
  }

  /** Best-effort session close when media_license was never called (e.g. license HTTP failed). */
  closeSession(sessionId) {
    try {
      this._invoke('media_close_session', [String(sessionId)]);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Open stream `name` from its encrypted init segment; returns the clear init segment bytes.
   * @param {string} name
   * @param {Uint8Array|Buffer} rawInit
   * @param {number} [baseId]
   * @returns {Uint8Array}
   */
  initTrack(name, rawInit, baseId = 1) {
    const out = this._invoke('media_init', [String(name), rawInit, Number(baseId) >>> 0]);
    return out;
  }

  /**
   * Decrypt one media fragment. `_invoke` copies `rawSeg` directly into WASM linear memory without
   * mutating the caller buffer, so no intermediate full-fragment JS copy is needed.
   * Returns a fresh decoupled Uint8Array slice containing the clear fragment bytes.
   * @param {string} name
   * @param {Uint8Array|Buffer} rawSeg
   * @param {Uint8Array} keyBytes 16-byte content key
   * @param {number} [seq]
   */
  decryptFragment(name, rawSeg, keyBytes, seq = 0) {
    const src = rawSeg instanceof Uint8Array
      ? rawSeg
      : (ArrayBuffer.isView(rawSeg)
        ? new Uint8Array(rawSeg.buffer, rawSeg.byteOffset, rawSeg.byteLength)
        : new Uint8Array(rawSeg));
    if (!keyBytes || keyBytes.length !== 16) throw new Error('Invalid content key (expected 16 bytes)');
    const key = keyBytes instanceof Uint8Array
      ? keyBytes
      : (ArrayBuffer.isView(keyBytes)
        ? new Uint8Array(keyBytes.buffer, keyBytes.byteOffset, keyBytes.byteLength)
        : new Uint8Array(keyBytes));
    return this._invoke('media_fragment', [String(name), src, key, 0, Number(seq) >>> 0]);
  }

  /** Release the WASM-side stream state for `name`. */
  releaseTrack(name) {
    try {
      this._invoke('media_release', [String(name)]);
      return true;
    } catch {
      return false;
    }
  }

  /** Drop the instance reference (the instance becomes unusable afterwards). */
  dispose() {
    this._released = true;
    this.wasm = null;
    this._files = null;
  }
}

/**
 * Create an isolated media WASM session (own WebAssembly.Instance => own CDM + stream state).
 * @param {{wasmPath?: string, module?: WebAssembly.Module}} [opts]
 */
export async function createMediaWasmSession(opts = {}) {
  const mod = opts.module || await loadWasmModule(opts.wasmPath || MV_DEFAULT_WASM_PATH);
  // Host imports: the MV path never uses the defrag file imports, but the module must link anyway.
  let inst;
  const imports = {
    env: {
      random_fill: (ptr, len) => {
        const view = new Uint8Array(inst.exports.memory.buffer, ptr, len);
        const rnd = crypto.randomBytes(len);
        view.set(rnd);
      },
      file_size: () => 0n,
      file_read: () => -1,
      file_write: () => -1
    }
  };
  inst = await WebAssembly.instantiate(mod, imports);
  return new MediaWasmSessionImpl(inst.exports, null);
}

/* ==================== 5. HTTP helpers ==================== */

function makeAbortError(reason) {
  if (reason instanceof Error) {
    if (reason.name !== 'AbortError') {
      const wrapped = new Error(reason.message || 'Aborted', { cause: reason });
      wrapped.name = 'AbortError';
      wrapped.code = 'ABORT_ERR';
      return wrapped;
    }
    return reason;
  }
  const err = new Error(reason ? String(reason) : 'Aborted');
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

function isAbortLikeError(err, signal) {
  if (signal?.aborted) return true;
  if (!err) return false;
  return err.name === 'AbortError' || err.code === 'ABORT_ERR';
}

function createMvHttpError(message, { statusCode = 500, errorCode = 'TRANSFER_ERROR', cause } = {}) {
  const err = new Error(message || 'MV error', cause !== undefined ? { cause } : undefined);
  err.statusCode = statusCode;
  err.errorCode = errorCode;
  return err;
}

/**
 * 执行外部子进程（ffmpeg / ffprobe），支持 AbortSignal 与超时先 SIGTERM、1.5s 后兜底 SIGKILL 防止僵尸进程。
 */
function execFileWithSignal(cmd, args, { timeout = 30000, maxBuffer = 8 * 1024 * 1024, signal } = {}) {
  if (signal?.aborted) {
    return Promise.reject(makeAbortError(signal.reason));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let timeoutTimer = null;
    let killTimer = null;
    let child = null;

    const cleanup = () => {
      if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
      if (killTimer) { clearTimeout(killTimer); killTimer = null; }
      if (signal && onAbort) {
        try { signal.removeEventListener('abort', onAbort); } catch {}
      }
    };

    const terminateChild = () => {
      if (!child || child.exitCode !== null || child.signalCode !== null) return;
      try { child.kill('SIGTERM'); } catch {}
      if (!killTimer) {
        killTimer = setTimeout(() => {
          if (child && child.exitCode === null && child.signalCode === null) {
            try { child.kill('SIGKILL'); } catch {}
          }
        }, 1500);
        killTimer.unref?.();
      }
    };

    const onAbort = () => {
      aborted = true;
      terminateChild();
      if (!settled) {
        settled = true;
        cleanup();
        reject(makeAbortError(signal.reason));
      }
    };

    child = execFile(cmd, args, { timeout: 0, maxBuffer }, (err, stdout, stderr) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (aborted || signal?.aborted) {
        reject(makeAbortError(signal?.reason));
        return;
      }
      if (timedOut) {
        const tErr = new Error(`${cmd} timed out after ${timeout}ms`);
        tErr.code = 'ETIMEDOUT';
        tErr.killed = true;
        tErr.stderr = stderr;
        reject(tErr);
        return;
      }
      if (err) {
        if (stderr && !err.stderr) err.stderr = stderr;
        reject(err);
        return;
      }
      resolve({ stdout, stderr });
    });

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    if (timeout > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        terminateChild();
      }, timeout);
      timeoutTimer.unref?.();
    }
  });
}

function makeAbortSignal(signal, timeoutMs) {
  const t = AbortSignal.timeout(timeoutMs);
  if (!signal) return t;
  if (signal.aborted) return signal;
  return AbortSignal.any([signal, t]);
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw makeAbortError(signal.reason);
}

async function readResponseLimited(res, maxBytes) {
  const contentLen = Number(res.headers.get('content-length') || 0);
  if (contentLen > maxBytes) throw new Error(`Response too large (${contentLen} > ${maxBytes})`);
  const body = res.body;
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || !value.byteLength) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        throw new Error(`Response too large (> ${maxBytes} bytes)`);
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
}

/**
 * Fetch a resource (optionally with a byte range). If the CDN ignores Range and returns 200,
 * streams/skips the prefix and cancels early as soon as the requested window is complete.
 * @returns {Promise<Uint8Array>}
 */
async function fetchMediaResource(resource, { signal, timeoutMs = MV_SEGMENT_TIMEOUT_MS, hookBase } = {}) {
  const url = assertAllowedMediaUrl(resource.url, hookBase);
  const headers = { 'User-Agent': MV_USER_AGENT };
  if (resource.range) {
    headers.Range = `bytes=${resource.range.offset}-${resource.range.offset + resource.range.length - 1}`;
  }
  const res = await fetch(url, { headers, signal: makeAbortSignal(signal, timeoutMs) });
  if (!res.ok && res.status !== 206) {
    try { await res.body?.cancel(); } catch {}
    throw new Error(`Media HTTP ${res.status}`);
  }
  const range = resource.range;
  const body = res.body;
  if (!body) return new Uint8Array(0);

  if (!range) {
    // Whole resource (init segment / 200-ignored segment with no range)
    const reader = body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || !value.byteLength) continue;
        total += value.byteLength;
        if (total > MV_MAX_BYTES_DEFAULT) {
          try { await reader.cancel(); } catch {}
          throw new Error('Media resource too large');
        }
        chunks.push(value);
      }
    } finally {
      try { reader.releaseLock(); } catch {}
    }
    if (chunks.length === 1) return chunks[0];
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.byteLength; }
    return out;
  }

  // Range requested. 206 => body is exactly the range; 200 => whole file, skip prefix & cancel early.
  const status200 = res.status !== 206;
  const skipBytes = status200 ? range.offset : 0;
  const readLimit = skipBytes + range.length;
  const reader = body.getReader();
  const chunks = [];
  let kept = 0;
  let received = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || !value.byteLength) continue;
      let chunk = value;
      const chunkStart = received;
      received += chunk.byteLength;
      if (chunkStart < readLimit) {
        if (chunkStart + chunk.byteLength > readLimit) {
          chunk = chunk.subarray(0, readLimit - chunkStart);
        }
        const endInChunk = chunkStart + chunk.byteLength;
        if (endInChunk > skipBytes) {
          const startInChunk = Math.max(0, skipBytes - chunkStart);
          const piece = chunk.subarray(startInChunk);
          chunks.push(piece);
          kept += piece.byteLength;
        }
      }
      if (received >= readLimit) {
        try { await reader.cancel(); } catch {}
        break;
      }
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  if (status200 && received < readLimit) {
    throw new Error(`Truncated media range: got ${Math.max(0, received - range.offset)}, expected ${range.length}`);
  }
  if (kept < range.length) throw new Error(`Truncated media range: got ${kept}, expected ${range.length}`);
  if (chunks.length === 1 && chunks[0].byteLength === kept) return chunks[0];
  const out = new Uint8Array(range.length);
  let off = 0;
  for (const c of chunks) {
    const take = Math.min(c.byteLength, range.length - off);
    if (take <= 0) break;
    out.set(c.subarray(0, take), off);
    off += take;
  }
  return out;
}

async function fetchPlaylistText(url, { signal, hookBase, timeoutMs = MV_PLAYLIST_TIMEOUT_MS } = {}) {
  const safeUrl = assertAllowedMediaUrl(url, hookBase);
  const res = await fetch(safeUrl, {
    headers: { 'User-Agent': MV_USER_AGENT },
    signal: makeAbortSignal(signal, timeoutMs),
    redirect: 'follow'
  });
  if (!res.ok) {
    try { await res.body?.cancel(); } catch {}
    throw new Error(`Playlist HTTP ${res.status}`);
  }
  const buf = await readResponseLimited(res, MV_MAX_PLAYLIST_BYTES);
  return { text: buf.toString('utf8'), finalUrl: res.url || safeUrl };
}

async function fetchWithRetry(fn, { signal, retries = MV_SEGMENT_RETRIES } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    throwIfAborted(signal);
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      if (signal?.aborted) throw signal.reason || err;
      if (err?.code === 'MV_BLOCKED_URL') throw err;
      if (attempt < retries) {
        await new Promise((resolve) => {
          const onAbort = () => { clearTimeout(timer); resolve(); };
          const timer = setTimeout(() => {
            if (signal) try { signal.removeEventListener('abort', onAbort); } catch {}
            resolve();
          }, 250 * (attempt + 1));
          timer.unref?.();
          if (signal) signal.addEventListener('abort', onAbort, { once: true });
        });
      }
    }
  }
  throw lastErr;
}

/* ==================== 6. Track download + decrypt ==================== */

const MV_SEG_CONCURRENCY_DEFAULT = 6;

function mvSegConcurrency() {
  const n = parseInt(process.env.MV_SEG_CONCURRENCY || '', 10);
  if (Number.isFinite(n) && n > 0) return Math.min(64, n);
  return MV_SEG_CONCURRENCY_DEFAULT;
}

async function obtainLicenseKey(keyUri, { wasm, hookBase, adamId, signal }) {
  throwIfAborted(signal);
  const ch = wasm.challenge(keyUri);
  let licenseB64;
  try {
    let licRes;
    try {
      licRes = await fetch(`${String(hookBase || '').replace(/\/+$/, '')}/mv/license`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          adamId: String(adamId),
          uri: ch.uri,
          challenge: ch.challenge,
          'drm-type': 'pr'
        }),
        signal: makeAbortSignal(signal, 30000)
      });
    } catch (fetchErr) {
      if (signal?.aborted) throw makeAbortError(signal.reason);
      if (fetchErr?.name === 'TimeoutError' || /timeout|ETIMEDOUT/i.test(String(fetchErr?.message || ''))) {
        throw createMvHttpError('请求 Apple 或解析服务超时，请稍后重试', { statusCode: 504, errorCode: 'UPSTREAM_TIMEOUT', cause: fetchErr });
      }
      throw createMvHttpError(`MV license request failed: ${fetchErr.message}`, { statusCode: 502, errorCode: 'UPSTREAM_ERROR', cause: fetchErr });
    }
    const raw = await readResponseLimited(licRes, 4 * 1024 * 1024);
    let data;
    try { data = JSON.parse(raw.toString('utf8')); } catch { data = null; }
    if (!licRes.ok || !data || data.code !== 0 || !data.data?.license) {
      const upstreamCode = String(data?.errorCode || '').trim();
      const rawMsg = data?.msg || data?.error || `HTTP ${licRes.status}`;
      if (licRes.status === 451 || upstreamCode === 'REGION_UNAVAILABLE') {
        throw createMvHttpError(rawMsg, { statusCode: 451, errorCode: 'REGION_UNAVAILABLE' });
      }
      if (licRes.status === 429 || upstreamCode === 'UPSTREAM_RATE_LIMITED') {
        throw createMvHttpError(rawMsg, { statusCode: 429, errorCode: 'UPSTREAM_RATE_LIMITED' });
      }
      if (licRes.status === 503 || upstreamCode === 'SESSION_EXPIRED') {
        throw createMvHttpError(rawMsg, { statusCode: 503, errorCode: 'SESSION_EXPIRED' });
      }
      if (licRes.status === 504 || upstreamCode === 'UPSTREAM_TIMEOUT') {
        throw createMvHttpError(rawMsg, { statusCode: 504, errorCode: 'UPSTREAM_TIMEOUT' });
      }
      throw createMvHttpError(`MV license failed: ${rawMsg}`, {
        statusCode: licRes.status === 502 ? 502 : 500,
        errorCode: upstreamCode || (licRes.status === 502 ? 'UPSTREAM_ERROR' : 'DECRYPT_ERROR')
      });
    }
    licenseB64 = data.data.license;
  } catch (err) {
    // We never reached media_license, so the CDM session is still open: close it now.
    wasm.closeSession(ch.session);
    throw err;
  }
  // media_license closes the session itself on success; do not call closeSession afterwards.
  return wasm.license(ch.session, licenseB64);
}

/**
 * Download one MV track (video or audio), decrypt each fragment in order and write the fMP4 to `outPath`.
 *
 * @param {object} opts
 * @param {string} opts.trackUrl       media playlist URL
 * @param {string} opts.trackName      'video' | 'audio' (WASM stream name)
 * @param {string} opts.outPath        output .mp4 path
 * @param {number} [opts.baseId]       base track id for muxing (1 for video, 100 for audio)
 * @param {string} opts.hookBase       hook gateway base (for /mv/license and same-origin mock URLs)
 * @param {string} opts.adamId
 * @param {object} opts.wasm           session from createMediaWasmSession()
 * @param {AbortSignal} [opts.signal]
 * @param {(info: {phase: string, current: number, total: number, bytes: number}) => void} [opts.onProgress]
 * @param {Map<string, Uint8Array>} [opts.keyCache] shared license key cache
 * @returns {Promise<{filePath: string, bytes: number, duration: number, segments: number, encrypted: boolean}>}
 */
export async function downloadAndDecryptMvTrack(opts) {
  const {
    trackUrl,
    trackName,
    outPath,
    baseId = trackName === 'video' ? 1 : 100,
    hookBase,
    adamId,
    wasm,
    signal,
    onProgress,
    keyCache = new Map(),
    keyInFlight = new Map()
  } = opts || {};
  if (!trackUrl) throw new Error('Missing trackUrl');
  if (!outPath) throw new Error('Missing outPath');
  if (!wasm) throw new Error('Missing wasm session');

  // 轨道级内部子 AbortController：联动外部 signal，且任一分片彻底失败时立即 abort 掐断窗口内其余在途请求
  const trackAbort = new AbortController();
  const onExternalAbort = () => trackAbort.abort(signal.reason || makeAbortError());
  if (signal) {
    if (signal.aborted) throw makeAbortError(signal.reason);
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const trackSignal = trackAbort.signal;

  try {
    // 1. media playlist
    const playlist = await fetchWithRetry(
      () => fetchPlaylistText(trackUrl, { signal: trackSignal, hookBase }),
      { signal: trackSignal, retries: 1 }
    );
    const media = parseMvMedia(playlist.text, playlist.finalUrl);
    const initRef = JSON.stringify(media.init);
    if (media.segments.some((s) => JSON.stringify(s.init) !== initRef)) {
      throw new Error('Changing initialization segments are not supported');
    }

    // 2. PlayReady keys (deduplicated across concurrent video/audio tracks) -> license -> 16-byte key
    const keys = new Map();
    const keyUris = [...new Set(media.segments.map((s) => s.key).filter(Boolean))];
    for (const uri of keyUris) {
      let key = keyCache.get(uri);
      if (!key) {
        let inflight = keyInFlight.get(uri);
        if (!inflight) {
          // 换 Key 使用外部 signal（若存在），避免一条轨道异常误中断共享的换 Key，同时仍响应整体取消
          inflight = obtainLicenseKey(uri, { wasm, hookBase, adamId, signal: signal || trackSignal })
            .then((resolvedKey) => {
              keyCache.set(uri, resolvedKey);
              return resolvedKey;
            })
            .finally(() => {
              if (keyInFlight.get(uri) === inflight) keyInFlight.delete(uri);
            });
          keyInFlight.set(uri, inflight);
        }
        key = await inflight;
      }
      keys.set(uri, key);
    }
    const zeroKey = new Uint8Array(16);

    // 3. init segment -> clear init -> write
    const initRaw = await fetchWithRetry(
      () => fetchMediaResource(media.init, { signal: trackSignal, hookBase, timeoutMs: MV_SEGMENT_TIMEOUT_MS }),
      { signal: trackSignal }
    );
    const clearInit = wasm.initTrack(trackName, initRaw, baseId);
    const fh = await fs.promises.open(outPath, 'w');
    let totalBytes = 0;
    try {
      await fh.write(Buffer.from(clearInit.buffer, clearInit.byteOffset, clearInit.byteLength));
      totalBytes += clearInit.byteLength;

      // 4. bounded concurrency (window = 2 * concurrency), in-order decrypt + write, fail-fast abort
      const concurrency = opts.concurrency || mvSegConcurrency();
      const maxWindow = Math.max(1, concurrency) * 2;
      const segments = media.segments;
      const pending = new Map(); // index -> Promise<Uint8Array>
      let ahead = 0;
      let firstSegmentErr = null;

      const startFetch = (i) => {
        const seg = segments[i];
        const p = fetchWithRetry(
          () => fetchMediaResource(seg, { signal: trackSignal, hookBase, timeoutMs: MV_SEGMENT_TIMEOUT_MS }),
          { signal: trackSignal, retries: MV_SEGMENT_RETRIES }
        );
        // 任一分片重试耗尽彻底失败：立即 abort 子控制器掐断窗口内其余所有在途请求
        p.catch((segErr) => {
          if (!firstSegmentErr && !signal?.aborted) {
            firstSegmentErr = segErr;
          }
          if (!trackAbort.signal.aborted) {
            trackAbort.abort(segErr);
          }
        });
        pending.set(i, p);
        ahead = i + 1;
      };

      for (let i = 0; i < segments.length; i++) {
        while (!trackSignal.aborted && ahead < segments.length && ahead < i + maxWindow && pending.size < maxWindow) {
          startFetch(ahead);
        }
        if (firstSegmentErr) throw firstSegmentErr;
        throwIfAborted(signal);
        let raw;
        try {
          raw = await pending.get(i);
        } catch (err) {
          if (signal?.aborted) throw makeAbortError(signal.reason);
          throw firstSegmentErr || err;
        } finally {
          pending.delete(i);
        }
        if (firstSegmentErr) throw firstSegmentErr;
        throwIfAborted(signal);
        const seg = segments[i];
        const key = seg.key ? (keys.get(seg.key) || zeroKey) : zeroKey;
        const input = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
        let clear;
        if (seg.encrypted || seg.key) {
          clear = wasm.decryptFragment(trackName, input, key, 0);
          clear = Buffer.from(clear.buffer, clear.byteOffset, clear.byteLength);
        } else {
          clear = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
        }
        await fh.write(clear);
        totalBytes += clear.byteLength;
        try { onProgress?.({ phase: 'segment', current: i + 1, total: segments.length, bytes: totalBytes }); } catch {}
      }
    } catch (err) {
      if (!trackAbort.signal.aborted) trackAbort.abort(err);
      throw err;
    } finally {
      try { await fh.close(); } catch {}
      try { wasm.releaseTrack(trackName); } catch {}
    }
    return {
      filePath: outPath,
      bytes: totalBytes,
      duration: media.duration,
      segments: media.segments.length,
      encrypted: media.encrypted
    };
  } finally {
    if (signal) {
      try { signal.removeEventListener('abort', onExternalAbort); } catch {}
    }
  }
}

/* ==================== 7. Direct (unencrypted) video download ==================== */

/**
 * Stream a progressive MP4 (Apple "post" direct asset) to disk with a max-size guard.
 * @param {string} url
 * @param {string} outPath
 * @param {{signal?: AbortSignal, timeoutMs?: number, maxBytes?: number, hookBase?: string}} [opts]
 */
export async function downloadDirectVideo(url, outPath, opts = {}) {
  const { signal, timeoutMs = 300000, maxBytes = MV_MAX_BYTES_DEFAULT, hookBase } = opts;
  const safeUrl = assertAllowedMediaUrl(url, hookBase);
  const res = await fetch(safeUrl, {
    headers: { 'User-Agent': MV_USER_AGENT },
    signal: makeAbortSignal(signal, timeoutMs)
  });
  if (!res.ok) {
    try { await res.body?.cancel(); } catch {}
    throw new Error(`Video HTTP ${res.status}`);
  }
  const contentLen = Number(res.headers.get('content-length') || 0);
  if (contentLen > maxBytes) {
    try { await res.body?.cancel(); } catch {}
    throw new Error(`Video too large: ${contentLen} bytes > ${maxBytes}`);
  }
  if (!res.body) throw new Error('Empty video response');
  const reader = res.body.getReader();
  const fh = await fs.promises.open(outPath, 'w');
  let total = 0;
  try {
    while (true) {
      throwIfAborted(signal);
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || !value.byteLength) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        throw new Error(`Video too large (> ${maxBytes} bytes)`);
      }
      await fh.write(value);
    }
  } finally {
    try { await reader.releaseLock(); } catch {}
    try { await fh.close(); } catch {}
  }
  return { filePath: outPath, size: total };
}

/* ==================== 8. ffmpeg mux / probe / thumbnail ==================== */

function isHevcCodecs(codecs) {
  return /(^|,|\s)(hvc1|hev1|dvh1|dvhe)(,|\s|$)/i.test(String(codecs || '')) || /hevc|h\.?265/i.test(String(codecs || ''));
}

function looksLikeImageFile(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    const head = Buffer.alloc(8);
    try { fs.readSync(fd, head, 0, 8, 0); } finally { fs.closeSync(fd); }
    const isPng = head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47;
    const isJpg = head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
    const ext = path.extname(filePath).toLowerCase();
    return (isPng && (ext === '.png' || !ext)) || (isJpg && (ext === '.jpg' || ext === '.jpeg' || !ext)) || isPng || isJpg;
  } catch {
    return false;
  }
}

/**
 * Probe an MP4 with ffprobe; returns exact `{ width, height, duration, videoCodec, audioCodec, size }`.
 */
export async function probeMvMp4(filePath, { timeoutMs = 30000, signal } = {}) {
  throwIfAborted(signal);
  const { stdout } = await execFileWithSignal(
    'ffprobe',
    ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', filePath],
    { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, signal }
  );
  const info = JSON.parse(stdout);
  const streams = Array.isArray(info.streams) ? info.streams : [];
  const v = streams.find((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1) || null;
  const a = streams.find((s) => s.codec_type === 'audio') || null;
  const size = Number(info.format?.size) || (() => { try { return fs.statSync(filePath).size; } catch { return 0; } })();
  return {
    width: Number(v?.width) || 0,
    height: Number(v?.height) || 0,
    duration: Number(info.format?.duration ?? v?.duration ?? 0) || 0,
    videoCodec: v?.codec_name || '',
    audioCodec: a?.codec_name || '',
    size
  };
}

/**
 * Generate a Telegram-friendly JPEG thumbnail (<=320px wide, <200KB).
 * Returns the thumb path or null (never throws unless aborted by signal).
 */
export async function makeMvThumbnail({ outputPath, coverPath, thumbPath, timeoutMs = 20000, signal }) {
  if (!thumbPath) return null;
  throwIfAborted(signal);
  const sizes = [
    'scale=320:-2',
    'scale=240:-2',
    'scale=180:-2'
  ];
  const inputArgs = coverPath ? ['-i', coverPath] : ['-ss', '1', '-i', outputPath];
  // Try progressively smaller sizes if the first one exceeds 200KB.
  for (const vf of sizes) {
    throwIfAborted(signal);
    try {
      await execFileWithSignal('ffmpeg', [
        '-y', '-v', 'error',
        ...inputArgs,
        '-frames:v', '1',
        '-vf', vf,
        '-q:v', '5',
        thumbPath
      ], { timeout: timeoutMs, signal });
      const st = await fs.promises.stat(thumbPath);
      if (st.size > 0 && st.size < 200 * 1024) return thumbPath;
    } catch (err) {
      if (isAbortLikeError(err, signal)) {
        try { await fs.promises.rm(thumbPath, { force: true }); } catch {}
        throw makeAbortError(signal?.reason || err);
      }
      // try next size
    }
  }
  try { await fs.promises.rm(thumbPath, { force: true }); } catch {}
  return null;
}

function buildFfmpegMetadataArgs(meta = {}) {
  const args = [];
  const push = (k, v) => { if (v !== undefined && v !== null && String(v) !== '') args.push('-metadata', `${k}=${String(v)}`); };
  push('title', meta.title);
  push('artist', meta.artist);
  push('album', meta.album || meta.title);
  push('date', String(meta.date || meta.releaseDate || meta.year || '').slice(0, 10));
  push('genre', meta.genre);
  push('album_artist', meta.albumArtist || meta.artist);
  push('comment', meta.copyright || '');
  return args;
}

/**
 * Lossless (ffmpeg -c copy) mux of MV video + separate audio + optional cover into a faststart MP4,
 * with tags written via -metadata. Validates the output with ffprobe and optionally generates a thumb.
 *
 * @param {object} opts
 * @param {string} [opts.videoPath]       clear video fMP4/MP4 (track 0)
 * @param {string} [opts.audioPath]       clear audio fMP4/MP4 (track 1)
 * @param {string} [opts.directVideoPath] single progressive MP4 (video+audio in one file)
 * @param {string} [opts.coverPath]       jpg/png cover to embed as attached_pic
 * @param {string} opts.outputPath        output MP4 path
 * @param {object} [opts.meta]            { title, artist, album, albumArtist, date, genre, copyright }
 * @param {string} [opts.videoCodecs]     codec string hint to detect HEVC (forces hvc1 tag)
 * @param {boolean} [opts.makeThumb]
 * @param {string} [opts.thumbPath]
 * @param {AbortSignal} [opts.signal]
 * @param {number} [opts.timeoutMs]
 * @returns {Promise<{outputPath: string, width: number, height: number, duration: number, videoCodec: string, audioCodec: string, size: number, thumbPath: string|null}>}
 */
export async function muxMvToMp4(opts) {
  const {
    videoPath,
    audioPath,
    directVideoPath,
    coverPath,
    outputPath,
    meta = {},
    videoCodecs = '',
    makeThumb = false,
    thumbPath = null,
    signal,
    timeoutMs = 180000
  } = opts || {};
  throwIfAborted(signal);
  if (!outputPath) throw new Error('Missing outputPath');
  if (!directVideoPath && !videoPath) throw new Error('Missing videoPath');
  const isDirect = Boolean(directVideoPath);
  if (!isDirect && !audioPath) throw new Error('Missing audioPath');

  let hasCover = Boolean(coverPath) && fs.existsSync(coverPath) && looksLikeImageFile(coverPath);
  const isHevc = isHevcCodecs(videoCodecs);
  const metaArgs = buildFfmpegMetadataArgs(meta);

  const runFfmpeg = async (withCover) => {
    throwIfAborted(signal);
    const args = ['-y', '-v', 'error'];
    if (isDirect) {
      args.push('-i', directVideoPath);
      if (withCover) {
        args.push('-i', coverPath);
        args.push('-map', '0:v:0', '-map', '0:a:0?', '-map', '1:v:0');
        args.push('-c', 'copy', '-disposition:v:1', 'attached_pic');
      } else {
        args.push('-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy');
      }
    } else if (withCover) {
      args.push('-i', videoPath, '-i', audioPath, '-i', coverPath);
      args.push('-map', '0:v:0', '-map', '1:a:0', '-map', '2:v:0');
      args.push('-c:v:0', 'copy', '-c:a', 'copy', '-c:v:1', 'copy', '-disposition:v:1', 'attached_pic');
    } else {
      args.push('-i', videoPath, '-i', audioPath);
      args.push('-map', '0:v:0', '-map', '1:a:0', '-c', 'copy');
    }
    if (isHevc) args.push('-tag:v:0', 'hvc1');
    args.push(...metaArgs);
    args.push('-movflags', '+faststart');
    args.push('-f', 'mp4', outputPath);
    await execFileWithSignal('ffmpeg', args, {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      signal
    });
  };

  const coverForMux = hasCover ? coverPath : null;
  try {
    await runFfmpeg(Boolean(coverForMux));
  } catch (err) {
    // 外部 signal 已中止时必须立刻抛出 AbortError，绝不能误走无封面重试
    if (isAbortLikeError(err, signal)) {
      try { await fs.promises.rm(outputPath, { force: true }); } catch {}
      throw makeAbortError(signal?.reason || err);
    }
    if (coverForMux) {
      // Some container/codec combinations reject an attached_pic stream: retry without the cover once.
      console.warn(`[MV] mux with cover failed (${String(err.message || err).slice(0, 160)}), retrying without cover`);
      try { await fs.promises.rm(outputPath, { force: true }); } catch {}
      await runFfmpeg(false);
    } else {
      throw err;
    }
  }

  throwIfAborted(signal);
  // Validate the output with ffprobe
  let probe;
  try {
    probe = await probeMvMp4(outputPath, { timeoutMs: 30000, signal });
  } catch (err) {
    if (isAbortLikeError(err, signal)) throw makeAbortError(signal?.reason || err);
    throw new Error(`MV mux output is not a valid MP4: ${err.message}`);
  }
  if (!probe.width || !probe.height) {
    throw new Error('MV mux output has no decodable video stream');
  }

  let finalThumb = null;
  if (makeThumb) {
    throwIfAborted(signal);
    try {
      finalThumb = await makeMvThumbnail({
        outputPath,
        coverPath: hasCover ? coverPath : null,
        thumbPath: thumbPath || `${outputPath}.thumb.jpg`,
        signal
      });
    } catch (err) {
      if (isAbortLikeError(err, signal)) throw makeAbortError(signal?.reason || err);
      finalThumb = null;
    }
  }

  return {
    outputPath,
    ...probe,
    thumbPath: finalThumb
  };
}

/* ==================== 9. High-level orchestrator ==================== */

/**
 * Fetch the MV master playlist through the local hook gateway (`/parse/mv/:adamId`).
 * 保留上游 HTTP 状态码与标准 errorCode（451/429/503/504/502 等），供 cloud-service 原样透传。
 */
async function fetchMvMasterFromHook(adamId, { hookBase, signal, timeoutMs = 30000, isEn = false }) {
  const base = String(hookBase || '').replace(/\/+$/, '');
  let res;
  try {
    res = await fetch(`${base}/parse/mv/${encodeURIComponent(String(adamId))}`, {
      headers: { 'User-Agent': MV_USER_AGENT },
      signal: makeAbortSignal(signal, timeoutMs)
    });
  } catch (fetchErr) {
    if (signal?.aborted) throw makeAbortError(signal.reason);
    if (fetchErr?.name === 'TimeoutError' || /timeout|ETIMEDOUT/i.test(String(fetchErr?.message || ''))) {
      throw createMvHttpError(
        isEn ? 'Request to Apple or resolver timed out, please try again later.' : '请求 Apple 或解析服务超时，请稍后重试',
        { statusCode: 504, errorCode: 'UPSTREAM_TIMEOUT', cause: fetchErr }
      );
    }
    throw createMvHttpError(
      isEn ? `MV parse request failed: ${fetchErr.message}` : `MV 解析请求失败: ${fetchErr.message}`,
      { statusCode: 502, errorCode: 'UPSTREAM_ERROR', cause: fetchErr }
    );
  }
  const raw = await readResponseLimited(res, MV_MAX_PLAYLIST_BYTES);
  let data;
  try { data = JSON.parse(raw.toString('utf8')); } catch { data = null; }
  if (!res.ok || !data || data.code !== 0 || !data.data) {
    const upstreamCode = String(data?.errorCode || '').trim();
    const rawMsg = String(data?.msg || data?.error || '').trim();
    if (res.status === 451 || upstreamCode === 'REGION_UNAVAILABLE') {
      throw createMvHttpError(
        isEn ? 'This item is not available in our Turkey storefront account.' : '我们当前土耳其区账号没有这个资源（仅在部分其他地区上架）',
        { statusCode: 451, errorCode: 'REGION_UNAVAILABLE' }
      );
    }
    if (res.status === 429 || upstreamCode === 'UPSTREAM_RATE_LIMITED') {
      throw createMvHttpError(
        isEn ? 'Apple API is temporarily rate-limiting requests, please try again later.' : 'Apple 接口触发临时限流，请稍后再试',
        { statusCode: 429, errorCode: 'UPSTREAM_RATE_LIMITED' }
      );
    }
    if (res.status === 503 || upstreamCode === 'SESSION_EXPIRED') {
      throw createMvHttpError(
        isEn ? 'Resolver account session or subscription error, please contact the site administrator.' : '解析账号会话或订阅异常，请联系站长检查',
        { statusCode: 503, errorCode: 'SESSION_EXPIRED' }
      );
    }
    if (res.status === 504 || upstreamCode === 'UPSTREAM_TIMEOUT') {
      throw createMvHttpError(
        isEn ? 'Request to Apple or resolver timed out, please try again later.' : '请求 Apple 或解析服务超时，请稍后重试',
        { statusCode: 504, errorCode: 'UPSTREAM_TIMEOUT' }
      );
    }
    if (res.status === 422 || upstreamCode === 'MEDIA_TYPE_MV') {
      throw createMvHttpError(
        rawMsg || `MV parse failed: HTTP ${res.status}`,
        { statusCode: 422, errorCode: upstreamCode || 'UPSTREAM_ERROR' }
      );
    }
    if (res.status === 400) {
      throw createMvHttpError(
        rawMsg || `MV parse failed: HTTP 400`,
        { statusCode: 400, errorCode: upstreamCode || 'BAD_REQUEST' }
      );
    }
    const statusCode = (res.status >= 400 && res.status < 600) ? res.status : 502;
    const errorCode = upstreamCode || (statusCode === 500 ? 'TRANSFER_ERROR' : 'UPSTREAM_ERROR');
    throw createMvHttpError(rawMsg || `MV parse failed: HTTP ${res.status}`, { statusCode, errorCode });
  }
  return data.data;
}

/**
 * Full MV download pipeline:
 *   validate -> (fetch master) -> select tracks -> download/decrypt video + audio to workDir
 *   -> mux to outputPath -> delete intermediates -> return metadata.
 *
 * @param {object} opts
 * @param {string} [opts.adamId]
 * @param {string} [opts.directUrl]     unencrypted progressive MP4 (Apple post assets)
 * @param {string} [opts.quality]       'best' | '4k' | '2160p' | '1080p' | '720p' | '480p' | 'sd'
 * @param {string} [opts.videoUrl]      exact video variant URL from master
 * @param {string} [opts.audioUrl]      exact audio rendition URL from master
 * @param {boolean} [opts.preferSdr]
 * @param {boolean} [opts.preferAtmos]
 * @param {string} [opts.hookBase]
 * @param {string} opts.workDir         caller-owned private scratch dir
 * @param {string} opts.outputPath      final MP4 path
 * @param {object} [opts.meta]
 * @param {string} [opts.coverPath]
 * @param {boolean} [opts.makeThumb]
 * @param {string} [opts.thumbPath]
 * @param {string} [opts.wasmPath]
 * @param {Map<string, Uint8Array>} [opts.keyCache]
 * @param {AbortSignal} [opts.signal]
 * @param {Function} [opts.onProgress]
 */
export async function processMvDownload(opts = {}) {
  const {
    adamId,
    directUrl,
    quality = '1080p',
    videoUrl: requestedVideoUrl,
    audioUrl: requestedAudioUrl,
    preferSdr = false,
    preferAtmos = false,
    hookBase = process.env.HOOK_BASE || 'http://127.0.0.1:31408',
    workDir,
    outputPath,
    meta = {},
    coverPath = null,
    makeThumb = false,
    thumbPath = null,
    wasmPath,
    keyCache,
    signal,
    onProgress
  } = opts;
  throwIfAborted(signal);
  if (!workDir) throw new Error('Missing workDir');
  if (!outputPath) throw new Error('Missing outputPath');
  if (!directUrl && !adamId) throw new Error('Missing adamId or directUrl');

  await fs.promises.mkdir(workDir, { recursive: true });
  const intermediateFiles = [];
  const cleanupIntermediates = async () => {
    for (const p of intermediateFiles) {
      try { await fs.promises.rm(p, { force: true }); } catch {}
    }
  };

  let selected = null;
  let usedDirect = false;

  if (directUrl) {
    assertAllowedMediaUrl(directUrl, hookBase);
    usedDirect = true;
    const directPath = path.join(workDir, 'direct.mp4');
    intermediateFiles.push(directPath);
    try {
      await downloadDirectVideo(directUrl, directPath, { signal, hookBase });
      const videoCodecs = (meta.directCodecs || meta.codecs || '');
      const directSpec = meta.directSpec || (meta.height ? `${meta.height}p` : 'SD');
      const result = await muxMvToMp4({
        directVideoPath: directPath,
        coverPath,
        outputPath,
        meta,
        videoCodecs,
        makeThumb,
        thumbPath,
        signal
      });
      return {
        ...result,
        spec: directSpec,
        qualityTag: directSpec,
        direct: true,
        selected: null
      };
    } finally {
      await cleanupIntermediates();
    }
  }

  // 1. master playlist
  let masterUrl = opts.masterUrl;
  let masterBody = opts.masterBody;
  if (!masterBody) {
    const parsed = await fetchMvMasterFromHook(adamId, { hookBase, signal, isEn: Boolean(opts.isEn) });
    masterUrl = parsed.masterUrl;
    masterBody = parsed.masterBody;
  }
  if (!masterUrl) throw new Error('Missing MV master URL');
  assertAllowedMediaUrl(masterUrl, hookBase);
  const master = parseMvMaster(masterBody, masterUrl);
  if (!master.videos.length) throw new Error('No video tracks in MV master playlist');

  // 2. select tracks (支持独立音频轨，也兼容极少数音视频合流单轨 MV)
  selected = selectMvTracks(master, {
    quality,
    videoUrl: requestedVideoUrl,
    audioUrl: requestedAudioUrl,
    preferSdr,
    preferAtmos
  });

  // 3. download + decrypt track(s) with one isolated WASM session
  //    音视频双轨各自持有独立的 WASM stream name ('video' / 'audio')，网络分片 I/O 并发拉流，
  //    WASM 解密在 JS 单线程同步执行完全无竞态；任一轨道失败立即 abort 另一轨道。
  let wasm = null;
  const videoPath = path.join(workDir, 'video.fmp4');
  const hasSeparateAudio = Boolean(selected.audio && selected.audio.url);
  const audioPath = hasSeparateAudio ? path.join(workDir, 'audio.fmp4') : null;
  intermediateFiles.push(videoPath);
  if (audioPath) intermediateFiles.push(audioPath);
  const sharedKeys = keyCache || new Map();
  const sharedKeyInFlight = new Map();
  const pairAbort = new AbortController();
  const onPairExternalAbort = () => pairAbort.abort(signal.reason || makeAbortError());
  if (signal) {
    if (signal.aborted) throw makeAbortError(signal.reason);
    signal.addEventListener('abort', onPairExternalAbort, { once: true });
  }
  try {
    wasm = await createMediaWasmSession({ wasmPath });
    const runTrack = (trackOpts) => downloadAndDecryptMvTrack(trackOpts).catch((err) => {
      if (!pairAbort.signal.aborted) pairAbort.abort(err);
      throw err;
    });
    const videoPromise = runTrack({
      trackUrl: selected.video.url,
      trackName: 'video',
      baseId: 1,
      outPath: videoPath,
      hookBase,
      adamId,
      wasm,
      signal: pairAbort.signal,
      keyCache: sharedKeys,
      keyInFlight: sharedKeyInFlight,
      onProgress: (info) => { try { onProgress?.({ track: 'video', ...info }); } catch {} }
    });
    const audioPromise = hasSeparateAudio
      ? runTrack({
          trackUrl: selected.audio.url,
          trackName: 'audio',
          baseId: 100,
          outPath: audioPath,
          hookBase,
          adamId,
          wasm,
          signal: pairAbort.signal,
          keyCache: sharedKeys,
          keyInFlight: sharedKeyInFlight,
          onProgress: (info) => { try { onProgress?.({ track: 'audio', ...info }); } catch {} }
        })
      : Promise.resolve({ duration: 0 });
    const [videoInfo, audioInfo] = await Promise.all([videoPromise, audioPromise]);

    // 4. mux
    const result = await muxMvToMp4(hasSeparateAudio
      ? {
          videoPath,
          audioPath,
          coverPath,
          outputPath,
          meta,
          videoCodecs: selected.codecs,
          makeThumb,
          thumbPath,
          signal
        }
      : {
          directVideoPath: videoPath,
          coverPath,
          outputPath,
          meta,
          videoCodecs: selected.codecs,
          makeThumb,
          thumbPath,
          signal
        });

    // 5. drop intermediates immediately after a successful mux (also removes direct.mp4 if any)
    await cleanupIntermediates();
    return {
      ...result,
      spec: selected.spec,
      qualityTag: selected.qualityTag,
      direct: false,
      selected: {
        videoUrl: selected.video.url,
        audioUrl: selected.audio ? selected.audio.url : null,
        height: selected.height,
        width: selected.width,
        resolution: selected.resolution,
        videoRange: selected.videoRange,
        codecs: selected.codecs,
        audioCodec: selected.audioCodec,
        duration: Math.max(videoInfo.duration || 0, audioInfo.duration || 0)
      }
    };
  } catch (err) {
    await cleanupIntermediates();
    throw err;
  } finally {
    if (signal) {
      try { signal.removeEventListener('abort', onPairExternalAbort); } catch {}
    }
    try { wasm?.dispose(); } catch {}
    wasm = null;
  }
}

export default {
  MV_DEFAULT_WASM_PATH,
  isAllowedAppleMediaUrl,
  parseHlsAttributes,
  parseMvMaster,
  parseMvMedia,
  selectMvTracks,
  buildMvPresets,
  getMvWasmModule,
  createMediaWasmSession,
  downloadAndDecryptMvTrack,
  downloadDirectVideo,
  probeMvMp4,
  makeMvThumbnail,
  muxMvToMp4,
  processMvDownload
};
