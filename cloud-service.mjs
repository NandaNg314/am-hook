/**
 * cloud-service.mjs
 * 
 * am-hook VPS 2000M 极速云端转存服务
 * 监听: 127.0.0.1:31409
 * 
 * 核心功能:
 * 1. 接收客户端请求 (adamId 或 hookFileUrl + 元数据 + 歌词 + 目标音质)
 * 2. VPS 内网向 127.0.0.1:31408 请求解密音频流 (Apple CDN 2Gbps 直连，约 0.4s)
 * 3. 并行抓取高清封面并解析纯净歌词
 * 4. 原生免转码 MP4 结构注入元数据与内嵌歌词 (约 0.02s)
 * 5. VPS 极速直传 Gofile 网盘，支持专辑/歌单归集到同一文件夹 (约 1.8s)
 * 6. 可选同步生成并上传独立 .lrc 歌词文件
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import dns from 'node:dns';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  ByteBoundedLruCache,
  resolveWorkTmpDir,
  readFileHead,
  downloadUrlToFileWithDec3,
  defragAndTagMp4File,
  allocateExclusivePath,
  writeTextExclusiveAsync
} from './utils/mp4Stream.mjs';
import {
  planStoredZip,
  writeStoredZipFile,
  postMultipartZipStream,
  postMultipartFileStream
} from './utils/streamZip.mjs';
import {
  isAllowedAppleMediaUrl,
  parseMvMaster,
  selectMvTracks,
  buildMvPresets,
  processMvDownload
} from './utils/mvTransfer.mjs';

dns.setDefaultResultOrder('ipv4first');

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// 自动加载 .env 配置文件 (如果存在)
try {
  const envPath = path.join(__dirname, '.env');
  if (fs.existsSync(envPath)) {
    const envContent = fs.readFileSync(envPath, 'utf8');
    for (const line of envContent.split('\n')) {
      const match = line.match(/^\s*([\w.-]+)\s*=\s*(.*)?\s*$/);
      if (match) {
        const key = match[1];
        let val = (match[2] || '').trim().replace(/^['"]|['"]$/g, '');
        if (!process.env[key]) process.env[key] = val;
      }
    }
  }
} catch {}

const PORT = process.env.CLOUD_PORT || 31409;
const HOST = process.env.CLOUD_HOST || '127.0.0.1';
const getHookBase = () => (process.env.HOOK_BASE || 'http://127.0.0.1:31408').replace(/\/+$/, '');
const getWrapperBase = () => (process.env.WRAPPER_BASE || 'http://127.0.0.1:12340').replace(/\/+$/, '');

// CENC/M4P 老歌 webplayback 回退解密链：HLS 重组加密 fMP4 -> Widevine 换 Key -> cenc-tool 解密
const getWvPy = () => process.env.WV_PY || '/home/ubuntu/am-hook/tools/wv_env/bin/python';
const getWvKeyScript = () => process.env.WV_KEY_SCRIPT || '/home/ubuntu/am-hook/tools/wv/get_wv_key.py';
const getCencToolPath = () => process.env.CENC_TOOL_PATH || '/home/ubuntu/am-hook/target/release/cenc-tool';

/* ==================== 统一结构化错误与子进程取消工具 ==================== */

/**
 * 构造携带 HTTP 状态码与标准 errorCode 的服务错误对象，避免所有错误被打平为 500。
 */
function createServiceError(message, { statusCode = 500, errorCode = 'TRANSFER_ERROR', cause } = {}) {
  const err = new Error(message || 'Transfer error', cause !== undefined ? { cause } : undefined);
  err.statusCode = statusCode;
  err.errorCode = errorCode;
  return err;
}

/** 统一中英双语标准错误文案（与其他服务/前端 100% 对齐） */
function standardErrorMessage(errorCode, isEn = false, fallback = '') {
  switch (errorCode) {
    case 'REGION_UNAVAILABLE':
      return isEn
        ? 'This item is not available in our Turkey storefront account.'
        : '我们当前土耳其区账号没有这个资源（仅在部分其他地区上架）';
    case 'MEDIA_TYPE_MV':
      return isEn
        ? 'This item is a Music Video; download it via the MV page or /mv.'
        : '该条目是 MV 视频（非音频），请使用 MV 页面或 /mv 单独下载';
    case 'UPSTREAM_RATE_LIMITED':
      return isEn
        ? 'Apple API is temporarily rate-limiting requests, please try again later.'
        : 'Apple 接口触发临时限流，请稍后再试';
    case 'SESSION_EXPIRED':
      return isEn
        ? 'Resolver account session or subscription error, please contact the site administrator.'
        : '解析账号会话或订阅异常，请联系站长检查';
    case 'UPSTREAM_TIMEOUT':
      return isEn
        ? 'Request to Apple or resolver timed out, please try again later.'
        : '请求 Apple 或解析服务超时，请稍后重试';
    default:
      return fallback || (isEn ? 'Transfer failed' : '转存失败');
  }
}

/** 判断 URL 是否指向视频多轨流（专辑附赠 MV 混入 webplayback 音频回退） */
function isMvWebplaybackUrl(url) {
  return /(?:^|[?&/])aec=(?:HD|4K|SD)(?:[&#/\s]|$)/i.test(String(url || ''));
}

/** 判断是否为瞬时流中断/连接重置（非客户端主动 abort 时适合自动重试一次） */
function isTransientStreamError(err) {
  if (!err) return false;
  const hay = [
    err.message,
    err.code,
    err.name,
    err.cause?.message,
    err.cause?.code,
    err.cause?.name
  ].filter(Boolean).join(' ');
  return /terminated|ECONNRESET|UND_ERR_SOCKET|socket hang up|other side closed/i.test(hay);
}

function isTimeoutError(err) {
  if (!err) return false;
  const hay = [err.name, err.code, err.message, err.cause?.code, err.cause?.message].filter(Boolean).join(' ');
  return err.name === 'TimeoutError' || err.code === 'ETIMEDOUT' || /timed?\s?out|ETIMEDOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT/i.test(hay);
}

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

function combineAbortSignals(signal, timeoutMs) {
  const t = AbortSignal.timeout(timeoutMs);
  if (!signal) return t;
  if (signal.aborted) return signal;
  return AbortSignal.any([signal, t]);
}

function sleepWithSignal(ms, signal) {
  if (signal?.aborted) return Promise.reject(makeAbortError(signal.reason));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeAbortError(signal.reason));
    };
    const timer = setTimeout(() => {
      if (signal) {
        try { signal.removeEventListener('abort', onAbort); } catch {}
      }
      resolve();
    }, ms);
    timer.unref?.();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 执行外部子进程（python / cenc-tool / ffmpeg / ffprobe），
 * 支持外部 AbortSignal 与超时先 SIGTERM、1.5s 后兜底 SIGKILL 防止僵尸进程残留。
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

/** 根据上游状态码与标准 errorCode 归一化构造服务错误 */
function classifyUpstreamResponseError({ status = 0, errorCode = '', msg = '', isEn = false, defaultMsg = '' } = {}) {
  const code = String(errorCode || '').trim();
  const rawMsg = String(msg || '').trim();
  if (status === 451 || code === 'REGION_UNAVAILABLE') {
    return createServiceError(standardErrorMessage('REGION_UNAVAILABLE', isEn), {
      statusCode: 451,
      errorCode: 'REGION_UNAVAILABLE'
    });
  }
  if (code === 'MEDIA_TYPE_MV') {
    return createServiceError(standardErrorMessage('MEDIA_TYPE_MV', isEn), {
      statusCode: 422,
      errorCode: 'MEDIA_TYPE_MV'
    });
  }
  if (status === 429 || code === 'UPSTREAM_RATE_LIMITED') {
    return createServiceError(standardErrorMessage('UPSTREAM_RATE_LIMITED', isEn), {
      statusCode: 429,
      errorCode: 'UPSTREAM_RATE_LIMITED'
    });
  }
  if (status === 503 || code === 'SESSION_EXPIRED') {
    return createServiceError(standardErrorMessage('SESSION_EXPIRED', isEn), {
      statusCode: 503,
      errorCode: 'SESSION_EXPIRED'
    });
  }
  if (status === 504 || code === 'UPSTREAM_TIMEOUT') {
    return createServiceError(standardErrorMessage('UPSTREAM_TIMEOUT', isEn), {
      statusCode: 504,
      errorCode: 'UPSTREAM_TIMEOUT'
    });
  }
  if (status === 400) {
    return createServiceError(rawMsg || defaultMsg || 'Bad request', {
      statusCode: 400,
      errorCode: code || 'BAD_REQUEST'
    });
  }
  if (code === 'DECRYPT_ERROR') {
    return createServiceError(rawMsg || defaultMsg || (isEn ? 'Decryption failed' : '解密失败'), {
      statusCode: 500,
      errorCode: 'DECRYPT_ERROR'
    });
  }
  if (status === 502 || code === 'UPSTREAM_ERROR') {
    return createServiceError(rawMsg || defaultMsg || (isEn ? 'Upstream service error (HTTP 502)' : '上游服务错误 (HTTP 502)'), {
      statusCode: 502,
      errorCode: 'UPSTREAM_ERROR'
    });
  }
  const normalizedStatus = (status >= 400 && status < 500) ? status : 502;
  return createServiceError(
    rawMsg || defaultMsg || (isEn ? `Upstream error (HTTP ${status || 502})` : `上游解析失败 (HTTP ${status || 502})`),
    { statusCode: normalizedStatus, errorCode: code || 'UPSTREAM_ERROR' }
  );
}

/** 统一 HTTP JSON 错误收口：按 err.statusCode / err.errorCode 精确返回，不再打平为 500 */
function sendStructuredError(res, err, { isEn = false, logPrefix = '[Cloud-Transfer]', defaultErrorCode = 'TRANSFER_ERROR' } = {}) {
  const rawMsg = err?.message || String(err || 'Unknown error');
  let statusCode = Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode <= 599
    ? err.statusCode
    : 0;
  let errorCode = typeof err?.errorCode === 'string' && err.errorCode.trim()
    ? err.errorCode.trim()
    : '';

  if (!statusCode) {
    if (errorCode === 'REGION_UNAVAILABLE') statusCode = 451;
    else if (errorCode === 'MEDIA_TYPE_MV') statusCode = 422;
    else if (errorCode === 'UPSTREAM_RATE_LIMITED') statusCode = 429;
    else if (errorCode === 'SESSION_EXPIRED') statusCode = 503;
    else if (errorCode === 'UPSTREAM_TIMEOUT' || isTimeoutError(err)) {
      statusCode = 504;
      errorCode = errorCode || 'UPSTREAM_TIMEOUT';
    } else if (errorCode === 'UPSTREAM_ERROR') {
      statusCode = 502;
    } else {
      statusCode = 500;
    }
  }
  if (!errorCode) {
    if (statusCode === 451) errorCode = 'REGION_UNAVAILABLE';
    else if (statusCode === 422) errorCode = 'MEDIA_TYPE_MV';
    else if (statusCode === 429) errorCode = 'UPSTREAM_RATE_LIMITED';
    else if (statusCode === 503) errorCode = 'SESSION_EXPIRED';
    else if (statusCode === 504) errorCode = 'UPSTREAM_TIMEOUT';
    else if (statusCode === 502) errorCode = 'UPSTREAM_ERROR';
    else if (statusCode === 400) errorCode = 'BAD_REQUEST';
    else errorCode = defaultErrorCode;
  }

  let userErr = rawMsg;
  if (
    errorCode === 'REGION_UNAVAILABLE' ||
    errorCode === 'MEDIA_TYPE_MV' ||
    errorCode === 'UPSTREAM_RATE_LIMITED' ||
    errorCode === 'SESSION_EXPIRED' ||
    errorCode === 'UPSTREAM_TIMEOUT'
  ) {
    userErr = standardErrorMessage(errorCode, isEn, rawMsg);
  }

  console.error(`${logPrefix} 错误 [${statusCode}/${errorCode}]:`, rawMsg);
  if (!res.writableEnded) {
    res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ status: 'error', error: userErr, errorCode }));
  }
}

// 繁简字转换字典 (OpenCC 词表)
let t2sMap = {};
try {
  const t2sPath = path.join(__dirname, 't2s.json');
  if (fs.existsSync(t2sPath)) {
    const raw = JSON.parse(fs.readFileSync(t2sPath, 'utf8'));
    if (raw.t && raw.s) {
      const tArr = Array.from(raw.t);
      const sArr = Array.from(raw.s);
      for (let i = 0; i < tArr.length; i++) {
        t2sMap[tArr[i]] = sArr[i];
      }
    } else {
      Object.assign(t2sMap, raw);
    }
  }
} catch (e) {
  console.warn('加载 t2s.json 失败:', e.message);
}

// 补充常用繁简口语字
const EXTRA_T2S = {
  '著': '着',
  '妳': '你',
  '牠': '它',
  '週': '周',
  '裡': '里',
  '麽': '么',
  '係': '系',
  '佈': '布',
  '併': '并',
  '傢': '家',
  '儘': '尽',
  '軼': '轶'
};
Object.assign(t2sMap, EXTRA_T2S);

// 内存级高清封面缓存：条数 + 总字节双上限 LRU（默认 <=200 条且总计 <=32MiB，单张 >8MiB 不常驻缓存但当前曲目仍原图无损嵌入）
const COVER_CACHE_MAX = Math.max(1, parseInt(process.env.COVER_CACHE_MAX_ITEMS || '200', 10));
const COVER_CACHE_MAX_BYTES = Math.max(1, parseInt(process.env.COVER_CACHE_MAX_MB || '32', 10)) * 1024 * 1024;
const COVER_CACHE_SINGLE_MAX_BYTES = Math.max(1, parseInt(process.env.COVER_CACHE_SINGLE_MAX_MB || '8', 10)) * 1024 * 1024;
const coverCache = new ByteBoundedLruCache({
  maxItems: COVER_CACHE_MAX,
  maxBytes: COVER_CACHE_MAX_BYTES,
  maxEntryBytes: COVER_CACHE_SINGLE_MAX_BYTES,
  ttlMs: 3600000
});
function getCachedCover(url, now = Date.now()) {
  return coverCache.get(url, now);
}
function setCachedCover(url, buf, now = Date.now()) {
  return coverCache.set(url, buf, now);
}
function getCoverCacheStats() {
  return coverCache.stats();
}
setInterval(() => {
  coverCache.pruneExpired(Date.now());
}, 30 * 60 * 1000).unref();

const BATCH_ID_RE = /^[A-Za-z0-9_.-]{4,120}$/;
const SESSIONS_ROOT = '/tmp/am_sessions';

/** 校验 batchId 并解析为严格位于 /tmp/am_sessions/ 内的目录路径，阻断路径穿越 */
function resolveSafeSessionDir(batchId) {
  if (typeof batchId !== 'string' || !BATCH_ID_RE.test(batchId) || batchId.startsWith('.') || batchId.includes('..')) {
    throw new Error('Invalid batchId');
  }
  const root = path.resolve(SESSIONS_ROOT);
  const resolved = path.resolve(root, batchId);
  if (!resolved.startsWith(root + path.sep)) {
    throw new Error('Invalid batchId path');
  }
  return resolved;
}

/** 解析必须严格位于 /tmp/ 下的文件或目录路径，阻断任意路径读写 */
function resolveSafeTmpPath(targetPath, { isFileName = false } = {}) {
  const tmpRoot = path.resolve('/tmp');
  const resolved = isFileName ? path.resolve(tmpRoot, path.basename(String(targetPath || ''))) : path.resolve(String(targetPath || ''));
  if (!resolved.startsWith(tmpRoot + path.sep)) {
    throw new Error('Invalid output path: must stay inside /tmp');
  }
  return resolved;
}

/**
 * 供本地零拷贝传输给不同 UID 进程（例如 Docker 内的 telegram-bot-api uid=101）时，
 * 将 mkdtemp 创建的私有 0700 目录开放穿越位（0711，仍禁止枚举目录内文件）并确保产物文件可读（0644）。
 */
async function makeLocalShareReadable(dirPath, filePaths = []) {
  if (process.platform === 'win32') return;
  if (dirPath) {
    try { await fs.promises.chmod(dirPath, 0o711); } catch {}
  }
  for (const fp of filePaths) {
    if (!fp) continue;
    try { await fs.promises.chmod(fp, 0o644); } catch {}
  }
}

/** 校验封面 URL，仅允许 Apple CDN HTTPS 地址以防 SSRF */
function isAllowedCoverUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ''));
    if (parsed.protocol !== 'https:') return false;
    if (parsed.port && parsed.port !== '443') return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'mzstatic.com' || host.endsWith('.mzstatic.com') || host === 'apple.com' || host.endsWith('.apple.com');
  } catch {
    return false;
  }
}


/**
 * 繁体中文转简体中文
 * 智能保留：英文、数字、标点符号以及日文假名（若为日语歌则原样保留假名与日本汉字）
 */
function toSimplifiedChinese(text) {
  if (!text || typeof text !== 'string') return text;
  // 如果包含日文假名（平假名 \u3040-\u309F 或 片假名 \u30A0-\u30FF），判定为日语，原样保留
  if (/[\u3040-\u309F\u30A0-\u30FF]/.test(text)) {
    return text;
  }
  let out = '';
  for (const ch of text) {
    out += t2sMap[ch] || ch;
  }
  return out;
}

// 常见港台/海外华语艺人英文艺名、拼音与别名全量映射表 (涵盖主流歌手，杜绝英文艺名)
const CHINESE_ARTIST_ALIASES = {
  // 张惠妹系列
  'amei': '张惠妹',
  'a-mei': '张惠妹',
  'amit': '张惠妹',
  'chang hui-mei': '张惠妹',
  // 陈绮贞 / 陈奕迅 / 方大同
  'cheer chen': '陈绮贞',
  'chen chi-chen': '陈绮贞',
  'eason chan': '陈奕迅',
  'chan yik-shun': '陈奕迅',
  'khalil fong': '方大同',
  // 周杰伦 / 陶喆 / 王力宏 / 林俊杰
  'jay chou': '周杰伦',
  'chou chieh-lun': '周杰伦',
  'david tao': '陶喆',
  'tao che-sheng': '陶喆',
  'wang leehom': '王力宏',
  'leehom wang': '王力宏',
  'jj lin': '林俊杰',
  'wayne lin': '林俊杰',
  // 中国摇滚 / 民谣系列
  'zhang chu': '张楚',
  'dou wei': '窦唯',
  'he yong': '何勇',
  'tang dynasty': '唐朝',
  'black panther': '黑豹',
  'cui jian': '崔健',
  'wang feng': '汪峰',
  'xu wei': '许巍',
  'pu shu': '朴树',
  // 王菲 / 邓紫棋 / 蔡依林 / 孙燕姿
  'faye wong': '王菲',
  'shirley wong': '王菲',
  'g.e.m.': '邓紫棋',
  'gem': '邓紫棋',
  'g.e.m': '邓紫棋',
  'gloria tang': '邓紫棋',
  'jolin tsai': '蔡依林',
  'tsai i-ling': '蔡依林',
  'stefanie sun': '孙燕姿',
  'sun yan-zi': '孙燕姿',
  // 梁静茹 / 五月天 / 苏打绿 / 卢广仲 / 林宥嘉
  'fish leong': '梁静茹',
  'jasmine leong': '梁静茹',
  'mayday': '五月天',
  'sodagreen': '苏打绿',
  'oaeen': '苏打绿',
  'crowd lu': '卢广仲',
  'lu kwang-chung': '卢广仲',
  'yoga lin': '林宥嘉',
  'lin yu-chia': '林宥嘉',
  // S.H.E / 田馥甄 / 任家萱 / 陈嘉桦
  's.h.e': 'S.H.E',
  'she': 'S.H.E',
  'hebe tien': '田馥甄',
  'hebe': '田馥甄',
  'selina ren': '任家萱',
  'selina': '任家萱',
  'ella chen': '陈嘉桦',
  'ella': '陈嘉桦',
  // 蔡健雅 / 戴佩妮 / 刘若英 / 莫文蔚
  'tanya chua': '蔡健雅',
  'penny tai': '戴佩妮',
  'rene liu': '刘若英',
  'karen mok': '莫文蔚',
  // 杨丞琳 / 王心凌 / 周兴哲 / 萧敬腾 / 杨宗纬
  'rainie yang': '杨丞琳',
  'cyndi wang': '王心凌',
  'eric chou': '周兴哲',
  'jam hsiao': '萧敬腾',
  'aska yang': '杨宗纬',
  // 安溥 / 张悬 / 魏如萱 / 徐佳莹 / 艾怡良 / 王若琳 / 黄丽玲
  'anpu': '安溥',
  'deserts chang': '张悬',
  'waa wei': '魏如萱',
  'lala hsu': '徐佳莹',
  'eve ai': '艾怡良',
  'joanna wang': '王若琳',
  'a-lin': '黄丽玲',
  'alin': '黄丽玲',
  'huang li-ling': '黄丽玲',
  // 四大天王 & 乐坛巨星
  'jacky cheung': '张学友',
  'andy lau': '刘德华',
  'aaron kwok': '郭富城',
  'leon lai': '黎明',
  'leslie cheung': '张国荣',
  'anita mui': '梅艳芳',
  'teresa teng': '邓丽君',
  'beyond': 'Beyond',
  'wakin chau': '周华健',
  'emil chau': '周华健',
  'emil wakin chau': '周华健',
  'jonathan lee': '李宗盛',
  'chyi chin': '齐秦',
  'chyi yu': '齐豫',
  'dave wang': '王杰',
  'jeff chang': '张信哲',
  'phil chang': '张宇',
  'angus tung': '童安格',
  'samuel tai': '邰正宵',
  'steve chou': '周传雄',
  'harlem yu': '庾澄庆',
  'george lam': '林子祥',
  'sally yeh': '叶倩文',
  'sandy lam': '林忆莲',
  'priscilla chan': '陈慧娴',
  'vivian chow': '周慧敏',
  'kelly chen': '陈慧琳',
  'sammi cheng': '郑秀文',
  'gigi leung': '梁咏琪',
  'coco lee': '李玟',
  // 香港中生代与新生代
  'hins cheung': '张敬轩',
  'joey yung': '容祖儿',
  'leo ku': '古巨基',
  'miriam yeung': '杨千嬅',
  'hacken lee': '李克勤',
  'edison chen': '陈冠希',
  'shawn yue': '余文乐',
  'pakho chau': '周柏豪',
  'terence lam': '林家谦',
  'keung to': '姜涛',
  'anson lo': '卢瀚霆',
  'mc cheung': '张天赋',
  'gareth.t': '汤令山',
  'jay fung': '冯允谦',
  'aga': 'AGA 江海迦',
  'gin lee': '李幸倪',
  'jace chan': '陈凯咏',
  'cloud wan': '云浩影',
  'panther chan': '陈蕾',
  'kaho hung': '洪嘉豪',
  'jeffrey ngai': '魏浚笙',
  'mike tsang': '曾比特',
  'gigi yim': '炎明熹',
  // 独立乐团与新潮乐队
  'accusefive': '告五人',
  'deca joins': 'deca joins',
  'sunset rollercoaster': '落日飞车',
  'omnipotent youth society': '万能青年旅店',
  'new pants': '新裤子',
  'second hand rose': '二手玫瑰',
  'no party for cao dong': '草东没有派对',
  'my little airport': 'my little airport',
  // 内地主流唱作人与流行艺人
  'yicheng shen': '沈以诚',
  'joker xue': '薛之谦',
  'vae xu': '许嵩',
  'silence wang': '汪苏泷',
  'ronghao li': '李荣浩',
  'hua chenyu': '华晨宇',
  'mao buyi': '毛不易',
  'charlie zhou': '周深',
  'tia ray': '袁娅维',
  'lexie liu': '刘柏辛',
  'jackson wang': '王嘉尔',
  'lay zhang': '张艺兴',
  'mc hotdog': '热狗',
  'soft lipa': '蛋堡',
  'higher brothers': '更高兄弟',
  'yico tseng': '曾轶可',
  'tseng yico': '曾轶可',
  'yico': '曾轶可',
  'leah dou': '窦靖童',
  'elva hsiao': '萧亚轩',
  'angela chang': '张韶涵',
  'angela zhang': '张韶涵',
  'yisa yu': '郁可唯',
  'sara liu': '刘惜君',
  'jane zhang': '张靓颖',
  'chris lee': '李宇春',
  'bibi zhou': '周笔畅',
  'shang wenjie': '尚雯婕',
  'tan weiwei': '谭维维',
  'della ding': '丁当',
  'ding dang': '丁当',
  'momo wu': '吴莫愁',
  'curley g': '希林娜依·高',
  'vava': '毛衍七',
  'sunnee': '杨芸晴',
  'amber kuo': '郭采洁',
  'valen hsu': '许茹芸',
  'tarcy su': '苏慧伦',
  'winnie hsin': '辛晓琪',
  'mavis fan': '范晓萱',
  'shunza': '顺子',
  'wanfang': '万芳',
  'peggy hsu': '许哲珮',
  // 港台经典与独立音乐人补充
  'anthony wong': '黄耀明',
  'wong yiu-ming': '黄耀明',
  'denise ho': '何韵诗',
  'hocc': '何韵诗',
  'tat ming pair': '达明一派',
  'tom chang': '张雨生',
  'chang yu-sheng': '张雨生',
  'bobby chen': '陈升',
  'chen sheng': '陈升',
  'samuel hui': '许冠杰',
  'paula tsui': '徐小凤',
  'roman tam': '罗文',
  'danny chan': '陈百强',
  'alan tam': '谭咏麟',
  'kenny bee': '钟镇涛',
  'shirley kwan': '关淑怡',
  'cass phang': '彭羚',
  'f.i.r.': '飞儿乐团',
  'power station': '动力火车',
  'charlene choi': '蔡卓妍',
  'gillian chung': '钟欣潼',
  'fiona sit': '薛凯琪',
  'kay tse': '谢安琪',
  'ivana wong': '王菀之',
  'endy chau': '周国贤',
  'juno mak': '麦浚龙',
  'ellen loo': '卢凯彤',
  'eman lam': '林二汶',
  'lo ta-yu': '罗大佑',
  'luo dayou': '罗大佑',
  'wu bai': '伍佰',
  'wubai': '伍佰',
  'richie jen': '任贤齐',
  'ronald cheng': '郑中基',
  'andy hui': '许志安',
  'william so': '苏永康',
  'edmond leung': '梁汉文',
  'dicky cheung': '张卫健',
  'nicholas tse': '谢霆锋',
  'jordan chan': '陈小春',
  'ekin cheng': '郑伊健',
  'raymond lam': '林峯',
  'alfred hui': '许廷铿',
  'hubert wu': '胡鸿钧',
  'jinny ng': '吴若希',
  'hana kuk': '菊梓乔'
};

/**
 * 判定艺人名（含合唱拆分后的任一成员）是否命中华语艺人别名表
 */
function isChineseArtistAlias(rawArtist) {
  if (!rawArtist || typeof rawArtist !== 'string') return false;
  const trimmed = rawArtist.trim();
  if (CHINESE_ARTIST_ALIASES[trimmed.toLowerCase()]) return true;
  const parts = trimmed.split(/\s*(?:,|&|\/|feat\.|ft\.)\s*/i);
  return parts.some((p) => Boolean(CHINESE_ARTIST_ALIASES[p.trim().toLowerCase()]));
}

/**
 * 判定流派名称是否属于华语音乐范畴
 */
function isChineseGenre(genre) {
  if (!genre) return false;
  const text = Array.isArray(genre) ? genre.join(' ') : String(genre);
  return /国语|粤语|华语|中国|台湾|香港|台语|mandopop|cantopop|c-pop|chinese|taiwan|hong\s*kong|hokkien/i.test(text);
}

/**
 * 规范化艺人名称：
 * 1. 英文模式 (isEn=true) 下原样保留，不做任何华语别名映射与繁简转换
 * 2. 中文模式下优先查阅港台英文艺名/官方别名映射表 (如 aMEI -> 张惠妹, Eason Chan -> 陈奕迅)
 * 3. 支持合唱形式拆分处理 (如 "aMEI & Jay Chou" -> "张惠妹 & 周杰伦")
 * 4. 繁体中文自动规范为简体 (日语平假名/片假名保持原貌)
 */
function normalizeArtistName(rawArtist, isEn = false) {
  if (!rawArtist || typeof rawArtist !== 'string') return rawArtist;
  const trimmed = rawArtist.trim();
  if (isEn) return trimmed;
  const lower = trimmed.toLowerCase();

  // 1. 直接命中别名映射
  if (CHINESE_ARTIST_ALIASES[lower]) {
    return CHINESE_ARTIST_ALIASES[lower];
  }

  // 2. 多艺人合唱形式拆分判定 (&, feat., ft., 逗号, 斜杠)
  const splitRegex = /(\s*(?:,|&|\/|feat\.|ft\.)\s*)/i;
  if (splitRegex.test(trimmed)) {
    const parts = trimmed.split(splitRegex);
    let matched = false;
    const mapped = parts.map((part, idx) => {
      if (idx % 2 === 0) {
        const pLower = part.trim().toLowerCase();
        if (CHINESE_ARTIST_ALIASES[pLower]) {
          matched = true;
          return CHINESE_ARTIST_ALIASES[pLower];
        }
        return toSimplifiedChinese(part);
      }
      return part;
    }).join('');
    if (matched) return mapped;
  }

  return toSimplifiedChinese(trimmed);
}

/**
 * 封装 ZIP 归档文件（纯 Node 流式写入，供 noUpload / TG 本地分卷使用）：
 * 1. 强制写入 PKZIP Bit 11 (0x0800) UTF-8 标识位，兼容 Windows 资源管理器中文文件名
 * 2. 采用 ZIP_STORED (Store 0，无额外压缩计算)，超 4GiB 自动切换 ZIP64
 * 3. 不再拉起 python3 子进程，同时彻底消除 500 首长文件名命令行参数超限 (E2BIG)
 */
async function packZipFolder(sourceDir, outputZipPath, fileList = null) {
  await writeStoredZipFile(sourceDir, outputZipPath, fileList);
}

// Gofile 服务器池缓存（5 分钟）与故障节点黑名单（5 分钟冷却，避免重试反复命中同一坏节点）
const GOFILE_SERVER_CACHE_TTL_MS = 5 * 60 * 1000;
const GOFILE_BLACKLIST_TTL_MS = 5 * 60 * 1000;
const GOFILE_FALLBACK_SERVERS = ['store1', 'store2', 'store3', 'store4', 'store5'];
let cachedServers = [];
let serverExpiresAt = 0;
let gofileServerCursor = 0;
const gofileServerBlacklist = new Map(); // serverName -> expiresAt

function pruneGofileBlacklist(now = Date.now()) {
  for (const [name, exp] of gofileServerBlacklist.entries()) {
    if (now >= exp) gofileServerBlacklist.delete(name);
  }
}

function markGofileServerFailed(serverName, now = Date.now()) {
  if (!serverName || serverName === 'custom') return;
  gofileServerBlacklist.set(String(serverName), now + GOFILE_BLACKLIST_TTL_MS);
}

function _resetGofileServerState() {
  cachedServers = [];
  serverExpiresAt = 0;
  gofileServerCursor = 0;
  gofileServerBlacklist.clear();
}

async function getGofileServer({ exclude = [], signal = null, forceRefresh = false } = {}) {
  if (signal?.aborted) throw makeAbortError(signal.reason);
  const now = Date.now();
  pruneGofileBlacklist(now);

  const blocked = new Set(exclude.filter(Boolean));
  for (const [name, exp] of gofileServerBlacklist.entries()) {
    if (now < exp) blocked.add(name);
  }

  const hasHealthyCached = cachedServers.some((name) => !blocked.has(name));
  if (forceRefresh || now >= serverExpiresAt || !hasHealthyCached) {
    try {
      const apiUrl = process.env.GOFILE_SERVERS_API || 'https://api.gofile.io/servers';
      const res = await fetch(apiUrl, { signal: combineAbortSignals(signal, 6000) });
      const json = await res.json();
      if (json.status === 'ok' && json.data && Array.isArray(json.data.servers) && json.data.servers.length) {
        const names = [...new Set(json.data.servers.map((s) => s?.name).filter(Boolean))];
        if (names.length) {
          cachedServers = names;
          serverExpiresAt = now + GOFILE_SERVER_CACHE_TTL_MS;
        }
      }
    } catch (err) {
      if (signal?.aborted) throw makeAbortError(signal.reason);
      console.warn('[Gofile] 获取服务器列表失败:', err.message);
    }
  }

  const pickRotating = (list) => {
    const avail = list.filter((name) => !blocked.has(name));
    if (!avail.length) return null;
    const picked = avail[gofileServerCursor % avail.length];
    gofileServerCursor = (gofileServerCursor + 1) % 1000000;
    return picked;
  };

  return (
    pickRotating(cachedServers) ||
    pickRotating(GOFILE_FALLBACK_SERVERS) ||
    cachedServers.find((name) => !exclude.includes(name)) ||
    GOFILE_FALLBACK_SERVERS.find((name) => !exclude.includes(name)) ||
    cachedServers[0] ||
    'store1'
  );
}

// Gofile 单次上传硬上限：实测 >4GB 会被服务端直接断连（UND_ERR_SOCKET other side closed），
// 3GB/4GB 正常，5GB/5.6GB 必挂。因此超过该阈值必须分卷，阈值留 200MB 余量。
const GOFILE_MAX_PART_BYTES = 3.8 * 1024 * 1024 * 1024;

/**
 * 上传单个文件到 Gofile（游客或指定 folderId/token）。成功返回 Gofile 的 data 载荷。
 * 注意：Gofile 无「预先建空文件夹」的公开端点；游客首次上传时服务端会自动建好文件夹，
 * 后续文件把该 folderId/token 传回来即可全部归集到同一分享页。
 */
async function uploadFileToGofile(
  filePath,
  fileName,
  { folderId, token, timeoutMs = 300000, mimeType = 'application/zip', endpointOverride = null, signal = null } = {}
) {
  if (signal?.aborted) throw makeAbortError(signal.reason);
  let statSize = 0;
  try {
    statSize = (await fs.promises.stat(filePath)).size;
  } catch {}
  // 按文件体积动态放宽超时（最低保底 timeoutMs，按 512KB/s 保守估算，上限 30 分钟）
  const adaptiveTimeout = Math.min(1800000, Math.max(timeoutMs, 120000 + Math.ceil(statSize / (512 * 1024)) * 1000));

  let lastErr = null;
  const triedServers = [];
  for (let attempt = 1; attempt <= 2; attempt++) {
    if (signal?.aborted) throw makeAbortError(signal.reason);
    const srv = endpointOverride
      ? 'custom'
      : await getGofileServer({ exclude: triedServers, signal, forceRefresh: attempt > 1 });
    if (!endpointOverride) triedServers.push(srv);
    const targetUrl = endpointOverride || `https://${srv}.gofile.io/contents/uploadfile`;
    try {
      const upRes = await postMultipartFileStream(targetUrl, filePath, {
        fileName,
        fields: { folderId, token },
        mimeType,
        timeoutMs: adaptiveTimeout,
        signal
      });
      let upData;
      try {
        upData = JSON.parse(upRes.text);
      } catch {
        throw new Error(`Gofile 返回非 JSON 响应 (HTTP ${upRes.status}): ${String(upRes.text || '').slice(0, 160)}`);
      }
      if (!upRes.ok || upData.status !== 'ok') {
        throw new Error(`Gofile 上传失败: ${upData.status || `HTTP ${upRes.status}`}`);
      }
      return upData.data || {};
    } catch (err) {
      if (isAbortLikeError(err, signal)) throw makeAbortError(signal?.reason || err);
      lastErr = err;
      // 节点失效时拉黑 5 分钟并轮换到下一个健康节点
      if (!endpointOverride) {
        markGofileServerFailed(srv);
      }
      if (attempt === 1) {
        console.warn(`[Gofile] 节点 ${srv} 上传失败(${err.message})，已拉黑并切换节点重试...`);
      }
    }
  }
  throw lastErr;
}

/**
 * 零落盘流式 ZIP 直传 Gofile：
 * 不在磁盘上复制出中间 `.zip` 文件，预扫 CRC-32 算出精确 Content-Length 后直接流式推给 Gofile。
 * 节点失败时拉黑失效节点并复用已算好的 plan 切换节点重试一次（源文件完好在盘上）。
 */
async function uploadZipStreamToGofile(
  sourceDir,
  fileList,
  zipFileName,
  { folderId, token, timeoutMs = 300000, mimeType = 'application/zip', endpointOverride = null, signal = null } = {}
) {
  if (signal?.aborted) throw makeAbortError(signal.reason);
  const plan = await planStoredZip(sourceDir, fileList);
  const adaptiveTimeout = Math.min(1800000, Math.max(timeoutMs, 120000 + Math.ceil(plan.totalSize / (512 * 1024)) * 1000));

  let lastErr = null;
  const triedServers = [];
  for (let attempt = 1; attempt <= 2; attempt++) {
    if (signal?.aborted) throw makeAbortError(signal.reason);
    const srv = endpointOverride
      ? 'custom'
      : await getGofileServer({ exclude: triedServers, signal, forceRefresh: attempt > 1 });
    if (!endpointOverride) triedServers.push(srv);
    const targetUrl = endpointOverride || `https://${srv}.gofile.io/contents/uploadfile`;
    try {
      const upRes = await postMultipartZipStream(targetUrl, plan, {
        fileName: zipFileName,
        fields: { folderId, token },
        mimeType,
        timeoutMs: adaptiveTimeout,
        signal
      });
      let upData;
      try {
        upData = JSON.parse(upRes.text);
      } catch {
        throw new Error(`Gofile 返回非 JSON 响应 (HTTP ${upRes.status}): ${String(upRes.text || '').slice(0, 160)}`);
      }
      if (!upRes.ok || upData.status !== 'ok') {
        throw new Error(`Gofile 上传失败: ${upData.status || `HTTP ${upRes.status}`}`);
      }
      return { ...(upData.data || {}), zipSize: plan.totalSize, fileCount: plan.fileCount };
    } catch (err) {
      if (isAbortLikeError(err, signal)) throw makeAbortError(signal?.reason || err);
      lastErr = err;
      if (!endpointOverride) {
        markGofileServerFailed(srv);
      }
      if (attempt === 1) {
        console.warn(`[Gofile] 节点 ${srv} 流式 ZIP 上传失败(${err.message})，已拉黑并切换节点重试...`);
      }
    }
  }
  throw lastErr;
}

/**
 * 把会话目录按累计大小贪心切卷：每卷均为完整独立 ZIP，最后一卷收尾。
 * 单文件本身超限时单独成卷（避免后续曲目被它连带卡死）。
 */
function groupFilesByLimit(fileSizes, limitBytes) {
  const groups = [];
  let cur = [];
  let curBytes = 0;
  for (const f of fileSizes) {
    if (cur.length && curBytes + f.size > limitBytes) {
      groups.push(cur);
      cur = [];
      curBytes = 0;
    }
    cur.push(f.name);
    curBytes += f.size;
  }
  if (cur.length) groups.push(cur);
  return groups;
}

/**
 * 生成打包内的 error.log（英文内容，仅在确有失败曲目时生成）。
 * 由前端把逐曲失败信息随 finalize 请求带上来，避免服务端重复探测。
 * 返回写入的文件名，无失败则返回 null。
 */
function writeBatchErrorLog(sessionDir, failedTracks, albumName) {
  const list = Array.isArray(failedTracks) ? failedTracks.filter(Boolean) : [];
  if (!list.length) return null;

  const lines = [];
  lines.push('am-hook transfer error report');
  lines.push('==============================');
  lines.push(`Album / Playlist : ${albumName || 'Unknown'}`);
  lines.push(`Generated (UTC)  : ${new Date().toISOString()}`);
  lines.push(`Failed tracks    : ${list.length}`);
  lines.push('');
  lines.push('The following tracks could NOT be included in this archive:');
  lines.push('');
  list.forEach((t, i) => {
    const title = t.title || 'Unknown title';
    const artist = t.artist || 'Unknown artist';
    const album = t.album || '';
    const reason = String(t.error || 'Unknown error').replace(/\s+/g, ' ').trim();
    lines.push(`${String(i + 1).padStart(2, ' ')}. ${artist} - ${title}${album ? ` [${album}]` : ''}`);
    lines.push(`    Reason: ${reason}`);
    if (t.adamId) lines.push(`    Track ID: ${t.adamId}`);
    lines.push('');
  });
  lines.push('Possible causes:');
  lines.push('  - Track is not available in the storefront of the resolving account (regional exclusivity).');
  lines.push('  - Track is DRM-only and the web playback stream is incomplete or malformed.');
  lines.push('  - Upstream request timed out or was rate-limited; re-run the transfer for these tracks.');

  const fileName = '_INTERNAL_error.log.txt';
  try {
    fs.writeFileSync(path.join(sessionDir, fileName), lines.join('\n'), 'utf8');
    console.log(`[Cloud-Transfer] 已写入错误清单: ${fileName} (${list.length} 首失败)`);
    return fileName;
  } catch (err) {
    console.warn('[Cloud-Transfer] 写入错误清单失败:', err.message);
    return null;
  }
}

/**
 * 在目录内以「排他创建」方式写入文件，杜绝并发下的同名覆盖 (TOCTOU)。
 * 先尝试原名；若已存在，则依次尝试 `<prefix><原名>`、`<原名> (2)`、`(3)`…
 * 返回 { fileName, prefix, collisionSeq }，collisionSeq > 0 表示发生了重命名。
 */
function writeFileExclusive(dir, baseName, data, trackPrefix = '') {
  const ext = path.extname(baseName);
  const stem = baseName.slice(0, baseName.length - ext.length);

  // 候选名生成器：0 = 原名；1 = 曲目号前缀；2+ = 曲目号前缀 + 编号后缀（避免多盘同曲号退化丢失前缀）
  const candidates = function* () {
    yield { name: baseName, prefix: '' };
    if (trackPrefix) yield { name: `${trackPrefix}${baseName}`, prefix: trackPrefix };
    for (let n = 2; n <= 999; n++) {
      yield { name: `${trackPrefix}${stem} (${n})${ext}`, prefix: trackPrefix };
    }
  };

  let seq = 0;
  for (const cand of candidates()) {
    seq++;
    const full = path.join(dir, cand.name);
    try {
      // 'wx' = 排他创建，文件已存在则抛 EEXIST，且检查与创建是原子的
      const fd = fs.openSync(full, 'wx');
      try {
        fs.writeFileSync(fd, data);
      } finally {
        fs.closeSync(fd);
      }
      return { fileName: cand.name, prefix: cand.prefix, collisionSeq: seq - 1 };
    } catch (err) {
      if (err.code === 'EEXIST') continue;
      throw err;
    }
  }
  throw new Error(`无法为 ${baseName} 分配唯一文件名（同名过多）`);
}

/* ==================== TTML 纯净 LRC 转换 ==================== */

function parseTimeToSeconds(timeStr) {
  if (!timeStr) return 0;
  const str = timeStr.trim().replace(/s$/i, '');
  if (str.includes(':')) {
    const parts = str.split(':');
    if (parts.length === 3) {
      const [h, m, s] = parts;
      return parseFloat(h) * 3600 + parseFloat(m) * 60 + parseFloat(s);
    } else if (parts.length === 2) {
      const [m, s] = parts;
      return parseFloat(m) * 60 + parseFloat(s);
    }
  }
  return parseFloat(str) || 0;
}

function formatLrcTimestamp(seconds) {
  const safeSec = Math.max(0, seconds);
  const minutes = Math.floor(safeSec / 60);
  const remainingSec = safeSec % 60;
  const mStr = String(minutes).padStart(2, '0');
  const sStr = remainingSec.toFixed(2).padStart(5, '0');
  return `[${mStr}:${sStr}]`;
}

function unescapeXml(str) {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'");
}

/**
 * Apple 的日文歌词正文里混入了康熙部首码位（U+2E80–U+2FFF）：「⼆⼈」实为「二人」、「⾔」实为「言」。
 * 这些不是正常汉字，多数播放器会渲染成方块，NFKC 归一化后等价还原。
 * 只处理：康熙部首 (2E80–2FFF) / 兼容汉字 (F900–FAFF) / 全角 ASCII (FF01–FF5E) / 半全角片假名 (FF61–FF9F)。
 * ⚠️ 不可整段处理 U+FF00–FFEF：其中 U+FFA0–FFDC 是半角谚文，NFKC 会拆成组合字母，正文出现就会乱码。
 */
function normalizeLyricGlyphs(str) {
  if (!str) return str;
  return str.replace(/[\u2E80-\u2FFF\uF900-\uFAFF\uFF01-\uFF5E\uFF61-\uFF9F]/g, (ch) => ch.normalize('NFKC'));
}

/* ==================== 注音（罗马音 / 假名）==================== */

/**
 * 罗马音 → 平假名（用于「注音」开关的假名模式；Apple 只提供罗马音，假名由这里反推）
 *
 * ⚠️ 本函数在 `cloud-service.mjs` 与 `src/ui/views/local-download.mjs` 各有一份**完全相同**的副本
 *    （浏览器端不能 import 服务端文件，只能复制）。**改一边必须同步改另一边**，
 *    两份分叉会导致 TG 与网页端对同一首歌产出不同的假名。
 *
 * 转换策略：
 *  1. 三字母（拗音 / shi chi tsu she che je fa fi fe fo）→ 两字母 → 单位元音，逐级回退
 *  2. n 后接元音或 y 时读「ん」（shinjuku → しんじゅく），否则 n 后接辅音仍为「ん」
 *  3. 促音（kko → っこ）：同辅音双写，排除 n（nn 表示拨音）
 *  4. **无法完整识别的词整词回退为原始罗马音**，绝不产出「wひ」「jえt」这类半成品
 */
function romanToHiragana(roman) {
  if (!roman) return '';
  // 三字母优先于两字母（否则 sh/ny/j 等前缀会抢占）
  const TRIPLE = {
    kya: 'きゃ', kyu: 'きゅ', kyo: 'きょ', gya: 'ぎゃ', gyu: 'ぎゅ', gyo: 'ぎょ',
    sha: 'しゃ', shu: 'しゅ', sho: 'しょ', sya: 'しゃ', syu: 'しゅ', syo: 'しょ',
    ja: 'じゃ', ju: 'じゅ', jo: 'じょ', jya: 'じゃ', jyu: 'じゅ', jyo: 'じょ',
    cha: 'ちゃ', chu: 'ちゅ', cho: 'ちょ', tya: 'ちゃ', tyu: 'ちゅ', tyo: 'ちょ',
    nya: 'にゃ', nyu: 'にゅ', nyo: 'にょ', hya: 'ひゃ', hyu: 'ひゅ', hyo: 'ひょ',
    bya: 'びゃ', byu: 'びゅ', byo: 'びょ', pya: 'ぴゃ', pyu: 'ぴゅ', pyo: 'ぴょ',
    mya: 'みゃ', myu: 'みゅ', myo: 'みょ', rya: 'りゃ', ryu: 'りゅ', ryo: 'りょ',
    dya: 'ぢゃ', dyu: 'ぢゅ', dyo: 'ぢょ',
    // n + 拗音 / n + j（shinjuku → しんじゅく），必须早于两字母 nj / ja
    nja: 'んじゃ', nju: 'んじゅ', njo: 'んじょ',
    nji: 'んじ', nje: 'んじぇ',
    // nn 表拨音而非促音
    nna: 'んな', nni: 'んに', nnu: 'んぬ', nne: 'んね', nno: 'んの',
    // 三字母基本音节（否则会先撞上两字母的 sh/ch/ts 前缀而落空）
    shi: 'し', chi: 'ち', tsu: 'つ', she: 'しぇ', che: 'ちぇ', je: 'じぇ',
    fa: 'ふぁ', fi: 'ふぃ', fe: 'ふぇ', fo: 'ふぉ',
    dhi: 'でぃ', dhu: 'でゅ',
  };
  const PAIR = {
    ka: 'か', ki: 'き', ku: 'く', ke: 'け', ko: 'こ', ga: 'が', gi: 'ぎ', gu: 'ぐ', ge: 'げ', go: 'ご',
    sa: 'さ', si: 'し', su: 'す', se: 'せ', so: 'そ', za: 'ざ', zi: 'じ', ji: 'じ', zu: 'ず', ze: 'ぜ', zo: 'ぞ',
    ta: 'た', ti: 'ち', tu: 'つ', te: 'て', to: 'と', da: 'だ', di: 'ぢ', du: 'づ', de: 'で', do: 'ど',
    na: 'な', ni: 'に', nu: 'ぬ', ne: 'ね', no: 'の', ha: 'は', hi: 'ひ', hu: 'ふ', fu: 'ふ', he: 'へ', ho: 'ほ',
    ba: 'ば', bi: 'び', bu: 'ぶ', be: 'べ', bo: 'ぼ', pa: 'ぱ', pi: 'ぴ', pu: 'ぷ', pe: 'ぺ', po: 'ぽ',
    ma: 'ま', mi: 'み', mu: 'む', me: 'め', mo: 'も', ya: 'や', yu: 'ゆ', yo: 'よ',
    ra: 'ら', ri: 'り', ru: 'る', re: 'れ', ro: 'ろ', wa: 'わ', wo: 'を',
    va: 'ゔぁ', vi: 'ゔぃ', vu: 'ゔ', ve: 'ゔぇ', vo: 'ゔぉ',
    wi: 'うぃ', we: 'うぇ',
    // 外来语两字母写法（fe 等三字母表同名项在此也需保留，否则 fensu → ふえんす）
    fa: 'ふぁ', fi: 'ふぃ', fe: 'ふぇ', fo: 'ふぉ',
  };
  const SINGLE = { a: 'あ', i: 'い', u: 'う', e: 'え', o: 'お', n: 'ん' };
  // 单个辅音字母（法语词 fensu、德语词 等罗马音里偶尔出现的非日语音节）的近似转写，
  // 保证假名模式下**不残留拉丁字母**
  const LONE = {
    k: 'く', g: 'ぐ', s: 'す', z: 'ず', j: 'じ', t: 'と', d: 'ど',
    h: 'ふ', f: 'ふ', b: 'ぶ', p: 'ぷ', m: 'む', y: 'い', r: 'る', w: 'う',
    c: 'く', v: 'ゔ', l: 'る', q: 'く', x: 'く',
  };
  const isVowel = (c) => 'aiueo'.includes(c);
  const isConsonant = (c) => c >= 'a' && c <= 'z' && !isVowel(c) && c !== 'n';

  /** 转换单个纯字母片段；返回 { text, complete }。complete=false 表示有字母没转成假名 */
  const convertChunk = (s) => {
    const out = [];
    let i = 0;
    let complete = true;
    while (i < s.length) {
      const ch = s[i];
      // 促音：同辅音双写（kko → っこ），n 双写表示拨音不算促音
      if (ch !== 'n' && isConsonant(ch) && s[i + 1] === ch) {
        out.push('っ');
        i += 1;
        continue;
      }
      // n 结尾，或 n 后接辅音（非 y/j）→ ん；n + y/j 能构成拗音时才合并（konya → こにゃ、shinjuku → しんじゅく）
      if (ch === 'n') {
        const next = s[i + 1];
        const mergesWithN = (next === 'y' || next === 'j') && TRIPLE[s.slice(i, i + 3)];
        if (next === undefined || (next !== 'y' && next !== 'j' && !isVowel(next)) || ((next === 'y' || next === 'j') && !mergesWithN)) {
          out.push('ん');
          i += 1;
          continue;
        }
      }
      const tri = s.slice(i, i + 3);
      if (TRIPLE[tri]) { out.push(TRIPLE[tri]); i += 3; continue; }
      const pair = s.slice(i, i + 2);
      if (PAIR[pair]) { out.push(PAIR[pair]); i += 2; continue; }
      if (SINGLE[ch]) { out.push(SINGLE[ch]); i += 1; continue; }
      // 兜底：单字母近似，不让拉丁字母漏进假名行
      complete = false;
      out.push(LONE[ch] || ch);
      i += 1;
    }
    return { text: out.join(''), complete };
  };

  // 按拉丁字母段切分，空格 / 标点 / 数字原样保留。
  // 转换失败的字母按单字母近似兜底（fensu → ふぇんす），保证假名行不残留拉丁字母。
  return String(roman)
    .split(/([a-z]+)/i)
    .map((part) => (/[a-z]/i.test(part) ? convertChunk(part.toLowerCase()).text : part))
    .join('')
    .replace(/ー+/g, 'ー');
}

/** 从 TTML 的 <transliterations> 里按 itunes:key 提取罗马音行（逐词 span 拼成整行） */
function extractTransliterationMap(ttmlContent) {
  const blockMatch = ttmlContent.match(/<transliterations\b[^>]*>([\s\S]*?)<\/transliterations>/i);
  if (!blockMatch) return null;
  // 优先 ja-Latn（日语罗马音）；英文歌若有其他音译则不采用，避免给英文歌乱注音
  const latinMatch = blockMatch[1].match(/<transliteration\b[^>]*xml:lang=["']ja-Latn["'][^>]*>([\s\S]*?)<\/transliteration>/i);
  if (!latinMatch) return null;
  const map = {};
  const textRegex = /<text\b[^>]*for=["']([^"']+)["'][^>]*>([\s\S]*?)<\/text>/gi;
  let m;
  while ((m = textRegex.exec(latinMatch[1])) !== null) {
    const body = unescapeXml(m[2].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
    if (m[1] && body) map[m[1]] = body;
  }
  return Object.keys(map).length ? map : null;
}

/**
 * 注音 LRC：在每个原文行下方插入同时间戳的注音行。
 * mode = 'roman'（罗马音，Apple 原样）| 'kana'（平假名，由罗马音反推）
 * 每行输出顺序固定为「原文 / 注音 / 译文」，保证不同歌之间排版一致可预期。
 */
function annotateLyricLines(ttmlContent, baseLines, mode = 'roman') {
  if (!ttmlContent || !Array.isArray(baseLines) || !baseLines.length) return null;
  const transMap = extractTransliterationMap(ttmlContent);
  if (!transMap) return null;
  const out = [];
  let injected = 0;
  for (const line of baseLines) {
    const prefix = line.time ? `${line.time} ` : '';
    out.push(`${prefix}${line.text}`);
    // ⚠️ 只有带 itunes:key 的行才能对齐罗马音。纯文本降级路径的 key 为 ''，
    //    此处若不加判断会命中 transMap[''] 的残留值，把同一句注音重复灌进每一行。
    const roman = line.key ? transMap[line.key] : '';
    if (roman) {
      const plainBody = String(line.text || '').replace(/\s+/g, '').toLowerCase();
      let note = '';
      if (roman.replace(/\s+/g, '').toLowerCase() !== plainBody) {
        note = mode === 'kana' ? romanToHiragana(roman) : roman;
      }
      if (note) {
        out.push(`${prefix}${note}`);
        injected += 1;
      }
    }
    if (line.translation) out.push(`${prefix}${line.translation}`);
  }
  return injected ? out : null;
}

function parseLyrics(ttmlContent) {
  if (!ttmlContent || typeof ttmlContent !== 'string' || !ttmlContent.trim()) {
    return { hasLyrics: false, isDynamic: false, lrc: '', plain: '', ttml: '' };
  }
  ttmlContent = normalizeLyricGlyphs(ttmlContent);

  let cleaned = ttmlContent;
  // 1. 剥离所有翻译块与注音标签
  cleaned = cleaned.replace(/<div[^>]*type=["']translation["'][^>]*>[\s\S]*?<\/div>/gi, '');
  cleaned = cleaned.replace(/<span[^>]*ttm:role=["']x-translation["'][^>]*>[\s\S]*?<\/span>/gi, '');
  cleaned = cleaned.replace(/<span[^>]*ttm:role=["']x-roman["'][^>]*>[\s\S]*?<\/span>/gi, '');
  cleaned = cleaned.replace(/<span[^>]*type=["']pronunciation["'][^>]*>[\s\S]*?<\/span>/gi, '');
  cleaned = cleaned.replace(/<span[^>]*\bpronunciation=["']([^"']*)["'][^>]*>([\s\S]*?)<\/span>/gi, (match, pron, innerText) => {
    const rawText = innerText.replace(/<[^>]+>/g, '').trim();
    if (!rawText) return '';
    if (rawText.toLowerCase() === pron.trim().toLowerCase() || (/^[a-zA-Z\s'-]+$/.test(rawText) && pron)) return '';
    return innerText;
  });

  // 2. 匹配所有 <p> 标签（无论是否有 begin 属性）
  const pRegex = /<p([^>]*)>([\s\S]*?)<\/p>/gi;
  const timedLines = [];
  const plainLines = [];
  const structLines = [];
  let match;

  while ((match = pRegex.exec(cleaned)) !== null) {
    const pAttrs = match[1] || '';
    let body = match[2].replace(/<[^>]+>/g, '');
    body = unescapeXml(body).trim();
    if (!body) continue;

    plainLines.push(body);

    const beginMatch = pAttrs.match(/\bbegin=["']([^"']+)["']/i);
    const keyMatch = pAttrs.match(/\bitunes:key=["']([^"']+)["']/i);
    if (beginMatch) {
      const seconds = parseTimeToSeconds(beginMatch[1]);
      const ts = formatLrcTimestamp(seconds);
      timedLines.push(`${ts} ${body}`);
      structLines.push({ key: keyMatch ? keyMatch[1] : '', time: ts, text: body, translation: '' });
    }
  }

  if (plainLines.length === 0) {
    return { hasLyrics: false, isDynamic: false, lrc: '', plain: '', ttml: '' };
  }

  const isDynamic = timedLines.length > 0;
  // 若有动态时间轴，LRC 为带时间戳的格式；若无动态时间轴，自动降级为纯文本行
  const lrc = isDynamic ? timedLines.join('\n') : plainLines.join('\n');
  const plain = plainLines.join('\n');

  return {
    hasLyrics: true,
    isDynamic,
    lrc,
    plain,
    ttml: ttmlContent,
    lines: structLines
  };
}

/* ==================== 官方翻译 → 双语 LRC ==================== */

// Apple 的译文块按 <span> 逐词切分，词与词之间留有真实的空格文本节点。英文里这些空格有意义，
// 中文里却是噪音：「徘徊过 多少 橱窗 住 过 多少 旅 馆」正确写法是「徘徊过多少橱窗住过多少旅馆」。
// 只删除「两侧都是全角 CJK」的空格，中英混排（如「love 你」）与纯英文均原样保留。
const CJK_RE = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/;
function collapseCjkSpaces(str) {
  const trimmed = String(str || '').replace(/\s+/g, ' ').trim();
  if (!trimmed) return '';
  let out = '';
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === ' ') {
      const prev = out.slice(-1);
      const next = trimmed[i + 1] || '';
      if (prev && next && CJK_RE.test(prev) && CJK_RE.test(next)) continue;
    }
    out += ch;
  }
  return out;
}

// TTML 的 <translations><translation xml:lang="zh-Hans"><text for="L1">译文</text>...
// 通过 itunes:key 与原文 <p> 一一对齐。译文可含 <span ttm:role="x-bg">(和声)</span> 背景和声，剥离生成干净中文。
function buildBilingualLrc(ttmlContent, targetLang = 'zh-Hans-CN') {
  if (!ttmlContent || typeof ttmlContent !== 'string' || !ttmlContent.trim()) {
    return { hasLyrics: false, isDynamic: false, lrc: '', plain: '', ttml: '' };
  }
  ttmlContent = normalizeLyricGlyphs(ttmlContent);

  // 旧逻辑只要原文语种以 `zh` 开头就整首跳过翻译，但粤语/台语歌词的 xml:lang 是 zh-Hant，
  // 此时 Apple 返回的译文块正是用户勾选「翻译」时要的繁→简对照（type="replacement"）。
  // 结果粤语歌开翻译后仍拿到纯繁体，看起来像「翻译失效」。
  // 现在只在原文语种与目标语种完全一致（zh-Hant→zh-Hant、en→en）时才跳过，
  // 其余情形（zh-Hant→zh-Hans、en→zh-Hans…）一律按翻译块处理。
  const rootLang = (ttmlContent.match(/<tt\b[^>]*xml:lang=["']([^"']+)["']/i)?.[1] || '').toLowerCase().replace(/_/g, '-');
  const target = targetLang.toLowerCase().replace(/_/g, '-');
  const script = (lang) => lang.split('-')[1] || '';
  // 原文就是目标语种本身（zh-Hant→zh-Hant、en→en、zh-Hans→zh-Hans-CN）：没有可对照的差异，降级单语
  if (rootLang && rootLang === target) return null;
  // 中文之间只有繁体/简体（script 子标签）不同才值得对照，同写法则跳过
  if (rootLang.startsWith('zh') && target.startsWith('zh') && script(rootLang) === script(target)) return null;
  // 中文原文不翻成外语
  if (rootLang.startsWith('zh') && !target.startsWith('zh')) return null;

  // 1. 提取翻译块：先精确匹配目标语言，再按 base 匹配（同 base 有多种写法时优先与目标同脚本）。
  //    旧逻辑按文档顺序「第一个 base 匹配就锁定」，zh-Hant 排在 zh-Hans 前面时会错误选到繁体。
  let translationBlock = '';
  const translationRegex = /<translation\b[^>]*xml:lang=["']([^"']+)["'][^>]*>([\s\S]*?)<\/translation>/gi;
  const allTranslations = [];
  let tMatch;
  while ((tMatch = translationRegex.exec(ttmlContent)) !== null) {
    const lang = (tMatch[1] || '').toLowerCase().replace(/_/g, '-');
    const auto = /\bautomaticallyCreated=["'](true|1)["']/i.test(tMatch[0]);
    allTranslations.push({ lang, auto, body: tMatch[2] });
  }
  const targetBase = target.split('-')[0];
  const targetScript = script(target);
  const usableTranslations = allTranslations.filter((t) => !t.auto);
  const exactHit = usableTranslations.find((t) => t.lang === target);
  if (exactHit) {
    translationBlock = exactHit.body;
  } else {
    const baseMatches = usableTranslations.filter((t) => t.lang.split('-')[0] === targetBase);
    // 同 base 的 zh-Hant / zh-Hans：只选与目标脚本一致的那份，找不到才退回第一份
    const chosen = baseMatches.find((t) => script(t.lang) === targetScript) || baseMatches[0];
    if (chosen) translationBlock = chosen.body;
  }
  if (!translationBlock) {
    // 退回首个非自动翻译
    const fallback = usableTranslations[0] || allTranslations[0];
    translationBlock = fallback ? fallback.body : '';
  }
  if (!translationBlock) {
    // 无翻译：返回原文的单语解析结果（优雅降级）
    return null;
  }

  // 2. 建立 for=KEY -> 译文文本 映射（剥离背景和声 span，仅保留正文）
  const transMap = {};
  const textRegex = /<text\b[^>]*for=["']([^"']+)["'][^>]*>([\s\S]*?)<\/text>/gi;
  let textMatch;
  while ((textMatch = textRegex.exec(translationBlock)) !== null) {
    const key = textMatch[1];
    const raw = textMatch[2]
      .replace(/<span[^>]*ttm:role=["']x-bg["'][^>]*>[\s\S]*?<\/span>/gi, '') // 剥离背景和声
      .replace(/<[^>]+>/g, '');
    const text = collapseCjkSpaces(unescapeXml(raw));
    if (key && text) transMap[key] = text;
  }

  // 3. 遍历原文 <p begin itunes:key>，按时间戳生成 原文 + 译文 双行
  const pRegex = /<p([^>]*)>([\s\S]*?)<\/p>/gi;
  const lrcLines = [];
  const structLines = [];
  let pMatch;
  while ((pMatch = pRegex.exec(ttmlContent)) !== null) {
    const pAttrs = pMatch[1] || '';
    const body = unescapeXml(pMatch[2].replace(/<[^>]+>/g, '')).trim();
    if (!body) continue;
    const beginMatch = pAttrs.match(/\bbegin=["']([^"']+)["']/i);
    const keyMatch = pAttrs.match(/\bitunes:key=["']([^"']+)["']/i);
    if (!beginMatch) continue;
    const seconds = parseTimeToSeconds(beginMatch[1]);
    const ts = formatLrcTimestamp(seconds);
    const key = keyMatch ? keyMatch[1] : '';
    const translation = key && transMap[key] ? transMap[key] : '';
    lrcLines.push(`${ts} ${body}`);
    if (translation) {
      lrcLines.push(`${ts} ${translation}`);
    }
    structLines.push({ key, time: ts, text: body, translation });
  }

  if (lrcLines.length === 0) {
    return null;
  }
  // plain 语义与 parseLyrics 保持一致：**去时间戳的纯文本行**（原文+译文，不含注音）。
  // 之前误用 lrcLines.join('\n')（带时间戳的整段 LRC），会让调用方把时间戳当正文重复处理。
  const plainLines = [];
  for (const l of structLines) {
    if (l.text) plainLines.push(l.text);
    if (l.translation) plainLines.push(l.translation);
  }
  return {
    hasLyrics: true,
    isDynamic: true,
    lrc: lrcLines.join('\n'),
    plain: plainLines.join('\n'),
    ttml: ttmlContent,
    lines: structLines
  };
}

/* ==================== 原生 MP4 标签注入 ==================== */

const DATA_ATOM_OVERHEAD = 24; // 8-byte atom header + 16-byte data box header

function dataAtomSpec(type, flags, payload) {
  return { type, flags, payload };
}

function createTextAtom(name, text) {
  if (!text) return null;
  return dataAtomSpec(name, 1, new TextEncoder().encode(text));
}

function createTrackAtom(trackNum, totalTracks = 0) {
  const buf = new Uint8Array(8);
  const v = new DataView(buf.buffer);
  v.setUint16(2, Number(trackNum) || 0, false);
  v.setUint16(4, Number(totalTracks) || 0, false);
  return dataAtomSpec('trkn', 0, buf);
}

function createDiscAtom(discNum, totalDiscs = 0) {
  const buf = new Uint8Array(6);
  const v = new DataView(buf.buffer);
  v.setUint16(2, Number(discNum) || 0, false);
  v.setUint16(4, Number(totalDiscs) || 0, false);
  return dataAtomSpec('disk', 0, buf);
}

function createCoverAtom(imageBuf) {
  if (!imageBuf || imageBuf.length < 4) return null;
  const isPng = imageBuf[0] === 0x89 && imageBuf[1] === 0x50 && imageBuf[2] === 0x4e && imageBuf[3] === 0x47;
  const isJpg = imageBuf[0] === 0xff && imageBuf[1] === 0xd8 && imageBuf[2] === 0xff;
  if (!isPng && !isJpg) return null;
  const flag = isPng ? 14 : 13;
  return dataAtomSpec('covr', flag, imageBuf);
}

function writeFourcc(dest, offset, type) {
  for (let i = 0; i < 4; i++) dest[offset + i] = type.charCodeAt(i);
}

function readBoxInfo(bytes, dv, offset, end) {
  if (offset + 8 > end) return null;
  let size = dv.getUint32(offset, false);
  const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
  let hdr = 8;
  if (size === 1) {
    if (offset + 16 > end) return null;
    size = Number(dv.getBigUint64(offset + 8, false));
    hdr = 16;
  } else if (size === 0) {
    size = end - offset;
  }
  if (!Number.isFinite(size) || size < hdr || offset + size > end) return null;
  return { size, type, hdr };
}

function tagMp4(mp4Bytes, tags) {
  const rawDate = tags.date || tags.releaseDate || tags.year;
  const atoms = [
    tags.title && createTextAtom('\xa9nam', tags.title),
    tags.artist && createTextAtom('\xa9ART', tags.artist),
    tags.album && createTextAtom('\xa9alb', tags.album),
    tags.albumArtist && createTextAtom('aART', tags.albumArtist),
    rawDate && createTextAtom('\xa9day', String(rawDate)),
    tags.genre && createTextAtom('\xa9gen', tags.genre),
    tags.composer && createTextAtom('\xa9wrt', tags.composer),
    tags.copyright && createTextAtom('cprt', tags.copyright),
    tags.lyrics && createTextAtom('\xa9lyr', tags.lyrics),
    tags.trackNumber ? createTrackAtom(tags.trackNumber, tags.totalTracks || 0) : null,
    tags.discNumber ? createDiscAtom(tags.discNumber, tags.totalDiscs || 0) : null,
    tags.cover ? createCoverAtom(tags.cover) : null
  ].filter(Boolean);

  if (atoms.length === 0) return mp4Bytes;

  const ilstPayloadLen = atoms.reduce((sum, a) => sum + DATA_ATOM_OVERHEAD + a.payload.length, 0);
  const ilstSize = 8 + ilstPayloadLen;

  const dv = new DataView(mp4Bytes.buffer, mp4Bytes.byteOffset, mp4Bytes.byteLength);
  let moovOffset = -1;
  let moovSize = 0;
  let moovHdr = 8;
  let mdatOffset = -1;
  let offset = 0;
  while (offset + 8 <= mp4Bytes.length) {
    const info = readBoxInfo(mp4Bytes, dv, offset, mp4Bytes.length);
    if (!info) break;
    if (info.type === 'moov') {
      moovOffset = offset;
      moovSize = info.size;
      moovHdr = info.hdr;
      if (mdatOffset !== -1) break;
    }
    if (info.type === 'mdat') {
      mdatOffset = offset;
      if (moovOffset !== -1) break;
    }
    offset += info.size;
  }
  if (moovOffset === -1) return mp4Bytes;

  const moovBytes = mp4Bytes.subarray(moovOffset, moovOffset + moovSize);
  let udtaOffset = -1;
  let udtaSize = 0;
  let uOffset = moovHdr;
  const mdv = new DataView(moovBytes.buffer, moovBytes.byteOffset, moovBytes.byteLength);
  while (uOffset + 8 <= moovBytes.length) {
    const info = readBoxInfo(moovBytes, mdv, uOffset, moovBytes.length);
    if (!info) break;
    if (info.type === 'udta') {
      udtaOffset = uOffset;
      udtaSize = info.size;
      break;
    }
    uOffset += info.size;
  }

  // 标准 iTunes Metadata Handler (33 字节，所有播放器与系统属性读取器均强制要求)
  const hdlrBox = new Uint8Array([
    0x00, 0x00, 0x00, 0x21, // size: 33
    0x68, 0x64, 0x6c, 0x72, // 'hdlr'
    0x00, 0x00, 0x00, 0x00, // version & flags
    0x00, 0x00, 0x00, 0x00, // predefined
    0x6d, 0x64, 0x69, 0x72, // handler type: 'mdir'
    0x61, 0x70, 0x70, 0x6c, // handler subtype: 'appl'
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, // reserved
    0x00                     // name
  ]);

  const metaSize = 12 + hdlrBox.length + ilstSize;
  const udtaTotal = 8 + metaSize;
  const newMoovSize = (udtaOffset === -1 ? moovSize : moovSize - udtaSize) + udtaTotal;
  const finalMp4 = new Uint8Array(mp4Bytes.length - moovSize + newMoovSize);

  finalMp4.set(mp4Bytes.subarray(0, moovOffset), 0);
  const moovBeforeLen = udtaOffset === -1 ? moovSize : udtaOffset;
  finalMp4.set(mp4Bytes.subarray(moovOffset, moovOffset + moovBeforeLen), moovOffset);

  // 直接写入最终缓冲区，仅保留封面/字段的一份载荷，避免多层 Uint8Array 复制造成峰值内存膨胀
  const fdvOut = new DataView(finalMp4.buffer, finalMp4.byteOffset, finalMp4.byteLength);
  fdvOut.setUint32(moovOffset, newMoovSize, false);
  const udtaAt = moovOffset + moovBeforeLen;
  fdvOut.setUint32(udtaAt, udtaTotal, false);
  writeFourcc(finalMp4, udtaAt + 4, 'udta');

  const metaAt = udtaAt + 8;
  fdvOut.setUint32(metaAt, metaSize, false);
  writeFourcc(finalMp4, metaAt + 4, 'meta');
  finalMp4.set(hdlrBox, metaAt + 12);

  const ilstAt = metaAt + 12 + hdlrBox.length;
  fdvOut.setUint32(ilstAt, ilstSize, false);
  writeFourcc(finalMp4, ilstAt + 4, 'ilst');
  let p = ilstAt + 8;
  for (const a of atoms) {
    const atomSize = DATA_ATOM_OVERHEAD + a.payload.length;
    fdvOut.setUint32(p, atomSize, false);
    writeFourcc(finalMp4, p + 4, a.type);
    fdvOut.setUint32(p + 8, 16 + a.payload.length, false);
    writeFourcc(finalMp4, p + 12, 'data');
    fdvOut.setUint32(p + 16, a.flags, false);
    fdvOut.setUint32(p + 20, 0, false);
    finalMp4.set(a.payload, p + 24);
    p += atomSize;
  }

  if (udtaOffset !== -1 && udtaOffset + udtaSize < moovSize) {
    finalMp4.set(mp4Bytes.subarray(moovOffset + udtaOffset + udtaSize, moovOffset + moovSize), p);
  }
  finalMp4.set(mp4Bytes.subarray(moovOffset + moovSize), moovOffset + newMoovSize);

  // ⚠️ moov 增大（注入 udta/meta/ilst）后，若 mdat 位于 moov 之后，整个 mdat 的
  // 文件偏移会后移 delta 字节；stco/co64 记录的是绝对文件偏移，必须同步 +delta，
  // 否则播放器/ffmpeg 按旧偏移读到错误字节流（典型症状：开头能放、随即卡死/杂音）。
  // 普通 HLS fMP4 路径 stbl 为空不受影响；cenc-tool 输出的 progressive MP4 必须有此修补。
  const moovDelta = newMoovSize - moovSize;
  if (moovDelta !== 0 && mdatOffset > moovOffset) {
    const fdv = new DataView(finalMp4.buffer, finalMp4.byteOffset, finalMp4.byteLength);
    const patchStco = (q, end) => {
      while (q + 8 <= end) {
        const info = readBoxInfo(finalMp4, fdv, q, end);
        if (!info) break;
        if (info.type === 'stco' || info.type === 'co64') {
          const entryCount = fdv.getUint32(q + info.hdr + 4, false);
          const entrySize = info.type === 'co64' ? 8 : 4;
          const base = q + info.hdr + 8;
          for (let i = 0; i < entryCount && base + (i + 1) * entrySize <= q + info.size; i++) {
            const at = base + i * entrySize;
            if (entrySize === 4) {
              fdv.setUint32(at, fdv.getUint32(at, false) + moovDelta, false);
            } else {
              fdv.setBigUint64(at, fdv.getBigUint64(at, false) + BigInt(moovDelta), false);
            }
          }
        }
        q += info.size;
      }
    };
    // 递归遍历 moov 子树，修补所有 stbl 下的 stco/co64
    const walk = (q, end) => {
      while (q + 8 <= end) {
        const info = readBoxInfo(finalMp4, fdv, q, end);
        if (!info) break;
        if (info.type === 'stbl') patchStco(q + info.hdr, q + info.size);
        else if (info.type === 'moov' || info.type === 'trak' || info.type === 'mdia' || info.type === 'minf') walk(q + info.hdr, q + info.size);
        q += info.size;
      }
    };
    walk(moovOffset + moovHdr, moovOffset + newMoovSize);
  }

  return finalMp4;
}

/* ==================== Dolby Atmos (dec3 / JOC) 保持 ==================== */
/**
 * 遍历 MP4 的 box 树，回调每个 box：`cb(kind, start, size)` 返回 true 时停止。
 * 只下降到轨道容器层级，样本条目（`stsd` 的 entry）单独处理——它不是普通容器。
 */
function walkMp4Boxes(buf, start, end, cb, parentKind = '') {
  let p = start;
  while (p + 8 <= end) {
    let size = buf.readUInt32BE(p);
    const kind = buf.toString('latin1', p + 4, p + 8);
    let hdr = 8;
    if (size === 1) {
      if (p + 16 > end) return false;
      size = Number(buf.readBigUInt64BE(p + 8));
      hdr = 16;
    } else if (size === 0) {
      size = end - p;
    }
    if (size < hdr || p + size > end) return false;
    if (cb(kind, p, size, parentKind, hdr)) return true;
    if (['moov', 'trak', 'mdia', 'minf', 'stbl', 'udta', 'edts', 'dinf'].includes(kind)) {
      if (walkMp4Boxes(buf, p + hdr, p + size, cb, kind)) return true;
    }
    p += size;
  }
  return false;
}

/**
 * 取 `stsd` 里第一个音频样本条目的 `dec3`（EC3SpecificBox）原始字节。
 * Atmos 的 JOC 标志（`flag_ec3_extension_type_a` / `complexity_index_type_a`，
 * Apple 写的是 `0x01 0x10`）是挂在 `dec3` 尾部的**保留字节**，没有它播放器只会当普通 E-AC-3。
 */
function extractDec3Box(buf) {
  let found = null;
  walkMp4Boxes(buf, 0, buf.length, (kind, p, size, parent, hdr) => {
    if (kind !== 'stsd' || parent !== 'stbl') return false;
    // stsd: fullbox(4) + entry_count(4)，之后是样本条目
    let q = p + hdr + 8;
    while (q + 8 <= p + size) {
      const esize = buf.readUInt32BE(q);
      if (esize < 8 || q + esize > p + size) break;
      // 音频样本条目固定 28B 字段（视频是 78B，这里只关心音频）
      let r = q + 8 + 28;
      while (r + 8 <= q + esize) {
        const csize = buf.readUInt32BE(r);
        const ckind = buf.toString('latin1', r + 4, r + 8);
        if (csize < 8 || r + csize > q + esize) break;
        if (ckind === 'dec3') {
          found = buf.subarray(r + 8, r + csize); // 只取负载（不含 8B header）
          return true;
        }
        r += csize;
      }
      q += esize;
    }
    return false;
  });
  return found;
}

/**
 * `dec3` 的尾部保留字节里，前 1 字节 `flag_ec3_extension_type_a` 为 1 时
 * 紧跟 1 字节 `complexity_index_type_a`；都没有则是普通 E-AC-3。
 */
function dec3JocTail(dec3) {
  if (!dec3 || dec3.length < 5) return null;
  const numIndSub = dec3[0] & 0x07;
  // 每个独立子流：3B；num_dep_sub>0 时再多 1B chan_loc
  let p = 1;
  for (let i = 0; i <= numIndSub; i++) {
    if (p + 3 > dec3.length) return null;
    const numDepSub = (dec3[p + 2] >> 1) & 0x0f;
    p += numDepSub > 0 ? 4 : 3;
  }
  if (p >= dec3.length) return null;
  const flag = dec3[p];
  const need = flag !== 0 ? 2 : 1;
  if (p + need > dec3.length) return null;
  return Buffer.from(dec3.subarray(p, p + need));
}

/**
 * ffmpeg 重封装 E-AC-3 时只按 ETSI TS 102 366 的固定 4 个子流字段写 `dec3`，
 * **会丢掉尾部 JOC 扩展字节**——产物被识别成普通 E-AC-3，Dolby Atmos 全部消失。
 * 这里把 `dst` 里的 `dec3` 负载替换为 `src` 的原始负载，并修正外层 box 尺寸。
 * 仅当目标缺少尾部字节时才改写，已是完整结构则原样返回。
 */
function restoreAtmosDec3(dst, srcDec3) {
  const tail = dec3JocTail(srcDec3);
  if (!tail) return dst; // 源本身没有 Atmos 标志，无需处理
  // 音频样本条目 4CC（`dec3` 的父级），决定下降 28B 音频字段后才是子 box
  const sampleEntryKinds = new Set(['ec-3', 'ac-3', 'mp4a', 'alac', 'samr', 'sawb', 'lpcm']);

  let patch = null;
  const find = (buf) => {
    let hit = null;
    walkMp4Boxes(buf, 0, buf.length, (kind, p, size, parent, hdr) => {
      if (kind !== 'stsd' || parent !== 'stbl') return false;
      let q = p + hdr + 8;
      while (q + 8 <= p + size) {
        const esize = buf.readUInt32BE(q);
        if (esize < 8 || q + esize > p + size) break;
        let r = q + 8 + 28;
        while (r + 8 <= q + esize) {
          const csize = buf.readUInt32BE(r);
          const ckind = buf.toString('latin1', r + 4, r + 8);
          if (csize < 8 || r + csize > q + esize) break;
          if (ckind === 'dec3') {
            hit = { start: r, size: csize, payload: buf.subarray(r + 8, r + csize) };
            return true;
          }
          r += csize;
        }
        q += esize;
      }
      return false;
    });
    return hit;
  };

  patch = find(dst);
  if (!patch) return dst;
  // 目标已带尾部扩展（含相同尾字节）→ 不动
  if (patch.payload.length >= srcDec3.length && dec3JocTail(patch.payload)) {
    const curTail = dec3JocTail(patch.payload);
    if (curTail && Buffer.compare(curTail, tail) === 0) return dst;
  }

  const delta = srcDec3.length - patch.payload.length;
  if (delta === 0) {
    srcDec3.copy(dst, patch.start + 8);
    return dst;
  }

  // 尺寸变化：先把 dec3 及所有祖先 box 的 size 字段改好，再拼接新缓冲
  // 祖先链必须包含样本条目本身（`dec3` 的父级是 `ec-3`，不是 `stsd`），
  // 因此这里复用与 walkMp4Boxes 完全一致的下降规则。
  const sizeFields = [];
  const collectAncestors = (targetStart) => {
    const walk = (start, end) => {
      let p = start;
      while (p + 8 <= end) {
        let size = dst.readUInt32BE(p);
        const kind = dst.toString('latin1', p + 4, p + 8);
        let hdr = 8;
        if (size === 1) {
          size = Number(dst.readBigUInt64BE(p + 8));
          hdr = 16;
        } else if (size === 0) {
          size = end - p;
        }
        if (size < hdr || p + size > end) return false;
        if (targetStart >= p && targetStart < p + size) {
          sizeFields.push(p);
          if (['moov', 'trak', 'mdia', 'minf', 'stbl'].includes(kind)) {
            return walk(p + hdr, p + size);
          }
          if (kind === 'stsd') {
            // stsd 的条目区起点：p+8 hdr +4 version/flags +4 entry_count
            return walk(p + 16, p + size);
          }
          // 样本条目（`ec-3`/`mp4a`…）：固定 28B 音频字段后才是 `dec3` 等子 box
          if (sampleEntryKinds.has(kind)) {
            return walk(p + hdr + 28, p + size);
          }
          return true;
        }
        p += size;
      }
      return false;
    };
    walk(0, dst.length);
  };
  collectAncestors(patch.start);

  const out = Buffer.allocUnsafe(dst.length + delta);
  // dec3 之后的数据整体后移 delta
  dst.copy(out, 0, 0, patch.start + 8);
  srcDec3.copy(out, patch.start + 8);
  dst.copy(out, patch.start + 8 + srcDec3.length, patch.start + 8 + patch.payload.length);
  for (const sf of sizeFields) {
    const cur = out.readUInt32BE(sf);
    if (cur !== 1 && cur !== 0) out.writeUInt32BE(cur + delta, sf);
  }
  // dec3 位于 moov 内，插入字节会把其后 mdat 整体后移 delta，而 stco/co64 记的是
  // mdat 内的绝对偏移 → 必须同步平移，否则所有样本指针错位。
  // 只在「moov 在 mdat 之前」时平移；ffmpeg 的 +faststart 必然是这个布局。
  const shiftChunkOffsets = (buf, minOffset) => {
    const visit = (start, end) => {
      let p = start;
      while (p + 8 <= end) {
        let size = buf.readUInt32BE(p);
        const kind = buf.toString('latin1', p + 4, p + 8);
        let hdr = 8;
        if (size === 1) {
          size = Number(buf.readBigUInt64BE(p + 8));
          hdr = 16;
        } else if (size === 0) {
          size = end - p;
        }
        if (size < hdr || p + size > end) return;
        if (kind === 'stco') {
          const n = buf.readUInt32BE(p + 12);
          for (let i = 0; i < n; i++) {
            const at = p + 16 + i * 4;
            if (at + 4 > p + size) break;
            const v = buf.readUInt32BE(at);
            if (v >= minOffset) buf.writeUInt32BE(v + delta, at);
          }
        } else if (kind === 'co64') {
          const n = buf.readUInt32BE(p + 12);
          for (let i = 0; i < n; i++) {
            const at = p + 16 + i * 8;
            if (at + 8 > p + size) break;
            const v = Number(buf.readBigUInt64BE(at));
            if (v >= minOffset) buf.writeBigUInt64BE(BigInt(v + delta), at);
          }
        }
        if (['moov', 'trak', 'mdia', 'minf', 'stbl'].includes(kind)) visit(p + hdr, p + size);
        p += size;
      }
    };
    visit(0, buf.length);
  };
  // mdat 的负载起点在插入点之后，就是需要平移的阈值
  let mdatPayloadStart = -1;
  (function findMdat(start, end) {
    let p = start;
    while (p + 8 <= end) {
      let size = dst.readUInt32BE(p);
      const kind = dst.toString('latin1', p + 4, p + 8);
      let hdr = 8;
      if (size === 1) { size = Number(dst.readBigUInt64BE(p + 8)); hdr = 16; }
      if (kind === 'mdat') { mdatPayloadStart = p + hdr; return; }
      if (size < hdr) return;
      p += size;
    }
  })(0, dst.length);
  if (mdatPayloadStart > patch.start) shiftChunkOffsets(out, mdatPayloadStart);
  return out;
}

/**
 * 剥除音频样本条目里的 `btrt`（BitRateBox）。
 *
 * ffmpeg 重封装时总会往样本条目塞一个 20 字节的 `btrt`，使 `stsd` 从 67B（Apple 原生形态）
 * 膨胀到 87B。Android MediaExtractor / 椒盐音乐（Salt Player）等严格实现会因此拒绝该文件。
 * 实测：同一份音频剥掉 `btrt` 后 `stsd` 回到 67B，与能正常播放的参考样本逐字段一致。
 * 剥除后同步修正 `ec-3` 条目及全部祖先 box（`stsd`→`stbl`→`minf`→`mdia`→`trak`→`moov`）
 * 的尺寸，并按 `mdat` 负载起点平移 `stco`/`co64` 绝对偏移。
 */
function stripBitrateBox(input) {
  const dst = Buffer.isBuffer(input)
    ? input
    : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const sampleEntryKinds = new Set(['ec-3', 'ac-3', 'mp4a', 'alac', 'samr', 'sawb', 'lpcm']);
  const readBox = (buf, p, end) => {
    if (p + 8 > end) return null;
    let size = buf.readUInt32BE(p);
    const kind = buf.toString('latin1', p + 4, p + 8);
    let hdr = 8;
    if (size === 1) {
      if (p + 16 > end) return null;
      size = Number(buf.readBigUInt64BE(p + 8));
      hdr = 16;
    } else if (size === 0) {
      size = end - p;
    }
    if (!Number.isFinite(size) || size < hdr || p + size > end) return null;
    return { pos: p, hdr, size, kind };
  };

  // 按顶层 box 边界精确查找 moov（杜绝在 ftyp/free/mdat 内误命中原始字节串）
  let moovBox = null;
  for (let p = 0; p + 8 <= dst.length;) {
    const b = readBox(dst, p, dst.length);
    if (!b) break;
    if (b.kind === 'moov') { moovBox = b; break; }
    p += b.size;
  }
  if (!moovBox) return dst;

  // 在 moov -> trak -> mdia -> minf -> stbl -> stsd -> sampleEntry -> btrt 结构树中精确定位
  let hit = null;
  let hitChain = [];
  const walkForBtrt = (start, end, ancestors) => {
    for (let p = start; p + 8 <= end && hit === null;) {
      const b = readBox(dst, p, end);
      if (!b) break;
      const nextChain = [...ancestors, b];
      if (b.kind === 'btrt') {
        hit = b;
        hitChain = nextChain;
        return;
      }
      if (b.kind === 'moov' || b.kind === 'trak' || b.kind === 'mdia' || b.kind === 'minf' || b.kind === 'stbl') {
        walkForBtrt(b.pos + b.hdr, b.pos + b.size, nextChain);
      } else if (b.kind === 'stsd') {
        walkForBtrt(b.pos + b.hdr + 8, b.pos + b.size, nextChain);
      } else if (sampleEntryKinds.has(b.kind)) {
        walkForBtrt(b.pos + b.hdr + 28, b.pos + b.size, nextChain);
      }
      p += b.size;
    }
  };
  walkForBtrt(moovBox.pos + moovBox.hdr, moovBox.pos + moovBox.size, [moovBox]);
  if (!hit) return dst;

  const btrtPos = hit.pos;
  const btrtSize = hit.size;
  const delta = -btrtSize;

  const out = Buffer.allocUnsafe(dst.length + delta);
  dst.copy(out, 0, 0, btrtPos);
  dst.copy(out, btrtPos, btrtPos + btrtSize, dst.length);
  for (const c of hitChain) {
    // 跳过被删除的 btrt 自身：它的头部位置已被尾部数据覆盖，
    // 再写一次 size 会把搬过来的下一个 box（stts）的 size 字段清零。
    if (c.pos >= btrtPos && c.pos < btrtPos + btrtSize) continue;
    if (c.hdr === 16) out.writeBigUInt64BE(BigInt(c.size + delta), c.pos + 8);
    else out.writeUInt32BE(c.size + delta, c.pos);
  }

  // 按顶层 box 边界查找 mdat：若 mdat 在 btrt 之后，其内所有 stco/co64 绝对偏移同步前移
  let mdatPos = -1;
  let newMoovBox = null;
  for (let p = 0; p + 8 <= out.length;) {
    const b = readBox(out, p, out.length);
    if (!b) break;
    if (b.kind === 'moov') newMoovBox = b;
    if (b.kind === 'mdat' && mdatPos === -1) mdatPos = b.pos;
    p += b.size;
  }
  if (newMoovBox && mdatPos > btrtPos) {
    const shift = (start, end) => {
      for (let p = start; p + 8 <= end;) {
        const b = readBox(out, p, end);
        if (!b) break;
        if (b.kind === 'stco') {
          const n = out.readUInt32BE(b.pos + b.hdr + 4);
          for (let k = 0; k < n && b.pos + b.hdr + 8 + k * 4 + 4 <= b.pos + b.size; k++) {
            const at = b.pos + b.hdr + 8 + k * 4;
            const v = out.readUInt32BE(at);
            if (v >= mdatPos) out.writeUInt32BE(v + delta, at);
          }
        } else if (b.kind === 'co64') {
          const n = out.readUInt32BE(b.pos + b.hdr + 4);
          for (let k = 0; k < n && b.pos + b.hdr + 8 + k * 8 + 8 <= b.pos + b.size; k++) {
            const at = b.pos + b.hdr + 8 + k * 8;
            const v = Number(out.readBigUInt64BE(at));
            if (v >= mdatPos) out.writeBigUInt64BE(BigInt(v + delta), at);
          }
        } else if (b.kind === 'moov' || b.kind === 'trak' || b.kind === 'mdia' || b.kind === 'minf' || b.kind === 'stbl') {
          shift(b.pos + b.hdr, b.pos + b.size);
        }
        p += b.size;
      }
    };
    shift(newMoovBox.pos + newMoovBox.hdr, newMoovBox.pos + newMoovBox.size);
  }
  return out;
}

/**
 * 将 HLS fragmented MP4 (fMP4) 极速解碎片并重封装为标准 Progressive M4A (ftyp M4A, moov faststart, mdat)
 * 采用 ffmpeg -c copy (纯容器重封装，0 编解码，无损音质 100% 保持，耗时仅 ~0.05s)
 * 彻底消除 moof 分片结构，写入完整 stbl 索引与 faststart 头部，
 * 彻底解决 Android ExoPlayer / MediaCodec / 椒盐音乐 等播放器报 "编码错误" (无法识别 moof 分片) 的问题
 * ⚠️ ffmpeg 会丢掉 E-AC-3 的 `dec3` JOC 尾部字节（Atmos 标志），必须用 `restoreAtmosDec3` 补回。
 */
/**
 * 解碎片产物自检。
 *
 * 必需满足：
 *  1. `moov` 存在且顶层没有 `moof`（分片未消除 → Android/椒盐音乐报「编码错误」）
 *  2. 音频轨 `stbl` 五子盒齐全（`stsd`/`stts`/`stsc`/`stsz`/`stco` 或 `co64`）
 *  3. `stsz` 的 sample_count > 0
 *
 * 返回 null 表示通过，否则返回问题描述字符串。
 */
/** 按 ISO BMFF box 结构遍历 [start, end) 范围内的同级 box（不搜索裸字节，避免命中 udta/mdat 内容） */
function listBoxes(b, start, end) {
  const out = [];
  let p = start;
  while (p + 8 <= end) {
    let size = b.readUInt32BE(p);
    const kind = b.toString('latin1', p + 4, p + 8);
    let hdr = 8;
    if (size === 1) {
      if (p + 16 > end) break;
      size = Number(b.readBigUInt64BE(p + 8));
      hdr = 16;
    } else if (size === 0) {
      size = end - p;
    }
    if (size < hdr || p + size > end) break;
    out.push({ kind, pos: p, size, hdr });
    p += size;
  }
  return out;
}

function validateDefragged(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);

  const top = listBoxes(b, 0, b.length);
  const topKinds = top.map((x) => x.kind);

  if (!topKinds.includes('moov')) return '缺少 moov';
  if (topKinds.includes('moof')) return '仍残留 moof 分片';
  if (!topKinds.includes('mdat')) return '缺少 mdat';

  // 通过 box 树定位 stbl：不能用 indexOf('stbl') 裸搜，
  // 前置 udta 标签（歌名/歌词等）里出现 "stbl" 子串时会被误判成 box，导致合法文件被判损坏。
  const moov = top.find((x) => x.kind === 'moov');
  let stbl = null;
  const findStbl = (parent) => {
    for (const box of listBoxes(b, parent.pos + parent.hdr, parent.pos + parent.size)) {
      if (box.kind === 'stbl') { stbl = box; return true; }
      if (box.kind === 'trak' || box.kind === 'mdia' || box.kind === 'minf') {
        if (findStbl(box)) return true;
      }
    }
    return false;
  };
  if (!findStbl(moov)) return '未找到 stbl';

  const stblPos = stbl.pos;
  const stblSize = stbl.size;

  const kids = new Set();
  let sizes = null;
  for (const box of listBoxes(b, stblPos + stbl.hdr, stblPos + stblSize)) {
    kids.add(box.kind);
    if (box.kind === 'stsz') sizes = { pos: box.pos, size: box.size };
  }

  for (const need of ['stsd', 'stts', 'stsc', 'stsz']) {
    if (!kids.has(need)) return `stbl 缺少 ${need}`;
  }
  if (!kids.has('stco') && !kids.has('co64')) return 'stbl 缺少 stco/co64';

  if (sizes) {
    // stsz: 8B 头 + 4B version/flags + 4B sample_size + 4B sample_count
    if (sizes.size >= 20) {
      const count = b.readUInt32BE(sizes.pos + 16);
      if (count === 0) return 'stsz sample_count 为 0';
    }
  }

  return null;
}

async function defragMp4Buffer(inputBuf, codecHint = null) {
  const rnd = Math.random().toString(36).slice(2, 8);
  const tmpIn = `/tmp/am_defrag_in_${Date.now()}_${rnd}.m4a`;
  const tmpOut = `/tmp/am_defrag_out_${Date.now()}_${rnd}.m4a`;
  try {
    await fs.promises.writeFile(tmpIn, inputBuf);
    // ⚠️ 必须显式 `-f mp4`：Ubuntu 打包的 FFmpeg 6.x 里 m4a 扩展名走的是 `ipod` muxer，
    // 而 `ipod` 不带 eac3 tag → "Could not find tag for codec eac3" 直接失败，
    // 整个解碎片会静默回退成未解碎片的 fMP4（椒盐音乐「编码错误」的真正根因）。
    // ⚠️ 必须 `-map 0:a` + `-map 0:v?`：封面是 `udta/meta/ilst/covr` 标签，
    // 但 ffmpeg 的 mov demuxer 会把它同时暴露成一路 mjpeg 视频流。
    // 若只 `-map 0:a`，ffmpeg 丢弃该流的同时会把 `covr` 标签一并剥掉（封面丢失；
    // Android 系播放器取封面正是读 `covr`）。保留该流则 `covr` 完整保留。
    await execFileAsync('ffmpeg', [
      '-y',
      '-v', 'error',
      '-i', tmpIn,
      '-map', '0:a',
      '-map', '0:v?',
      '-c', 'copy',
      '-movflags', '+faststart',
      '-f', 'mp4',
      tmpOut
    ], { timeout: 60000, maxBuffer: 10 * 1024 * 1024 });
    let outBuf = await fs.promises.readFile(tmpOut);
    // ffmpeg 的 E-AC-3 重封装会丢掉 dec3 的 JOC 尾部 → 从原始流补回，保住 Atmos 标志
    if (codecHint) {
      try {
        const srcDec3 = extractDec3Box(codecHint);
        if (srcDec3) {
          const fixed = restoreAtmosDec3(outBuf, srcDec3);
          if (fixed !== outBuf) {
            outBuf = fixed;
            console.log('[Cloud-Transfer] 已补回 dec3 JOC 扩展字节（Dolby Atmos 标志）');
          }
        }
      } catch (e) {
        console.warn('[Cloud-Transfer] 恢复 Atmos dec3 失败 (非致命):', e.message);
      }
    }
    // ffmpeg 会往样本条目塞 `btrt`，使 stsd 从 67B 膨胀到 87B，严格解析器（椒盐音乐）会拒绝
    try {
      const noBtrt = stripBitrateBox(outBuf);
      if (noBtrt !== outBuf) {
        outBuf = noBtrt;
        console.log('[Cloud-Transfer] 已剥除 btrt，stsd 恢复 Apple 原生形态');
      }
    } catch (e) {
      console.warn('[Cloud-Transfer] 剥除 btrt 失败 (非致命):', e.message);
    }
    // 产物自检：必须已消除 moof 分片、且 stbl 五子盒齐全，否则宁可报错也不外发坏文件
    const problem = validateDefragged(outBuf);
    if (problem) {
      throw new Error(`解碎片产物结构异常（${problem}），拒绝交付损坏文件`);
    }
    // 直接返回 Buffer（Node 的 Buffer 本身就是 Uint8Array 子类）：跳过这里再整份拷贝一次，
    // 大专辑并发时能省掉每首一份与音频等长的额外内存占用。调用方只用 writeFileSync 与 .length。
    return outBuf;
  } catch (err) {
    // 绝不静默回退：未解碎片的分片 MP4 在多数播放器上表现为「文件损坏」，
    // 静默交付比直接失败更糟（用户拿到坏文件却以为是资源问题）。
    console.error('[Cloud-Transfer] ffmpeg 解碎片重封装失败:', err.message);
    throw new Error(`音频容器解碎片失败: ${err.message}`);
  } finally {
    try { await fs.promises.unlink(tmpIn); } catch {}
    try { await fs.promises.unlink(tmpOut); } catch {}
  }
}

function sanitizeFilename(name, maxBytes = 120) {
  if (!name) return 'track';
  let cleaned = String(name).replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'track';
  const rawExt = path.extname(cleaned);
  const hasKnownExt = /^\.[A-Za-z0-9]{1,8}$/.test(rawExt);
  const ext = hasKnownExt ? rawExt : '';
  let stemChars = Array.from(hasKnownExt ? cleaned.slice(0, cleaned.length - ext.length) : cleaned);
  const extBytes = Buffer.byteLength(ext, 'utf8');
  const maxStemBytes = Math.max(8, maxBytes - extBytes);
  while (stemChars.length > 0 && Buffer.byteLength(stemChars.join(''), 'utf8') > maxStemBytes) {
    stemChars.pop();
  }
  let stem = stemChars.join('').trim();
  if (!stem || stem === '.' || stem === '..') stem = 'track';
  return `${stem}${ext}`;
}

/* ==================== 文件名模板 ==================== */

/** 默认模板：与历史行为完全一致，不传模板时走这里 */
const DEFAULT_TRACK_TEMPLATE = '{artist} - {title}';
const DEFAULT_ALBUM_TEMPLATE = '{album}';

/**
 * 文件名模板可用变量。
 * 变量名取自用户熟悉的标签体系（类似 wrapper-lite 的 config 参数）。
 */
const TEMPLATE_VARS = ['artist', 'albumartist', 'title', 'album', 'track', 'trackno', 'total', 'disc', 'year', 'genre', 'composer', 'quality'];

/**
 * 按模板生成文件名主干（不含扩展名）。
 * - 未知变量原样保留为 {xxx}，便于用户发现拼写错误
 * - 生成结果仍会经过 sanitizeFilename，杜绝非法字符
 * - 若渲染为空（如模板只含缺失字段），回落到默认模板
 */
function renderNameTemplate(template, meta = {}, quality = '') {
  const tpl = String(template || '').trim() || DEFAULT_TRACK_TEMPLATE;
  const pad = (n, w = 2) => {
    const s = String(n || '').trim();
    return s ? s.padStart(w, '0') : '';
  };
  const discRaw = meta.discNumber || meta.disc || 1;
  const disc = Number(discRaw) > 1 ? pad(discRaw) : '';
  const trackNo = meta.trackNumber || '';
  const total = meta.totalTracks || meta.total || '';

  const map = {
    artist: meta.artist || meta.artistName || '',
    albumartist: meta.albumArtist || meta.albumartist || meta.artist || '',
    title: meta.title || meta.name || '',
    album: meta.album || meta.albumName || '',
    track: pad(trackNo),
    trackno: pad(trackNo),
    total: total ? String(total) : '',
    disc: disc,
    year: (meta.releaseDate || meta.date || meta.year || '').toString().slice(0, 4),
    genre: meta.genre || '',
    composer: meta.composer || '',
    quality: quality || '',
  };

  const out = tpl.replace(/\{(\w+)\}/g, (all, key) => {
    const k = key.toLowerCase();
    if (!(k in map)) return all;          // 未知变量：原样保留，方便排错
    return map[k] || '';                   // 已知但值为空：留空
  });

  // 清理模板残留：连续的「 - 」「_  」等分隔符空位
  let cleaned = out
    .replace(/\[\s*\]/g, '')                 // 空方括号
    .replace(/\(\s*\)/g, '')                 // 空圆括号
    .replace(/(\s*-\s*){2,}/g, ' - ')        // 连续连字符折叠为单个
    .replace(/^\s*-\s*|\s*-\s*$/g, '')       // 首尾悬空连字符
    .replace(/^[\s\-_]+|[\s\-_]+$/g, '')     // 首尾分隔符
    .replace(/\s{2,}/g, ' ')
    .replace(/_{2,}/g, '_')
    .trim();

  return sanitizeFilename(cleaned || fallbackRenderName(map));
}

/**
 * 模板渲染为空时的兜底文件名。
 * 注意：绝不能回落到 renderNameTemplate(DEFAULT_TRACK_TEMPLATE, ...) ——
 * 当 artist/title 同时缺失时默认模板同样渲染为空，会无限自递归直到 RangeError。
 */
function fallbackRenderName(map) {
  const parts = [map.artist, map.title, map.album].map((s) => String(s || '').trim()).filter(Boolean);
  return parts.length ? parts.join(' - ') : 'Untitled';
}

/**
 * 按模板生成压缩包名主干。
 * 除曲目变量外还支持 {count}（曲目数）。
 */
function renderZipTemplate(template, meta = {}, quality = '', count = 0) {
  const tpl = String(template || '').trim() || DEFAULT_ALBUM_TEMPLATE;
  const withCount = tpl.replace(/\{count\}/gi, count ? String(count) : '');
  return renderNameTemplate(withCount, { ...meta, album: meta.album || meta.albumName || meta.title }, quality);
}

/* ==================== CENC fMP4 重组 ==================== */

/**
 * 从 Apple webplayback 的 HLS 拉取并重组为标准 fragmented MP4（含 init moov）。
 *
 * 为何不能直接用 ffmpeg -c copy：该 m3u8 把 init segment 放在
 * `#EXT-X-MAP:URI="xxx.mp4",BYTERANGE="1247@0"` 里，媒体分片全是
 * `#EXT-X-BYTERANGE`；ffmpeg 的 HLS demuxer 在 -c copy 输出裸 MP4 时
 * 会丢弃 EXT-X-MAP 的 init moov，产物只剩 ftyp+mdat，无法被 cenc-tool 解析。
 * 故这里手动按 byterange 拼接：init（moov）+ 各 moof/mdat 分片。
 *
 * @param {string} m3u8Url webplayback 返回的 media playlist URL
 * @param {string} encOut  输出加密 fMP4 的本地路径
 */
async function fetchCencFmp4(m3u8Url, encOut, { signal = null, isEn = false } = {}) {
  if (signal?.aborted) throw makeAbortError(signal.reason);
  if (isMvWebplaybackUrl(m3u8Url)) {
    throw createServiceError(standardErrorMessage('MEDIA_TYPE_MV', isEn), {
      statusCode: 422,
      errorCode: 'MEDIA_TYPE_MV'
    });
  }

  const innerCtl = new AbortController();
  const onExternalAbort = () => innerCtl.abort(signal.reason || makeAbortError());
  if (signal) signal.addEventListener('abort', onExternalAbort, { once: true });
  const innerSignal = innerCtl.signal;

  try {
    const base = m3u8Url.replace(/[^/]+$/, '');
    let playlist = '';
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const plRes = await fetch(m3u8Url, {
          headers: { 'User-Agent': 'Mozilla/5.0' },
          signal: combineAbortSignals(innerSignal, 30000)
        });
        if (!plRes.ok) {
          if (plRes.status === 429) {
            throw createServiceError(standardErrorMessage('UPSTREAM_RATE_LIMITED', isEn), { statusCode: 429, errorCode: 'UPSTREAM_RATE_LIMITED' });
          }
          if (plRes.status === 451) {
            throw createServiceError(standardErrorMessage('REGION_UNAVAILABLE', isEn), { statusCode: 451, errorCode: 'REGION_UNAVAILABLE' });
          }
          throw createServiceError(`拉取 HLS playlist 失败: HTTP ${plRes.status}`, { statusCode: 502, errorCode: 'UPSTREAM_ERROR' });
        }
        playlist = await plRes.text();
        break;
      } catch (plErr) {
        if (signal?.aborted) throw makeAbortError(signal.reason);
        if (attempt === 0 && isTransientStreamError(plErr)) {
          await sleepWithSignal(600, innerSignal);
          continue;
        }
        if (plErr?.errorCode) throw plErr;
        if (isTimeoutError(plErr)) {
          throw createServiceError(standardErrorMessage('UPSTREAM_TIMEOUT', isEn), { statusCode: 504, errorCode: 'UPSTREAM_TIMEOUT', cause: plErr });
        }
        throw createServiceError(`拉取 HLS playlist 失败: ${plErr.message}`, { statusCode: 502, errorCode: 'UPSTREAM_ERROR', cause: plErr });
      }
    }

    // 专辑内附赠 MV 的 webplayback 会返回多轨视频 master playlist（含 #EXT-X-STREAM-INF），
    // 并非音频 media playlist；直接识别为 MEDIA_TYPE_MV，绝不误报「HLS 缺少 EXT-X-MAP 初始化段」。
    if (/^#EXT-X-STREAM-INF:/m.test(playlist) || playlist.includes('#EXT-X-STREAM-INF')) {
      throw createServiceError(standardErrorMessage('MEDIA_TYPE_MV', isEn), {
        statusCode: 422,
        errorCode: 'MEDIA_TYPE_MV'
      });
    }

    let initUri = null, initRange = null;
    let pendingRange = null;
    let lastByteEnd = 0;
    const segments = [];
    for (const rawLine of playlist.split('\n')) {
      const line = rawLine.trim();
      if (line.startsWith('#EXT-X-MAP:')) {
        const uriM = line.match(/URI="([^"]+)"/);
        if (uriM) initUri = uriM[1];
        const rM = line.match(/BYTERANGE="(\d+)(?:@(\d+))?"/);
        if (rM) {
          const len = Number(rM[1]);
          const off = rM[2] !== undefined ? Number(rM[2]) : 0;
          initRange = { offset: off, length: len };
          lastByteEnd = off + len;
        }
      } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
        const rM = line.match(/#EXT-X-BYTERANGE:(\d+)(?:@(\d+))?/);
        if (rM) {
          const len = Number(rM[1]);
          const off = rM[2] !== undefined ? Number(rM[2]) : lastByteEnd;
          pendingRange = { offset: off, length: len };
          lastByteEnd = off + len;
        }
      } else if (line && !line.startsWith('#')) {
        segments.push({ uri: line, range: pendingRange });
        pendingRange = null;
      }
    }
    if (!initUri || !initRange) {
      throw createServiceError(
        isEn ? 'HLS playlist missing EXT-X-MAP init segment' : 'HLS 缺少 EXT-X-MAP 初始化段',
        { statusCode: 502, errorCode: 'UPSTREAM_ERROR' }
      );
    }

    const readResponseRange = async (res, range) => {
      const body = res.body;
      if (!body) throw new Error('分片响应体为空');
      const reader = body.getReader();
      // 206 already returns only [offset, offset+length); a Range-ignored 200
      // returns the whole file, so we stream-skip the prefix and cancel as soon
      // as the requested window is complete (no full-file buffering in RAM).
      const status200 = res.status === 200;
      const skipBytes = range && status200 ? range.offset : 0;
      const readLimit = range ? skipBytes + range.length : null;
      const chunks = [];
      let kept = 0;
      let received = 0;
      try {
        while (true) {
          if (innerSignal.aborted) {
            try { await reader.cancel(); } catch {}
            throw makeAbortError(innerSignal.reason);
          }
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || !value.byteLength) continue;
          let chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          const chunkStart = received;
          received += chunk.byteLength;
          if (readLimit === null || chunkStart < readLimit) {
            if (readLimit !== null && chunkStart + chunk.byteLength > readLimit) {
              chunk = chunk.subarray(0, readLimit - chunkStart);
            }
            if (skipBytes > 0) {
              const endInChunk = chunkStart + chunk.byteLength;
              if (endInChunk > skipBytes) {
                const startInChunk = Math.max(0, skipBytes - chunkStart);
                const piece = chunk.subarray(startInChunk);
                chunks.push(piece);
                kept += piece.byteLength;
              }
            } else {
              chunks.push(chunk);
              kept += chunk.byteLength;
            }
          }
          if (readLimit !== null && received >= readLimit) {
            try { await reader.cancel(); } catch {}
            break;
          }
        }
      } finally {
        try { reader.releaseLock(); } catch {}
      }
      const buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, kept);
      if (range) {
        if (status200 && received < range.offset + range.length) {
          throw new Error(`分片长度不足: got ${Math.max(0, received - range.offset)}, expected ${range.length}`);
        }
        if (buf.length < range.length) {
          throw new Error(`分片长度不足: got ${buf.length}, expected ${range.length}`);
        }
        if (buf.length > range.length) {
          return buf.subarray(0, range.length);
        }
      }
      return buf;
    };

    const fetchRange = async (uri, range) => {
      if (innerSignal.aborted) throw makeAbortError(innerSignal.reason);
      const full = uri.startsWith('http') ? uri : base + uri;
      const headers = { 'User-Agent': 'Mozilla/5.0' };
      if (range) headers.Range = `bytes=${range.offset}-${range.offset + range.length - 1}`;
      const res = await fetch(full, { headers, signal: combineAbortSignals(innerSignal, 60000) });
      if (!res.ok && res.status !== 206) {
        try { await res.body?.cancel(); } catch {}
        throw createServiceError(`拉取分片失败: HTTP ${res.status}`, {
          statusCode: res.status === 429 ? 429 : 502,
          errorCode: res.status === 429 ? 'UPSTREAM_RATE_LIMITED' : 'UPSTREAM_ERROR'
        });
      }
      return readResponseRange(res, range);
    };

    const fetchRangeWithRetry = async (uri, range) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          return await fetchRange(uri, range);
        } catch (err) {
          if (signal?.aborted || innerSignal.aborted) throw makeAbortError(signal?.reason || innerSignal.reason || err);
          if (attempt === 0) {
            await sleepWithSignal(600, innerSignal);
            continue;
          }
          throw err;
        }
      }
    };

    // 有界并发拉取 + 顺序流式落盘：最多同时在内存中缓冲 2 * SEG_CONCURRENCY 个分片，
    // 彻底去掉 Buffer.concat(parts) 对整首文件的全量内存拼接。
    const SEG_CONCURRENCY = Math.max(1, parseInt(process.env.HLS_SEG_CONCURRENCY || '8', 10));
    const MAX_REORDER_WINDOW = SEG_CONCURRENCY * 2;
    const initBuf = await fetchRangeWithRetry(initUri, initRange);

    let fh = null;
    let writePos = 0;
    const writeFull = async (buf) => {
      let off = 0;
      while (off < buf.length) {
        const { bytesWritten } = await fh.write(buf, off, buf.length - off, writePos);
        if (bytesWritten <= 0) throw new Error('写入加密 fMP4 失败: 写入字节数为 0');
        off += bytesWritten;
        writePos += bytesWritten;
      }
    };
    try {
      fh = await fs.promises.open(encOut, 'w');
      await writeFull(initBuf);

      const readyMap = new Map();
      let nextFetchIdx = 0;
      let nextWriteIdx = 0;
      let writeFlushPromise = Promise.resolve();
      let windowWaiters = [];
      let firstErr = null;

      const notifyWindow = () => {
        const waiters = windowWaiters;
        windowWaiters = [];
        for (const fn of waiters) fn();
      };

      const onInnerAbortWake = () => notifyWindow();
      innerSignal.addEventListener('abort', onInnerAbortWake, { once: true });

      const waitForWindow = (idx) => new Promise((resolve) => {
        const check = () => {
          if (firstErr || innerSignal.aborted || idx - nextWriteIdx < MAX_REORDER_WINDOW) {
            resolve();
          } else {
            windowWaiters.push(check);
          }
        };
        check();
      });

      const flushReady = () => {
        writeFlushPromise = writeFlushPromise.then(async () => {
          while (!firstErr && !innerSignal.aborted && readyMap.has(nextWriteIdx)) {
            const chunk = readyMap.get(nextWriteIdx);
            readyMap.delete(nextWriteIdx);
            nextWriteIdx++;
            notifyWindow();
            await writeFull(chunk);
          }
        });
        return writeFlushPromise;
      };

      const lane = async () => {
        while (!firstErr && !innerSignal.aborted) {
          const i = nextFetchIdx++;
          if (i >= segments.length) break;
          await waitForWindow(i);
          if (firstErr || innerSignal.aborted) break;
          const seg = segments[i];
          const segBuf = await fetchRangeWithRetry(seg.uri, seg.range);
          if (firstErr || innerSignal.aborted) break;
          readyMap.set(i, segBuf);
          await flushReady();
        }
      };

      const laneCount = Math.min(SEG_CONCURRENCY, Math.max(1, segments.length));
      try {
        await Promise.all(
          Array.from({ length: laneCount }, () =>
            lane().catch((err) => {
              if (!firstErr) firstErr = err;
              if (!innerCtl.signal.aborted) innerCtl.abort(err);
              notifyWindow();
              throw err;
            })
          )
        );
        await writeFlushPromise;
      } finally {
        try { innerSignal.removeEventListener('abort', onInnerAbortWake); } catch {}
      }
      if (signal?.aborted) throw makeAbortError(signal.reason);
      if (firstErr) throw firstErr;
      return segments.length;
    } catch (err) {
      if (fh) {
        try { await fh.close(); } catch {}
        fh = null;
      }
      try { await fs.promises.unlink(encOut); } catch {}
      if (signal?.aborted) throw makeAbortError(signal.reason);
      throw err;
    } finally {
      if (fh) {
        try { await fh.close(); } catch {}
      }
    }
  } finally {
    if (signal) {
      try { signal.removeEventListener('abort', onExternalAbort); } catch {}
    }
  }
}

/* ==================== 核心转存处理 ==================== */

/**
 * 同一 batchId 的 finalize 统一互斥表：无论是 isLastTrack 触发还是显式 finalizeBatch 请求，
 * 均共享同一把互斥锁，重复/并发请求直接复用进行中的 Promise，避免重复打包或互删会话目录。
 */
const finalizeInFlight = new Map(); // batchId -> Promise<result>
async function finalizeBatchSession(opts) {
  const key = String(opts?.batchId || '');
  if (!key) return _finalizeBatchSessionCore(opts);
  const existing = finalizeInFlight.get(key);
  if (existing) {
    console.warn(`[Cloud-Transfer] ♻️ 批次 ${key} 的打包请求已在执行，复用进行中的结果`);
    return existing;
  }
  const p = (async () => {
    if (opts.requireSessionDir && !fs.existsSync(opts.sessionDir)) {
      throw createServiceError(
        opts.isEn ? `Batch session not found or expired: ${key}` : `批处理会话不存在或已过期: ${key}`,
        { statusCode: 404, errorCode: 'TRANSFER_ERROR' }
      );
    }
    return _finalizeBatchSessionCore(opts);
  })().finally(() => {
    // 仅由创建者释放互斥锁，避免复用方提前清理
    if (finalizeInFlight.get(key) === p) finalizeInFlight.delete(key);
  });
  finalizeInFlight.set(key, p);
  return p;
}

async function _finalizeBatchSessionCore({
  batchId,
  sessionDir,
  zipFilename,
  zipTemplate,
  meta = {},
  quality = 'Lossless',
  totalFilesHint = 0,
  failedTracks,
  noUpload = false,
  splitMaxMB = 0,
  folderId,
  token,
  signal = null,
  chosenFormatName = quality,
  qualityFallback = '',
  isEn = false,
  t0 = performance.now()
}) {
  // 压缩包名：调用方显式指定 > 用户模板 > 默认「专辑名 [音质]」
  const rawZipName = (zipFilename && String(zipFilename).trim())
    || (zipTemplate || meta.album
      ? `${renderZipTemplate(zipTemplate, meta, quality, totalFilesHint)} [${quality}].zip`
      : 'Album.zip');
  const finalZipName = sanitizeFilename(isEn ? rawZipName : toSimplifiedChinese(rawZipName));
  const zipFilePath = resolveSafeTmpPath(`${batchId}.zip`, { isFileName: true });
  // 仅在存在失败曲目时写入 error.log，全部成功则完全不生成该文件
  const errorLogName = writeBatchErrorLog(sessionDir, failedTracks, meta.album || meta.title || finalZipName);
  const files = fs.readdirSync(sessionDir).filter((n) => n !== errorLogName);
  console.log(`[Cloud-Transfer] 收到全辑并发转存打包请求，正在将会话 ${batchId} (${files.length} 个文件) 打包为 .zip...`);

  const sessionFileSizes = files
    .map((name) => ({ name, size: fs.statSync(path.join(sessionDir, name)).size }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const sessionTotalBytes = sessionFileSizes.reduce((s, f) => s + f.size, 0);

  // 大专辑分卷 (noUpload / Telegram 场景)：按累计大小贪心切卷，每卷均为完整独立 ZIP，规避 TG 单文件 2000MB 硬上限
  if (noUpload && splitMaxMB > 0) {
    const limitBytes = splitMaxMB * 1024 * 1024;
    if (sessionTotalBytes > limitBytes) {
      const groups = groupFilesByLimit(sessionFileSizes, limitBytes);
      const baseName = finalZipName.replace(/\.zip$/i, '');
      const zipParts = [];
      try {
        for (let i = 0; i < groups.length; i++) {
          const partPath = resolveSafeTmpPath(`${batchId}.part${i + 1}.zip`, { isFileName: true });
          const partName = groups.length > 1 ? `${baseName} [part ${i + 1}].zip` : finalZipName;
          const partFiles = errorLogName ? [...groups[i], errorLogName] : groups[i];
          await packZipFolder(sessionDir, partPath, partFiles);
          await makeLocalShareReadable(null, [partPath]);
          const partStat = fs.statSync(partPath);
          const trackFiles = groups[i].filter((name) => /\.(m4a|mp3|flac)$/i.test(name)).length;
          zipParts.push({ filePath: partPath, fileName: partName, fileSize: partStat.size, totalFiles: partFiles.length, trackFiles });
          console.log(`[Cloud-Transfer] 📦 全辑 ZIP 分卷 ${i + 1}/${groups.length} 本地就绪: ${partName} (大小: ${(partStat.size / (1024 * 1024)).toFixed(1)}MB, ${groups[i].length} 个文件含 ${trackFiles} 首音频)`);
        }
      } catch (err) {
        // 任一卷打包失败：已产出的半截分卷与会话目录都不再可用，就地清理避免磁盘泄漏
        for (const p of zipParts) { try { fs.rmSync(p.filePath, { force: true }); } catch {} }
        try { fs.rmSync(sessionDir, { recursive: true, force: true }); } catch {}
        throw err;
      }
      const tEnd = performance.now();
      return {
        local: true,
        isZip: true,
        sessionDir,
        zipParts,
        zipFilePath: zipParts[0].filePath,
        zipFileName: finalZipName,
        fileSize: sessionTotalBytes,
        totalFiles: files.length,
        album: meta.album || '',
        qualityName: chosenFormatName,
        qualityFallback: qualityFallback || undefined,
        elapsedMs: Math.round(tEnd - t0)
      };
    }
  }

  // Gofile 直传：整包一旦超过 Gofile 单次上传硬上限（实测 >4GB 必断连），先切卷再逐卷零落盘流式直传
  if (!noUpload && sessionTotalBytes > GOFILE_MAX_PART_BYTES) {
    const groups = groupFilesByLimit(sessionFileSizes, GOFILE_MAX_PART_BYTES);
    const baseName = finalZipName.replace(/\.zip$/i, '');
    console.log(`[Cloud-Transfer] 全辑 ${(sessionTotalBytes / (1024 * 1024)).toFixed(1)}MB 超过 Gofile 单次上传上限，自动切分为 ${groups.length} 卷（零落盘流式直传）...`);

    try {
      let currentFolderId = folderId || null;
      let currentToken = token || null;
      let downloadPage = null;
      const uploadedParts = [];

      for (let i = 0; i < groups.length; i++) {
        const partName = `${baseName} [part ${i + 1}].zip`;
        const partFiles = errorLogName ? [...groups[i], errorLogName] : groups[i];
        console.log(`[Cloud-Transfer] 📦 分卷 ${i + 1}/${groups.length} 开始零落盘流式打包直传: ${partName} (${partFiles.length} 个文件)...`);
        const upData = await uploadZipStreamToGofile(sessionDir, partFiles, partName, {
          folderId: currentFolderId,
          token: currentToken,
          signal
        });
        currentFolderId = upData.parentFolder || currentFolderId;
        currentToken = upData.guestToken || currentToken;
        if (upData.downloadPage) downloadPage = upData.downloadPage;
        const partBytes = upData.zipSize || 0;
        uploadedParts.push({ fileName: partName, fileSize: partBytes, fileId: upData.id || upData.fileId });
        console.log(`[Cloud-Transfer] ✔ 分卷 ${i + 1}/${groups.length} 上传完成 (${(partBytes / (1024 * 1024)).toFixed(1)}MB)`);
        // 确认本卷已成功落库 Gofile 后立即释放本卷源文件，边传边降盘占用（errorLogName 留待整批收尾再删）
        for (const uploadedName of groups[i]) {
          try { await fs.promises.unlink(path.join(sessionDir, uploadedName)); } catch {}
        }
      }

      downloadPage = downloadPage || (currentFolderId ? `https://gofile.io/d/${currentFolderId}` : null);
      const tEnd = performance.now();
      console.log(`[Cloud-Transfer] 🎉 全辑 ZIP 分卷转存完成 (${uploadedParts.length} 卷)! 总耗时: ${((tEnd - t0) / 1000).toFixed(2)}s, 链接: ${downloadPage}`);
      return {
        downloadPage,
        folderId: currentFolderId,
        guestToken: currentToken,
        fileId: uploadedParts[0]?.fileId,
        fileName: finalZipName,
        isZip: true,
        isSplit: true,
        parts: uploadedParts,
        partCount: uploadedParts.length,
        totalFiles: files.length,
        qualityName: chosenFormatName,
        qualityFallback: qualityFallback || undefined,
        elapsedMs: Math.round(tEnd - t0)
      };
    } finally {
      try { await fs.promises.rm(sessionDir, { recursive: true, force: true }); } catch {}
    }
  }

  if (noUpload) {
    // 打包必须放在清理逻辑之内：packZipFolder 超时/失败时若直接抛错，
    // sessionDir 与半截 .zip 会永久残留（cleanupStaleSessions 只清特定前缀）
    try {
      await packZipFolder(sessionDir, zipFilePath);
      await makeLocalShareReadable(null, [zipFilePath]);
      const zipStat = await fs.promises.stat(zipFilePath);
      const tEnd = performance.now();
      console.log(`[Cloud-Transfer] 📦 全辑 ZIP 本地就绪: ${finalZipName} (大小: ${(zipStat.size / (1024 * 1024)).toFixed(1)}MB, 耗时: ${((tEnd - t0) / 1000).toFixed(2)}s)`);
      return {
        local: true,
        isZip: true,
        sessionDir,
        zipFilePath,
        zipFileName: finalZipName,
        fileSize: zipStat.size,
        totalFiles: files.length,
        album: meta.album || '',
        qualityName: chosenFormatName,
        qualityFallback: qualityFallback || undefined,
        elapsedMs: Math.round(tEnd - t0)
      };
    } catch (err) {
      try { await fs.promises.rm(sessionDir, { recursive: true, force: true }); } catch {}
      try { await fs.promises.rm(zipFilePath, { force: true }); } catch {}
      throw err;
    }
  }

  try {
    console.log(`[Cloud-Transfer] 开始零落盘流式 ZIP 直传 Gofile (共 ${files.length} 个文件, 零 .zip 临时盘占用)...`);
    const upData = await uploadZipStreamToGofile(sessionDir, null, finalZipName, {
      folderId,
      token,
      timeoutMs: 300000,
      signal
    });

    const tEnd = performance.now();
    console.log(`[Cloud-Transfer] 🎉 全辑 ZIP 并发转存完成 (${((upData.zipSize || 0) / (1024 * 1024)).toFixed(1)}MB)! 总耗时: ${((tEnd - t0) / 1000).toFixed(2)}s, 链接: ${upData.downloadPage}`);
    return {
      downloadPage: upData.downloadPage,
      folderId: upData.parentFolder || folderId,
      guestToken: upData.guestToken || token,
      fileId: upData.fileId,
      fileName: finalZipName,
      isZip: true,
      fileSize: upData.zipSize || sessionTotalBytes,
      totalFiles: files.length,
      qualityName: chosenFormatName,
      qualityFallback: qualityFallback || undefined,
      elapsedMs: Math.round(tEnd - t0)
    };
  } finally {
    try { await fs.promises.rm(sessionDir, { recursive: true, force: true }); } catch {}
  }
}

/** 用 ffprobe 读取音频时长（秒）；非中止错误失败返回 0，交由调用方降级 */
async function probeAudioDurationSec(filePath, { signal = null } = {}) {
  if (signal?.aborted) throw makeAbortError(signal.reason);
  try {
    const { stdout } = await execFileWithSignal('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=nw=1:nk=1',
      filePath
    ], { timeout: 15000, maxBuffer: 1024 * 1024, signal });
    const dur = parseFloat(String(stdout).trim());
    return Number.isFinite(dur) && dur > 0 ? dur : 0;
  } catch (e) {
    if (isAbortLikeError(e, signal)) throw makeAbortError(signal?.reason || e);
    console.warn('[Cloud-Transfer] ffprobe 读取时长失败 (降级为全量解码校验):', (e.message || '').slice(0, 120));
    return 0;
  }
}

/**
 * 解密后音频可解码性校验：三段抽样解码（0s / 50% / 结尾前 2s）并发探测提速，
 * 任一采样点解码失败立即 abort 其余探测进程并拒绝交付；遵循外部 signal 取消。
 */
async function assertDecryptedAudioPlayable(filePath, tag = '', { signal = null } = {}) {
  if (signal?.aborted) throw makeAbortError(signal.reason);
  const durationSec = await probeAudioDurationSec(filePath, { signal });
  const samplePoints = durationSec > 0
    ? [...new Set([0, durationSec / 2, Math.max(0, durationSec - 2)].map((p) => Math.max(0, Math.round(p * 1000) / 1000)))]
    : [];
  const prefix = tag ? `${tag} ` : '';

  if (!samplePoints.length) {
    // 时长未知：全量解码；超时只说明「没验完」，不算解码错误（避免超大文件被误杀）
    try {
      await execFileWithSignal('ffmpeg', ['-v', 'error', '-xerror', '-i', filePath, '-f', 'null', '-'], {
        timeout: 90000,
        maxBuffer: 4 * 1024 * 1024,
        signal
      });
    } catch (e) {
      if (isAbortLikeError(e, signal)) throw makeAbortError(signal?.reason || e);
      if (e.killed || e.signal || isTimeoutError(e)) {
        console.warn(`[Cloud-Transfer] ${prefix}全量解码校验超时，按已解出的部分放行`);
        return { durationSec: 0, sampled: [], mode: 'full-timeout' };
      }
      const reason = String(e.stderr || e.message || '').trim().slice(0, 200);
      console.error(`[Cloud-Transfer] ${prefix}全量解码校验失败: ${reason}`);
      throw createServiceError('此歌曲解密校验失败（全量解码不可用），暂无法转存', {
        statusCode: 500,
        errorCode: 'DECRYPT_ERROR',
        cause: e
      });
    }
    return { durationSec: 0, sampled: [], mode: 'full' };
  }

  // 多采样点并发探测，任一点解码失败立即终止其他并发 ffprobe/ffmpeg 子进程
  const probeCtl = new AbortController();
  const onExternalAbort = () => probeCtl.abort(signal.reason || makeAbortError());
  if (signal) signal.addEventListener('abort', onExternalAbort, { once: true });

  try {
    let firstDecodeErr = null;
    await Promise.all(
      samplePoints.map(async (p) => {
        try {
          await execFileWithSignal('ffmpeg', [
            '-v', 'error', '-xerror',
            '-ss', String(p),
            '-i', filePath,
            '-t', '1', '-f', 'null', '-'
          ], { timeout: 20000, maxBuffer: 4 * 1024 * 1024, signal: probeCtl.signal });
        } catch (e) {
          if (signal?.aborted) throw makeAbortError(signal.reason);
          if (firstDecodeErr) return; // 已被另一采样点的解码失败触发中止
          const reason = String(e.stderr || e.message || '').trim().slice(0, 200);
          console.error(`[Cloud-Transfer] ${prefix}解密校验失败 @${p.toFixed(2)}s/${durationSec.toFixed(1)}s: ${reason}`);
          const decErr = createServiceError(`此歌曲解密校验失败（${p.toFixed(1)}s 处无法解码），暂无法转存`, {
            statusCode: 500,
            errorCode: 'DECRYPT_ERROR',
            cause: e
          });
          firstDecodeErr = decErr;
          if (!probeCtl.signal.aborted) probeCtl.abort(decErr);
          throw decErr;
        }
      })
    );
    if (firstDecodeErr) throw firstDecodeErr;
  } finally {
    if (signal) {
      try { signal.removeEventListener('abort', onExternalAbort); } catch {}
    }
  }
  return { durationSec, sampled: samplePoints, mode: 'sampled' };
}

async function processTransfer(body, { signal } = {}) {
  const t0 = performance.now();
  const hookBase = getHookBase();
  const wrapperBase = getWrapperBase();
  const {
    adamId,
    quality = 'Lossless',
    hookFileUrl: directHookUrl,
    meta = {},
    lyrics: passedLyrics,
    saveLrc = false,
    saveLyricsFile,
    embedLyrics = true,
    lyricsFormat = 'lrc',
    translateLyrics = false,
    ruby = false,
    rubyMode = 'roman',
    folderId,
    token,
    batchId,
    isLastTrack,
    zipFilename,
    zip = false,
    finalizeBatch = false,
    noUpload = false,
    outputDir,
    failedTracks,
    lang = 'zh',
    nameTemplate = '',
    zipTemplate = ''
  } = body;
  const isEn = String(lang || 'zh').toLowerCase().startsWith('en');
  const safeSessionDir = batchId ? resolveSafeSessionDir(batchId) : null;
  const safeOutputDir = outputDir ? resolveSafeTmpPath(outputDir) : null;
  const withAbortSignal = (timeoutMs) => combineAbortSignals(signal, timeoutMs);

  // 0. 如果是批处理全辑最终打包请求 (3 线程并发转存全部就绪后统一打包上传)
  if (finalizeBatch && batchId) {
    return finalizeBatchSession({
      batchId,
      sessionDir: safeSessionDir,
      requireSessionDir: true,
      zipFilename,
      zipTemplate,
      meta,
      quality,
      totalFilesHint: body.totalFiles || 0,
      failedTracks,
      noUpload,
      splitMaxMB: Number(body.splitMaxMB || 0),
      folderId,
      token,
      signal,
      isEn,
      t0
    });
  }

  const shouldSaveLyricsFile = saveLyricsFile !== undefined 
    ? Boolean(saveLyricsFile) 
    : Boolean(saveLrc);
  const shouldEmbedLyrics = Boolean(embedLyrics);
  const shouldTranslateLyrics = Boolean(translateLyrics);
  // 注音：日文歌的罗马音（roman，Apple 原样）或平假名（kana，由罗马音反推）附加在原文行下
  const shouldRuby = Boolean(ruby);
  const chosenRubyMode = String(rubyMode || 'roman').toLowerCase() === 'kana' ? 'kana' : 'roman';
  const chosenLyricsFormat = (lyricsFormat || 'lrc').toLowerCase() === 'ttml' ? 'ttml' : 'lrc';
  // 外置歌词多格式：saveLyricsFormats 数组（'lrc'/'ttml' 可同时出现），缺省用主格式
  const saveLyricsFormats = Array.isArray(body.saveLyricsFormats) && body.saveLyricsFormats.length
    ? body.saveLyricsFormats.filter((f) => f === 'lrc' || f === 'ttml')
    : (shouldSaveLyricsFile ? [chosenLyricsFormat] : []);
  // 仅下载歌词：跳过音频拉流/解密/标签注入，只产出歌词文件
  const lyricsOnly = Boolean(body.lyricsOnly);

  let audioHookUrl = directHookUrl;
  let chosenFormatName = '';
  // 音质回退说明：请求杜比但该曲目无杜比版本时记录，随结果返回给前端 / TG
  let qualityFallback = '';

  // 1. 如果没有直接传 hookFileUrl，通过 127.0.0.1:31408/parse/song/{adamId} 获取
  let webplaybackM3u8 = null; // 当 master 为 M4P 单文件时，回退 /webplayback 标准 HLS
  if (!audioHookUrl) {
    if (!adamId) {
      throw createServiceError(isEn ? 'Missing adamId or hookFileUrl' : '缺少 adamId 或 hookFileUrl', {
        statusCode: 400,
        errorCode: 'BAD_REQUEST'
      });
    }
    let parseRes;
    try {
      parseRes = await fetch(`${hookBase}/parse/song/${adamId}`, { signal: withAbortSignal(30000) });
    } catch (fetchErr) {
      if (isAbortLikeError(fetchErr, signal)) throw makeAbortError(signal?.reason || fetchErr);
      if (isTimeoutError(fetchErr)) {
        throw createServiceError(standardErrorMessage('UPSTREAM_TIMEOUT', isEn), {
          statusCode: 504,
          errorCode: 'UPSTREAM_TIMEOUT',
          cause: fetchErr
        });
      }
      throw createServiceError(
        isEn ? `Failed to reach parse service: ${fetchErr.message}` : `请求解析服务失败: ${fetchErr.message}`,
        { statusCode: 502, errorCode: 'UPSTREAM_ERROR', cause: fetchErr }
      );
    }
    if (!parseRes.ok) {
      const parseErr = await parseRes.json().catch(() => ({}));
      const parseErrorCode = String(parseErr?.errorCode || '').trim();
      const rawMsg = String(parseErr?.msg || parseErr?.error || '').trim();

      // 优先精确分流明确的上游结构化错误（仅 451 / REGION_UNAVAILABLE 归因地区无资源）
      if (parseRes.status === 451 || parseErrorCode === 'REGION_UNAVAILABLE') {
        throw createServiceError(standardErrorMessage('REGION_UNAVAILABLE', isEn), {
          statusCode: 451,
          errorCode: 'REGION_UNAVAILABLE'
        });
      }
      if (parseErrorCode === 'MEDIA_TYPE_MV') {
        throw createServiceError(standardErrorMessage('MEDIA_TYPE_MV', isEn), {
          statusCode: 422,
          errorCode: 'MEDIA_TYPE_MV'
        });
      }
      if (parseRes.status === 429 || parseErrorCode === 'UPSTREAM_RATE_LIMITED') {
        throw createServiceError(standardErrorMessage('UPSTREAM_RATE_LIMITED', isEn), {
          statusCode: 429,
          errorCode: 'UPSTREAM_RATE_LIMITED'
        });
      }
      if (parseRes.status === 503 || parseErrorCode === 'SESSION_EXPIRED') {
        throw createServiceError(standardErrorMessage('SESSION_EXPIRED', isEn), {
          statusCode: 503,
          errorCode: 'SESSION_EXPIRED'
        });
      }
      if (parseRes.status === 504 || parseErrorCode === 'UPSTREAM_TIMEOUT') {
        throw createServiceError(standardErrorMessage('UPSTREAM_TIMEOUT', isEn), {
          statusCode: 504,
          errorCode: 'UPSTREAM_TIMEOUT'
        });
      }

      // 422 / CLASSIC_M4P_ONLY / No variants / master m3u8 too large → 触发 M4P /webplayback Widevine 回退
      const shouldFallbackWebplayback = parseRes.status === 422
        || parseErrorCode === 'CLASSIC_M4P_ONLY'
        || rawMsg.includes('No variants')
        || /master m3u8 too large/i.test(rawMsg);

      let wpFallbackErr = null;
      if (shouldFallbackWebplayback) {
        try {
          const wpRes = await fetch(`${wrapperBase}/webplayback?adamId=${encodeURIComponent(String(adamId))}`, {
            signal: withAbortSignal(15000)
          });
          const wpData = await wpRes.json().catch(() => ({}));
          const wpErrCode = String(wpData?.errorCode || '').trim();
          const wpMsg = String(wpData?.msg || wpData?.error || '').trim();
          if (!wpRes.ok) {
            wpFallbackErr = classifyUpstreamResponseError({
              status: wpRes.status,
              errorCode: wpErrCode,
              msg: wpMsg,
              isEn,
              defaultMsg: isEn ? `Webplayback fallback failed (HTTP ${wpRes.status})` : `webplayback 回退失败 (HTTP ${wpRes.status})`
            });
          } else {
            const wpUrl = wpData?.data?.m3u8;
            if (wpUrl && isMvWebplaybackUrl(wpUrl)) {
              throw createServiceError(standardErrorMessage('MEDIA_TYPE_MV', isEn), {
                statusCode: 422,
                errorCode: 'MEDIA_TYPE_MV'
              });
            }
            if (wpUrl && wpUrl.includes('.m3u8')) {
              webplaybackM3u8 = wpUrl;
              // webplayback 为 ISO-23001-7 (CENC) 抽样加密 HLS，音质为 AAC 256kbps 上限（Apple 端格式限制）
              chosenFormatName = 'AAC (webplayback)';
              const wantsLossless = !/aac/i.test(quality || '');
              if (wantsLossless) {
                qualityFallback = isEn
                  ? 'This track only has an AAC 256kbps single-file source (no Lossless/Hi-Res variant), fell back to AAC (webplayback)'
                  : '该曲目仅提供 AAC 256k 单文件源（无无损/Hi-Res 版本），已回退为 AAC (webplayback)';
              }
              console.log(`[Cloud-Transfer] master 为 M4P 单文件，回退 webplayback CENC HLS 拉流+解密: ${adamId}（请求音质 ${quality}）`);
            } else {
              wpFallbackErr = classifyUpstreamResponseError({
                status: wpErrCode ? 0 : 502,
                errorCode: wpErrCode || 'UPSTREAM_ERROR',
                msg: wpMsg || (isEn ? 'Webplayback fallback returned no m3u8 playlist' : 'webplayback 回退未返回有效 m3u8 播放清单'),
                isEn
              });
            }
          }
        } catch (e) {
          if (isAbortLikeError(e, signal)) throw makeAbortError(signal?.reason || e);
          if (e?.errorCode) throw e;
          console.warn(`[Cloud-Transfer] webplayback 回退拉流失败: ${e.message}`);
          if (isTimeoutError(e)) {
            wpFallbackErr = createServiceError(standardErrorMessage('UPSTREAM_TIMEOUT', isEn), {
              statusCode: 504,
              errorCode: 'UPSTREAM_TIMEOUT',
              cause: e
            });
          } else {
            wpFallbackErr = createServiceError(
              isEn ? `Webplayback fallback request failed: ${e.message}` : `webplayback 回退请求失败: ${e.message}`,
              { statusCode: 502, errorCode: 'UPSTREAM_ERROR', cause: e }
            );
          }
        }
      }

      if (!webplaybackM3u8) {
        // 关键：webplayback 回退失败时必须保留并抛出回退的真实错误，绝不误判为地区无资源
        if (wpFallbackErr) throw wpFallbackErr;
        throw classifyUpstreamResponseError({
          status: parseRes.status,
          errorCode: parseErrorCode,
          msg: rawMsg,
          isEn,
          defaultMsg: isEn ? `Failed to parse track: ${rawMsg || 'HTTP ' + parseRes.status}` : `解析歌曲失败: ${rawMsg || 'HTTP ' + parseRes.status}`
        });
      }
    } else {
      const parseData = await parseRes.json();
      const variants = parseData.variants || [];
      if (!variants.length) {
        throw createServiceError(
          isEn ? 'Upstream returned no playable audio variants' : '上游未返回可用的音频流变体',
          { statusCode: 502, errorCode: 'UPSTREAM_ERROR' }
        );
      }

      const base = (parseData.masterUrl || '').replace(/[^\/]+$/, '');

      let selected = null;
      const qLower = quality.toLowerCase();
      if (qLower.includes('hi-res') || qLower.includes('hires')) {
        selected = variants.find(v => (v.codecs === 'alac') && (v.sample_rate > 48000 || v.bit_depth > 16)) ||
                   variants.find(v => v.codecs === 'alac');
      } else if (qLower.includes('atmos') || qLower.includes('ec-3') || qLower.includes('ec3')) {
        selected = variants.find(v => (v.codecs && v.codecs.includes('ec-3')) || (v.group_id && v.group_id.includes('atmos'))) ||
                   variants.find(v => v.codecs === 'alac');
        // 该曲目无杜比版本时回退 ALAC：记下来，避免专辑批量时静默降级
        if (selected && !(selected.codecs && selected.codecs.includes('ec-3')) && !(selected.group_id && selected.group_id.includes('atmos'))) {
          qualityFallback = isEn
            ? 'No Dolby Atmos variant for this track, fell back to Lossless ALAC'
            : '该曲目无杜比全景声版本，已回退为无损 ALAC';
        }
      } else if (qLower.includes('aac')) {
        selected = variants.find(v => (v.codecs && v.codecs.includes('mp4a')) || (v.group_id && v.group_id.includes('256'))) || variants[0];
      } else {
        // 默认 Lossless：优先选标准 16/24-bit <=48kHz ALAC，无标准档再回退任意 ALAC
        selected = variants.find(v => (v.codecs === 'alac' || (v.group_id && v.group_id.includes('alac'))) && !(v.sample_rate > 48000 || v.bit_depth > 16))
          || variants.find(v => v.codecs === 'alac' || (v.group_id && v.group_id.includes('alac')))
          || variants[0];
      }
      if (!selected) selected = variants[0];
      if (!qualityFallback && !qLower.includes('aac') && selected && selected.codecs && selected.codecs.includes('mp4a')) {
        qualityFallback = isEn
          ? 'No Lossless/Atmos variant available for this track, fell back to AAC 256kbps'
          : '该曲目暂无无损/杜比版本，已自动回退为 AAC 256kbps';
      }

      audioHookUrl = `${hookBase}/${base}${selected.file_uri}`;
      chosenFormatName = selected.group_id || selected.codecs || 'Lossless';
    }
  }

  // 确保 audioHookUrl 指向本地 HOOK_BASE (webplayback 回退路径不走此逻辑)
  let targetAudioUrl = audioHookUrl;
  if (targetAudioUrl && targetAudioUrl.startsWith('/')) {
    targetAudioUrl = `${hookBase}${targetAudioUrl}`;
  } else if (
    targetAudioUrl &&
    !targetAudioUrl.startsWith(hookBase) &&
    !targetAudioUrl.startsWith('http://127.0.0.1:31408') &&
    !targetAudioUrl.startsWith('http://localhost:31408')
  ) {
    // 如果是远程域名例如 https://example.com:3140/... 则转换为本地 hookBase
    try {
      const u = new URL(targetAudioUrl);
      targetAudioUrl = `${hookBase}${u.pathname}${u.search}`;
    } catch {}
  }

  // 2. 并行抓取: 音频流（直接流式落盘，零整曲进 RAM）、封面图、歌词
  console.log(`[Cloud-Transfer] 开始处理 ${meta.artist || ''} - ${meta.title || adamId} (音质: ${quality})`);
  const workTmpDir = resolveWorkTmpDir();
  let tempAudioInputPath = null;
  let transferTmpDir = null;

  try {
  // Private per-transfer scratch dir (0700, unpredictable). Every scratch file
  // lives inside it, so a single recursive rm cleans up even on partial/early
  // failures, and predictable-name /tmp symlink attacks are impossible.
  await fs.promises.mkdir(workTmpDir, { recursive: true });
  transferTmpDir = await fs.promises.mkdtemp(path.join(workTmpDir, 'am_xfer_'));
  const tasks = [];

  // 音频抓取：全程流式落盘到临时文件，仅从头部 <=512KiB 摘取 Atmos dec3 标志
  let fetchAudio = async () => {
    if (webplaybackM3u8) {
      // M4P 单文件 / CENC 老歌回退：webplayback 的 HLS 采用 ISO-23001-7 (CENC) 抽样加密，
      // m3u8 里 EXT-X-KEY 的 base64 只是 KID（密钥编号），并非解密密钥；
      // 必须通过 Widevine CDM 向 wrapper-lite /license 换取真实 Content Key，再用 cenc-tool 解密。
      const encOut = path.join(transferTmpDir, 'wp.enc.mp4'); // 重组后的加密 fMP4
      const decOut = path.join(transferTmpDir, 'wp.dec.m4a'); // cenc-tool 解密后的标准 m4a
      try {
        // 1. 从 HLS 按 byterange 有界流式重组加密 fMP4（含 init moov，ffmpeg -c copy 会丢）
        await fetchCencFmp4(webplaybackM3u8, encOut, { signal, isEn });

        // 2. Widevine CDM 换取真实 Content Key（python 脚本，约 0.5s；接入 signal 取消传播）
        let contentKey = '';
        try {
          const { stdout } = await execFileWithSignal(getWvPy(), [getWvKeyScript(), String(adamId)], {
            timeout: 30000,
            maxBuffer: 1024 * 1024,
            signal
          });
          contentKey = String(stdout || '').trim();
        } catch (keyErr) {
          if (isAbortLikeError(keyErr, signal)) throw makeAbortError(signal?.reason || keyErr);
          const detail = String(keyErr.stderr || keyErr.message || '').trim().slice(0, 240);
          if (isTimeoutError(keyErr) || keyErr.killed) {
            throw createServiceError(standardErrorMessage('UPSTREAM_TIMEOUT', isEn), {
              statusCode: 504,
              errorCode: 'UPSTREAM_TIMEOUT',
              cause: keyErr
            });
          }
          if (/REGION_UNAVAILABLE|\b451\b/i.test(detail)) {
            throw createServiceError(standardErrorMessage('REGION_UNAVAILABLE', isEn), {
              statusCode: 451,
              errorCode: 'REGION_UNAVAILABLE',
              cause: keyErr
            });
          }
          if (/UPSTREAM_RATE_LIMITED|\b429\b/i.test(detail)) {
            throw createServiceError(standardErrorMessage('UPSTREAM_RATE_LIMITED', isEn), {
              statusCode: 429,
              errorCode: 'UPSTREAM_RATE_LIMITED',
              cause: keyErr
            });
          }
          if (/SESSION_EXPIRED|\b503\b/i.test(detail)) {
            throw createServiceError(standardErrorMessage('SESSION_EXPIRED', isEn), {
              statusCode: 503,
              errorCode: 'SESSION_EXPIRED',
              cause: keyErr
            });
          }
          throw createServiceError(`获取解密密钥失败: ${detail}`, {
            statusCode: 500,
            errorCode: 'DECRYPT_ERROR',
            cause: keyErr
          });
        }
        if (!/^[0-9a-fA-F]{32}$/.test(contentKey)) {
          throw createServiceError('获取解密密钥失败: 返回的密钥格式非法', {
            statusCode: 500,
            errorCode: 'DECRYPT_ERROR'
          });
        }

        // 3. cenc-tool 用真实 Key 解密为标准 m4a（接入 signal 取消传播）
        try {
          await execFileWithSignal(getCencToolPath(), [encOut, contentKey, decOut], {
            timeout: 120000,
            maxBuffer: 10 * 1024 * 1024,
            signal
          });
        } catch (decErr) {
          if (isAbortLikeError(decErr, signal)) throw makeAbortError(signal?.reason || decErr);
          const detail = String(decErr.stderr || decErr.message || '').trim().slice(0, 200);
          throw createServiceError(`CENC 解密失败: ${detail}`, {
            statusCode: 500,
            errorCode: 'DECRYPT_ERROR',
            cause: decErr
          });
        }
        // 加密源已完成使命，立即删除削峰磁盘
        try { await fs.promises.unlink(encOut); } catch {}

        // 4. 兜底校验：三段并发抽样解码（0s / 50% / 结尾前 2s），确保解密后音频全程可解码
        try {
          await assertDecryptedAudioPlayable(decOut, `adamId=${adamId}`, { signal });
        } catch (checkErr) {
          if (isAbortLikeError(checkErr, signal)) throw makeAbortError(signal?.reason || checkErr);
          console.error(`[Cloud-Transfer] 解密校验拒绝交付 adamId=${adamId}: ${checkErr.message}`);
          if (checkErr?.errorCode) throw checkErr;
          throw createServiceError('此歌曲解密校验失败，暂无法转存', {
            statusCode: 500,
            errorCode: 'DECRYPT_ERROR',
            cause: checkErr
          });
        }

        // 5. 保留 decOut 路径直传下一步流式解碎片/注入标签，仅读头部 <=512KiB 抽 dec3，不再整首读回 RAM
        const decStat = await fs.promises.stat(decOut);
        let srcDec3 = null;
        try {
          const head = await readFileHead(decOut);
          const found = extractDec3Box(head);
          if (found && found.length) srcDec3 = Buffer.from(found);
        } catch {}
        tempAudioInputPath = decOut;
        return { filePath: decOut, size: decStat.size, srcDec3 };
      } catch (err) {
        try { await fs.promises.unlink(decOut); } catch {}
        throw err;
      } finally {
        try { await fs.promises.unlink(encOut); } catch {}
      }
    }
    const rawTmpPath = path.join(transferTmpDir, 'defrag_in.m4a');
    tempAudioInputPath = rawTmpPath;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (signal?.aborted) throw makeAbortError(signal.reason);
      try {
        return await downloadUrlToFileWithDec3(targetAudioUrl, rawTmpPath, {
          signal: withAbortSignal(300000),
          extractDec3Box
        });
      } catch (dlErr) {
        try { await fs.promises.unlink(rawTmpPath); } catch {}
        if (isAbortLikeError(dlErr, signal)) throw makeAbortError(signal?.reason || dlErr);
        if (attempt === 0 && isTransientStreamError(dlErr)) {
          console.warn(`[Cloud-Transfer] 音频拉流瞬时中断 (${dlErr.message})，600ms 后自动重试一次...`);
          await sleepWithSignal(600, signal);
          continue;
        }
        if (dlErr?.errorCode) throw dlErr;
        if (isTimeoutError(dlErr)) {
          throw createServiceError(standardErrorMessage('UPSTREAM_TIMEOUT', isEn), {
            statusCode: 504,
            errorCode: 'UPSTREAM_TIMEOUT',
            cause: dlErr
          });
        }
        const httpMatch = /HTTP\s+(\d{3})/.exec(String(dlErr.message || ''));
        if (httpMatch) {
          const code = Number(httpMatch[1]);
          throw classifyUpstreamResponseError({
            status: code,
            msg: dlErr.message,
            isEn
          });
        }
        throw createServiceError(dlErr.message || (isEn ? 'Failed to stream audio' : '获取音频流失败'), {
          statusCode: 502,
          errorCode: 'UPSTREAM_ERROR',
          cause: dlErr
        });
      }
    }
  };
  // 仅下载歌词模式：跳过音频与封面拉流，避免浪费资源
  if (lyricsOnly) {
    fetchAudio = async () => ({ filePath: null, size: 0, srcDec3: null });
  }
  tasks.push(fetchAudio());

  // 封面图抓取 (仅允许 Apple CDN HTTPS，校验魔数并命中 LRU 缓存)
  const fetchCover = async () => {
    if (lyricsOnly) return null;
    if (!meta.coverUrl || !isAllowedCoverUrl(meta.coverUrl)) return null;
    const now = Date.now();
    const cached = getCachedCover(meta.coverUrl, now);
    if (cached) return cached;
    const COVER_MAX_BYTES = 25 * 1024 * 1024;
    // Bounded streaming read: never buffer more than 25 MiB even if the CDN
    // omits/forges Content-Length or keeps sending beyond the limit.
    const readCoverBounded = async (cRes) => {
      const contentLen = Number(cRes.headers.get('content-length') || 0);
      if (contentLen > COVER_MAX_BYTES) return null;
      const body = cRes.body;
      if (!body) return null;
      const reader = body.getReader();
      const chunks = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || !value.byteLength) continue;
          total += value.byteLength;
          if (total > COVER_MAX_BYTES) {
            try { await reader.cancel(); } catch {}
            return null;
          }
          chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
        }
      } finally {
        try { reader.releaseLock(); } catch {}
      }
      if (!chunks.length) return null;
      return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
    };
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const cRes = await fetch(meta.coverUrl, { redirect: 'error', signal: withAbortSignal(8000) });
        if (cRes.ok) {
          const buf = await readCoverBounded(cRes);
          if (!buf) return null;
          const isPng = buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
          const isJpg = buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
          if (!isPng && !isJpg) return null;
          setCachedCover(meta.coverUrl, buf, now);
          return buf;
        }
      } catch (e) {
        if (attempt === 2) console.warn('[Cloud-Transfer] 封面抓取失败:', e.message);
      }
    }
    return null;
  };
  tasks.push(fetchCover());

  // 歌词抓取与多格式/降级解析（translateLyrics / ruby 时带 language=zh-Hans-CN 拉取官方翻译与罗马音）
  /** 给已解析的歌词附加注音行；无罗马音（非日文歌）时原样返回，静默跳过 */
  const applyRuby = (parsed) => {
    if (!shouldRuby || !parsed || !parsed.hasLyrics) return parsed;
    try {
      const lines = parsed.lines && parsed.lines.length ? parsed.lines : [];
      // 无结构化行（纯文本歌词）时按原文行切分，保持可读顺序
      const baseLines = lines.length
        ? lines
        : String(parsed.lrc || parsed.plain || '').split('\n').filter(Boolean).map((raw) => {
            const m = raw.match(/^(\[[^\]]+\])\s*(.*)$/);
            return m ? { key: '', time: m[1], text: m[2], translation: '' } : { key: '', time: '', text: raw, translation: '' };
          });
      const annotated = annotateLyricLines(parsed.ttml, baseLines, chosenRubyMode);
      if (!annotated) return parsed; // 该曲无罗马音：保持原文
      const body = annotated.join('\n');
      // rubyApplied 让后续的简繁转换跳过（注音行交错，逐行转换会破坏上下行对齐）
      return { ...parsed, lrc: body, plain: body, rubyApplied: true };
    } catch (e) {
      console.warn('[Cloud-Transfer] 注音生成失败，降级为原文:', e.message);
      return parsed;
    }
  };

  const fetchLyricsData = async () => {
    if (passedLyrics !== undefined && passedLyrics !== null) {
      if (typeof passedLyrics === 'string' && passedLyrics.trim()) {
        return applyRuby(parseLyrics(passedLyrics));
      }
      return { hasLyrics: false, isDynamic: false, lrc: '', plain: '', ttml: '' };
    }
    if (!adamId) return { hasLyrics: false, isDynamic: false, lrc: '', plain: '', ttml: '' };
    try {
      const needsMeta = shouldTranslateLyrics || shouldRuby;
      const lyricsUrl = `${hookBase}/lyrics/${adamId}${needsMeta ? '?language=zh-Hans-CN' : ''}`;
      const lRes = await fetch(lyricsUrl, { signal: withAbortSignal(16000) });
      if (!lRes.ok) {
        console.log(`[Cloud-Transfer] 歌词接口返回 ${lRes.status} (adamId=${adamId})`);
      }
      if (lRes.ok) {
        const rawTtml = await lRes.text();
        if (!rawTtml || !rawTtml.trim()) {
          console.log(`[Cloud-Transfer] 歌词接口返回空内容 (adamId=${adamId})`);
        }
        let base = null;
        if (shouldTranslateLyrics) {
          base = buildBilingualLrc(rawTtml, 'zh-Hans-CN');
        }
        if (!base) base = parseLyrics(rawTtml);
        return applyRuby(base);
      }
    } catch (e) {
      console.warn('[Cloud-Transfer] 歌词抓取失败:', e.message);
      return { hasLyrics: false, isDynamic: false, lrc: '', plain: '', ttml: '' };
    }
    return { hasLyrics: false, isDynamic: false, lrc: '', plain: '', ttml: '' };
  };
  tasks.push(fetchLyricsData());

  let [rawAudio, coverBuf, lyricsData] = await Promise.all(tasks);
  const tFetch = performance.now();
  console.log(`[Cloud-Transfer] 资源获取完成 (${((tFetch - t0) / 1000).toFixed(2)}s, 音频大小: ${(rawAudio.size / (1024 * 1024)).toFixed(1)}MB)`);

  // ==================== 元数据按用户语言精准分流 (en: 英文标签 / zh: 华语转简中、外语保原名) ====================
  // 拆分多艺人：分隔符本身（, & / feat. ft.）必须一并丢弃，否则会被当成「艺人片段」参与
  // 目录查询，甚至拼出 "A &  feat.  & B" 这种畸形艺人名。
  const splitArtists = (s) => String(s || '')
    .split(/(\s*(?:,|&|\/|feat\.|ft\.)\s*)/i)
    .map((x) => x.trim())
    .filter((x) => x && !/^(?:,|&|\/|feat\.|ft\.)$/i.test(x));
  const hasChinese = (t) => /[\u4e00-\u9fa5]/.test(t || '');
  const hasLatin = (t) => /[a-z]/i.test(t || '');
  const catalogLangFor = (sf, wantEn) => {
    const c = String(sf || 'us').toLowerCase();
    if (wantEn) return (c === 'us' || c === 'jp') ? 'en-US' : 'en-GB';
    if (c === 'hk') return 'zh-Hant-HK';
    if (c === 'tw') return 'zh-Hant-TW';
    if (c === 'cn' || c === 'us') return 'zh-Hans-CN';
    return 'en-GB';
  };

  if (isEn) {
    // 外国用户 (lang=en)：音乐标签一律使用英文 / 原曲罗马化名称，绝不转中文！
    // 若传入的 meta 因源链接来自 cn/hk/tw 而带有汉字，主动按各区支持的英文语言码 (en-US / en-GB) 替换为官方英文标签。
    if (adamId && (hasChinese(meta.title) || hasChinese(meta.artist) || hasChinese(meta.album) || hasChinese(meta.genre))) {
      for (const sf of ['us', 'gb', 'hk', 'tw', 'cn', 'tr']) {
        try {
          const enLang = catalogLangFor(sf, true);
          const enRes = await fetch(`${hookBase}/amp/v1/catalog/${sf}/songs/${adamId}?l=${enLang}`, { signal: withAbortSignal(3000) });
          if (enRes.ok) {
            const enData = await enRes.json();
            const enAttr = enData.data?.[0]?.attributes;
            if (enAttr) {
              if (enAttr.name) meta.title = enAttr.name;
              if (enAttr.artistName) meta.artist = enAttr.artistName;
              if (enAttr.albumName) meta.album = enAttr.albumName;
              if (enAttr.albumArtistName || enAttr.artistName) meta.albumArtist = enAttr.albumArtistName || enAttr.artistName;
              if (enAttr.composerName) meta.composer = enAttr.composerName;
              if (enAttr.genreNames?.length) meta.genre = enAttr.genreNames[0];
              console.log(`[Cloud-Transfer] [EN] Synced English metadata from ${sf.toUpperCase()} (${enLang}): ${meta.artist} - ${meta.title}`);
              if (!hasChinese(meta.title) && !hasChinese(meta.artist)) break;
            }
          }
        } catch {}
      }
    }
  } else {
    // 中文用户 (lang=zh)：
    // 1) 日语曲目：向日区抓取正统日文名
    const isLikelyJapanese = (meta.genre && /j-pop|anime|japanese|アニメ/i.test(meta.genre)) ||
      Boolean(meta.isJapanese) ||
      /[\u3040-\u309F\u30A0-\u30FF]/.test((meta.title || '') + (meta.artist || '') + (meta.album || ''));

    if (adamId && isLikelyJapanese && (!meta.title || !/[\u3040-\u309F\u30A0-\u30FF]/.test(meta.title))) {
      try {
        const jpRes = await fetch(`${hookBase}/amp/v1/catalog/jp/songs/${adamId}?l=ja`, { signal: withAbortSignal(3000) });
        if (jpRes.ok) {
          const jData = await jpRes.json();
          const jAttr = jData.data?.[0]?.attributes;
          if (jAttr) {
            if (jAttr.name) meta.title = jAttr.name;
            if (jAttr.artistName) meta.artist = jAttr.artistName;
            if (jAttr.albumName) meta.album = jAttr.albumName;
            console.log(`[Cloud-Transfer] 成功从日区同步日文原名: ${meta.artist} - ${meta.title}`);
          }
        }
      } catch {}
    }

    // 2) 智能华语元数据嗅探：仅对【确属华语曲目/华语歌手】同步简体中文名，
    //    欧美/古典/印度等外国歌手保持英文原名（杜绝把 Igor Levit 变成「伊戈尔・列维特」、Varun Grover 变成「维伦·格罗弗」）。
    const needZhSync = () => {
      const segs = splitArtists(meta.artist);
      return !hasChinese(meta.title) || !hasChinese(meta.artist) || segs.some((p) => hasLatin(p) && !hasChinese(p));
    };

    if (adamId && needZhSync() && !isLikelyJapanese) {
      for (const sf of ['cn', 'us', 'hk', 'tw']) {
        try {
          const zhLang = catalogLangFor(sf, false);
          const sfRes = await fetch(`${hookBase}/amp/v1/catalog/${sf}/songs/${adamId}?l=${zhLang}`, { signal: withAbortSignal(3000) });
          if (sfRes.ok) {
            const sData = await sfRes.json();
            const sAttr = sData.data?.[0]?.attributes;
            if (sAttr) {
              // 关键守门：若远端歌名不含汉字、audioLocale 非华语，且远端艺人名含外文音译间隔号（· / ・，如「伊戈尔・列维特」「维伦·格罗弗」），
              // 说明这是外国艺人在大中华区的官方音译名，立即终止嗅探，保留英文原名！
              const localeIsZh = /^(zh|cmn|yue|hak|nan)/i.test(sAttr.audioLocale || '');
              const isTransliteratedForeignArtist = !localeIsZh &&
                !isChineseGenre(sAttr.genreNames) &&
                !isChineseGenre(meta.genre) &&
                !hasChinese(sAttr.name) &&
                /[·・]/.test(sAttr.artistName || '');
              if (isTransliteratedForeignArtist) {
                break;
              }

              let updated = false;
              if (!hasChinese(meta.title) && sAttr.name && hasChinese(sAttr.name)) {
                meta.title = toSimplifiedChinese(sAttr.name);
                updated = true;
              }
              const curSegs = splitArtists(meta.artist);
              const curArtistNeedsZh = curSegs.some((p) => hasLatin(p) && !hasChinese(p));
              // 艺人名：按片段逐个替换，只补纯英文的片段，中文片段原样保留
              if (curArtistNeedsZh && sAttr.artistName && hasChinese(sAttr.artistName)) {
                const remoteSegs = splitArtists(sAttr.artistName);
                if (remoteSegs.length === curSegs.length) {
                  const merged = curSegs.map((seg, i) => {
                    if (hasLatin(seg) && !hasChinese(seg)) {
                      const cand = remoteSegs[i];
                      return cand && hasChinese(cand) ? cand : seg;
                    }
                    return seg;
                  });
                  const mergedName = normalizeArtistName(merged.join(' & '));
                  if (mergedName !== meta.artist) {
                    meta.artist = mergedName;
                    if (!hasChinese(meta.albumArtist)) meta.albumArtist = mergedName;
                    updated = true;
                  }
                } else if (!hasChinese(meta.artist)) {
                  meta.artist = normalizeArtistName(toSimplifiedChinese(sAttr.artistName));
                  if (!hasChinese(meta.albumArtist)) meta.albumArtist = meta.artist;
                  updated = true;
                }
              }
              if (sAttr.albumName && (!meta.album || !hasChinese(meta.album)) && hasChinese(sAttr.albumName)) {
                meta.album = toSimplifiedChinese(sAttr.albumName);
                updated = true;
              }
              if (updated) {
                console.log(`[Cloud-Transfer] 成功从 ${sf.toUpperCase()} 华语区同步正统中文元数据: ${meta.artist} - ${meta.title}`);
                if (!needZhSync() && hasChinese(meta.album)) {
                  break;
                }
              }
            }
          }
        } catch {}
      }
    }

    // 3) 华语艺人别名规范化 + 繁简转换（仅中文模式下执行）
    if (meta.artist) meta.artist = normalizeArtistName(meta.artist);
    if (meta.albumArtist) meta.albumArtist = normalizeArtistName(meta.albumArtist || meta.artist);
    if (meta.composer) meta.composer = normalizeArtistName(meta.composer);
    if (meta.title) meta.title = toSimplifiedChinese(meta.title);
    if (meta.album) meta.album = toSimplifiedChinese(meta.album);
    if (meta.genre) meta.genre = toSimplifiedChinese(meta.genre);
    if (meta.copyright) meta.copyright = toSimplifiedChinese(meta.copyright);
    if (lyricsData.hasLyrics) {
      const hasRuby = shouldRuby && lyricsData.rubyApplied;
      const isZhPair = shouldTranslateLyrics && lyricsData.lines?.some((l) => l.translation);
      if (!hasRuby && !isZhPair) {
        if (lyricsData.lrc) lyricsData.lrc = toSimplifiedChinese(lyricsData.lrc);
        if (lyricsData.plain) lyricsData.plain = toSimplifiedChinese(lyricsData.plain);
        if (lyricsData.ttml) lyricsData.ttml = toSimplifiedChinese(lyricsData.ttml);
      }
    }
  }

  // 计算内嵌歌词（支持不内嵌，无动态歌词自动降级为纯文本内嵌；chosenLyricsFormat==='ttml' 时内嵌 TTML 原文）
  let embedLyricsText = '';
  if (shouldEmbedLyrics && lyricsData.hasLyrics && !lyricsOnly) {
    if (chosenLyricsFormat === 'ttml' && lyricsData.ttml) {
      embedLyricsText = lyricsData.ttml;
    } else {
      embedLyricsText = lyricsData.isDynamic ? lyricsData.lrc : lyricsData.plain;
    }
  }

  // 3. 标签注入
  // 文件名由用户模板决定（{artist} - {title} 为默认，与历史行为一致）；
  // 音频、外置歌词、压缩包共用同一套变量。
  const nameStem = renderNameTemplate(nameTemplate, meta, quality);
  const standardM4aName = `${nameStem}.m4a`;

  // 准备外挂独立歌词文件 (支持多格式：主文件 + extraLyrics 附加格式)
  const buildLyricsFile = (fmt) => {
    if (fmt === 'ttml' && lyricsData.ttml) {
      return {
        filename: `${nameStem}.ttml`,
        content: lyricsData.ttml,
        mime: 'application/xml;charset=utf-8'
      };
    }
    if (fmt === 'lrc' && lyricsData.lrc) {
      return {
        filename: `${nameStem}.lrc`,
        content: lyricsData.lrc,
        mime: 'text/plain;charset=utf-8'
      };
    }
    return null;
  };

  let lyricsFilename = null;
  let lyricsContent = null;
  let lyricsMime = 'text/plain;charset=utf-8';
  /** 额外外置歌词文件（与主文件同时交付，如 .lrc + .ttml 并存） */
  const extraLyrics = [];
  if (saveLyricsFormats.length > 0 && !lyricsData.hasLyrics) {
    console.log(`[Cloud-Transfer] 未取到歌词，跳过外置歌词文件 (title=${meta.title || ''})`);
  }
  if (lyricsData.hasLyrics && saveLyricsFormats.length > 0) {
    // 主文件 = 用户显式勾选的首选外置格式；未勾选任何外置格式时一律不外发文件
    const primary = buildLyricsFile(saveLyricsFormats[0]);
    if (primary) {
      lyricsFilename = primary.filename;
      lyricsContent = primary.content;
      lyricsMime = primary.mime;
    }
    // 额外文件 = saveLyricsFormats 中其余格式
    const extraFmts = saveLyricsFormats.slice(1);
    for (const fmt of extraFmts) {
      const f = buildLyricsFile(fmt);
      if (f && f.filename !== lyricsFilename) extraLyrics.push(f);
    }
  }

  // 仅下载歌词早退：跳过音频标签注入/解碎片/上传，只返回歌词文件产物（音频拉流已在入口跳过）
  if (lyricsOnly) {
    const lyricsFiles = [];
    if (lyricsFilename && lyricsContent) lyricsFiles.push({ filename: lyricsFilename, content: lyricsContent, mime: lyricsMime });
    for (const f of extraLyrics) lyricsFiles.push({ filename: f.filename, content: f.content, mime: f.mime });
    if (!lyricsFiles.length) {
      throw new Error('无歌词可下载（纯音乐或地区无歌词资源）');
    }
    return {
      lyricsOnly: true,
      lyricsFiles,
      artist: meta.artist || '',
      title: meta.title || '',
      album: meta.album || ''
    };
  }

  const mp4Tags = {
    title: meta.title || '',
    artist: meta.artist || '',
    album: meta.album || '',
    albumArtist: meta.albumArtist || meta.artist || '',
    date: meta.releaseDate || meta.date || meta.year || '',
    genre: meta.genre || '',
    composer: meta.composer || '',
    copyright: meta.copyright || '',
    lyrics: embedLyricsText || '',
    trackNumber: meta.trackNumber,
    totalTracks: meta.totalTracks,
    discNumber: meta.discNumber,
    totalDiscs: meta.totalDiscs,
    cover: coverBuf
  };

  /** 流式解碎片 + 只读头部 moov 三合一修补，直接输出到目标路径（绝不把 mdat 读进 RAM） */
  const renderFinalAudioToPath = async (destPath) => {
    const tProc0 = performance.now();
    const res = await defragAndTagMp4File(rawAudio.filePath, destPath, {
      srcDec3: rawAudio.srcDec3,
      tags: mp4Tags,
      restoreAtmosDec3,
      stripBitrateBox,
      tagMp4,
      validateDefragged,
      tmpDir: transferTmpDir,
      unlinkInputAfterFfmpeg: true
    });
    tempAudioInputPath = null;
    const tProc1 = performance.now();
    console.log(`[Cloud-Transfer] 流式解碎片与标签注入完成 (${((tProc1 - tProc0) / 1000).toFixed(3)}s, 大小: ${(res.size / (1024 * 1024)).toFixed(1)}MB, 内嵌歌词: ${embedLyricsText ? '已写入' : '无/跳过'})`);
    return res;
  };

  // 4. 上传模式判定 (ZIP 打包上传 或 直接文件流上传)
  // 4.1 批处理会话模式 (支持全辑归集为单 .zip 压缩包)
  if (batchId) {
    const sessionDir = safeSessionDir;
    await fs.promises.mkdir(sessionDir, { recursive: true });

    // 音频异步排他占位 (wx) + 流式直写最终目标，彻底消除并发同名覆盖与主线程 writeFileSync 阻塞
    const trackPrefix = meta.trackNumber ? `${String(meta.trackNumber).padStart(2, '0')}. ` : '';
    const written = await allocateExclusivePath(sessionDir, standardM4aName, trackPrefix);
    try {
      await renderFinalAudioToPath(written.filePath);
    } catch (writeErr) {
      try { await fs.promises.unlink(written.filePath); } catch {}
      throw writeErr;
    }
    const finalM4aName = written.fileName;
    // 歌词文件与音频严格同名（仅扩展名不同）：
    // 批量歌单里经常出现同名曲目（伴奏版/Live 版/重录版），只靠「艺人 - 歌名」
    // 无法判断这份歌词属于哪一首，所以这里沿用音频最终用的前缀。
    let finalLyricsName = lyricsFilename
      ? `${written.prefix}${lyricsFilename}`
      : lyricsFilename;
    if (written.collisionSeq > 0) {
      // 序号前缀拼接后仍可能重名（如曲目号相同），歌词名也走一次唯一化
      if (finalLyricsName) {
        const audioExt = path.extname(finalM4aName);
        const audioStem = finalM4aName.slice(0, finalM4aName.length - audioExt.length);
        const lyrExt = path.extname(finalLyricsName);
        finalLyricsName = `${audioStem}${lyrExt}`;
      }
      console.log(`[Cloud-Transfer] ⚠️ 检测到同名曲目，已自动重命名避免覆盖: ${finalM4aName}`);
    }

    if (finalLyricsName && lyricsContent) {
      const saved = await writeTextExclusiveAsync(sessionDir, finalLyricsName, lyricsContent, trackPrefix);
      console.log(`[Cloud-Transfer] 缓存歌词: ${saved.fileName} 到 session: ${batchId}`);
    }
    for (const extra of extraLyrics) {
      let extraName;
      if (finalM4aName) {
        const audioExt = path.extname(finalM4aName);
        const audioStem = finalM4aName.slice(0, finalM4aName.length - audioExt.length);
        extraName = `${audioStem}${path.extname(extra.filename)}`;
      } else {
        extraName = `${trackPrefix}${extra.filename}`;
      }
      const savedExtra = await writeTextExclusiveAsync(sessionDir, extraName, extra.content, trackPrefix);
      console.log(`[Cloud-Transfer] 缓存歌词(附加): ${savedExtra.fileName} 到 session: ${batchId}`);
    }

    // 若非最后一首曲目，缓存后快速返回，不浪费上传时间
    if (!isLastTrack) {
      const tEnd = performance.now();
      console.log(`[Cloud-Transfer] ✔ 批处理就绪: ${finalM4aName} (耗时: ${((tEnd - t0) / 1000).toFixed(2)}s)`);
      return {
        queued: true,
        fileName: finalM4aName,
        qualityName: chosenFormatName,
        qualityFallback: qualityFallback || undefined,
        elapsedMs: Math.round(tEnd - t0)
      };
    }

    // 最后一首曲目：复用同一收尾打包与自动分卷上传函数
    console.log(`[Cloud-Transfer] 最后一首曲目已就绪，正在将全辑打包为 .zip 压缩包...`);
    return finalizeBatchSession({
      batchId,
      sessionDir,
      zipFilename,
      zipTemplate,
      meta,
      quality,
      totalFilesHint: (await fs.promises.readdir(sessionDir)).length,
      failedTracks,
      noUpload,
      splitMaxMB: Number(body.splitMaxMB || 0),
      folderId,
      token,
      signal,
      chosenFormatName,
      qualityFallback,
      isEn,
      t0
    });
  }

  // 4.2 单曲压缩模式 (可选将单曲与对应歌词打包为单个 .zip 上传)
  if (zip) {
    // Persistent outputs (noUpload mode returns these paths to the caller) must
    // live outside transferTmpDir; mkdtemp gives a private unpredictable dir.
    const singleDir = await fs.promises.mkdtemp(path.join(workTmpDir, 'am_single_'));
    try {
      await renderFinalAudioToPath(path.join(singleDir, standardM4aName));

      if (lyricsFilename && lyricsContent) {
        await fs.promises.writeFile(path.join(singleDir, lyricsFilename), lyricsContent, 'utf8');
      }
      for (const extra of extraLyrics) {
        if (extra.filename === lyricsFilename) continue;
        await fs.promises.writeFile(path.join(singleDir, extra.filename), extra.content, 'utf8');
      }
    } catch (prepErr) {
      try { await fs.promises.rm(singleDir, { recursive: true, force: true }); } catch {}
      throw prepErr;
    }

    const rawSingleZip = `${renderZipTemplate(zipTemplate, meta, quality, 1)}.zip`;
    const finalZipName = sanitizeFilename(isEn ? rawSingleZip : toSimplifiedChinese(rawSingleZip));

    if (noUpload) {
      const zipFilePath = `${singleDir}.zip`;
      try {
        await packZipFolder(singleDir, zipFilePath);
      } catch (err) {
        try { await fs.promises.rm(singleDir, { recursive: true, force: true }); } catch {}
        try { await fs.promises.rm(zipFilePath, { force: true }); } catch {}
        throw err;
      }
      try { await fs.promises.rm(singleDir, { recursive: true, force: true }); } catch {}
      const zipStat = await fs.promises.stat(zipFilePath);
      const tEnd = performance.now();
      console.log(`[Cloud-Transfer] 📦 单曲 ZIP 本地就绪: ${finalZipName} (大小: ${(zipStat.size / (1024 * 1024)).toFixed(1)}MB, 耗时: ${((tEnd - t0) / 1000).toFixed(2)}s)`);
      return {
        local: true,
        isZip: true,
        zipFilePath,
        zipFileName: finalZipName,
        fileSize: zipStat.size,
        artist: meta.artist || '',
        title: meta.title || '',
        album: meta.album || '',
        albumArtist: meta.albumArtist || '',
        qualityName: chosenFormatName,
        qualityFallback: qualityFallback || undefined,
        duration: meta.durationInMillis ? Math.round(meta.durationInMillis / 1000) : 0,
        elapsedMs: Math.round(tEnd - t0)
      };
    }

    try {
      const upData = await uploadZipStreamToGofile(singleDir, null, finalZipName, {
        folderId,
        token,
        timeoutMs: 180000,
        signal
      });
      const tEnd = performance.now();
      console.log(`[Cloud-Transfer] 🎉 单曲 ZIP 零落盘转存完成! 总耗时: ${((tEnd - t0) / 1000).toFixed(2)}s, 链接: ${upData.downloadPage}`);
      return {
        downloadPage: upData.downloadPage,
        folderId: upData.parentFolder || folderId,
        guestToken: upData.guestToken || token,
        fileId: upData.fileId,
        fileName: finalZipName,
        isZip: true,
        qualityName: chosenFormatName,
        qualityFallback: qualityFallback || undefined,
        elapsedMs: Math.round(tEnd - t0)
      };
    } finally {
      try { await fs.promises.rm(singleDir, { recursive: true, force: true }); } catch {}
    }
  }

  // 4.2.5 本地处理模式 (免上传至 Gofile，供 Telegram Bot 或内网其他服务直接取用)
  if (noUpload) {
    const targetDir = safeOutputDir || await fs.promises.mkdtemp(path.join(workTmpDir, 'am_tg_'));
    await fs.promises.mkdir(targetDir, { recursive: true });
    const audioFilePath = path.join(targetDir, standardM4aName);
    const audioOut = await renderFinalAudioToPath(audioFilePath);

    let lrcFilePath = null;
    if (lyricsFilename && lyricsContent) {
      lrcFilePath = path.join(targetDir, lyricsFilename);
      await fs.promises.writeFile(lrcFilePath, lyricsContent, 'utf8');
    }
    const extraLyricsPaths = [];
    for (const extra of extraLyrics) {
      if (extra.filename === lyricsFilename) continue;
      const ep = path.join(targetDir, extra.filename);
      await fs.promises.writeFile(ep, extra.content, 'utf8');
      extraLyricsPaths.push(ep);
    }

    let thumbFilePath = null;
    if (coverBuf && coverBuf.length > 0) {
      const coverRawPath = path.join(targetDir, 'cover_raw.jpg');
      thumbFilePath = path.join(targetDir, 'thumb.jpg');
      try {
        await fs.promises.writeFile(coverRawPath, coverBuf);
        // 使用 ffmpeg 压缩为标准 320x320 JPEG 缩略图 (Telegram Bot 官方规范：JPEG, <=320x320, <=200KB)
        await execFileWithSignal('ffmpeg', [
          '-y',
          '-v', 'error',
          '-i', coverRawPath,
          '-vf', 'scale=320:320:force_original_aspect_ratio=decrease',
          '-q:v', '2',
          thumbFilePath
        ], { timeout: 10000, signal });
      } catch (thumbErr) {
        console.warn('[Cloud-Transfer] 生成封面缩略图失败:', thumbErr.message);
        thumbFilePath = null;
      } finally {
        try { await fs.promises.rm(coverRawPath, { force: true }); } catch {}
      }
    }

    await makeLocalShareReadable(targetDir, [audioFilePath, lrcFilePath, thumbFilePath, ...extraLyricsPaths]);

    const tEnd = performance.now();
    console.log(`[Cloud-Transfer] 🎧 本地就绪: ${standardM4aName} (大小: ${(audioOut.size / (1024 * 1024)).toFixed(1)}MB, 缩略图: ${thumbFilePath ? '就绪' : '无'}, 耗时: ${((tEnd - t0) / 1000).toFixed(2)}s)`);

    return {
      local: true,
      audioFilePath,
      lrcFilePath,
      thumbFilePath,
      fileName: standardM4aName,
      lyricsFileName: lyricsFilename,
      extraLyricsFiles: extraLyrics.map((f) => ({ filename: f.filename, mime: f.mime })),
      fileSize: audioOut.size,
      artist: meta.artist || '',
      title: meta.title || '',
      album: meta.album || '',
      albumArtist: meta.albumArtist || '',
      qualityName: chosenFormatName,
      qualityFallback: qualityFallback || undefined,
      duration: meta.durationInMillis ? Math.round(meta.durationInMillis / 1000) : 0,
      coverUrl: meta.coverUrl || '',
      elapsedMs: Math.round(tEnd - t0)
    };
  }

  // 4.3 常规单文件上传至 Gofile (统一经 uploadFileToGofile 享受节点失效自动重选与非 JSON 防护)
  const tmpUploadDir = path.join(transferTmpDir, 'upload');
  let resultData = {};
  let currentParentFolder = folderId;
  let currentGuestToken = token;
  try {
    await fs.promises.mkdir(tmpUploadDir, { recursive: true });
    const audioPath = path.join(tmpUploadDir, standardM4aName);
    await renderFinalAudioToPath(audioPath);
    resultData = await uploadFileToGofile(audioPath, standardM4aName, {
      folderId,
      token,
      timeoutMs: 120000,
      mimeType: 'audio/mp4',
      signal
    });
    currentParentFolder = resultData.parentFolder || folderId;
    currentGuestToken = resultData.guestToken || token;

    // 5. 可选: 上传独立歌词文件到同一文件夹（主文件 + 附加格式）
    if (lyricsFilename && lyricsContent) {
      try {
        const lrcPath = path.join(tmpUploadDir, lyricsFilename);
        await fs.promises.writeFile(lrcPath, lyricsContent, 'utf8');
        await uploadFileToGofile(lrcPath, lyricsFilename, {
          folderId: currentParentFolder,
          token: currentGuestToken,
          timeoutMs: 15000,
          mimeType: lyricsMime,
          signal
        });
        console.log(`[Cloud-Transfer] 同步上传独立歌词: ${lyricsFilename}`);
      } catch (e) {
        if (isAbortLikeError(e, signal)) throw makeAbortError(signal?.reason || e);
        console.warn('[Cloud-Transfer] 歌词上传异常:', e.message);
      }
    }
    for (const extra of extraLyrics) {
      if (extra.filename === lyricsFilename) continue;
      try {
        const extraPath = path.join(tmpUploadDir, extra.filename);
        await fs.promises.writeFile(extraPath, extra.content, 'utf8');
        await uploadFileToGofile(extraPath, extra.filename, {
          folderId: currentParentFolder,
          token: currentGuestToken,
          timeoutMs: 15000,
          mimeType: extra.mime,
          signal
        });
        console.log(`[Cloud-Transfer] 同步上传独立歌词(附加): ${extra.filename}`);
      } catch (e) {
        if (isAbortLikeError(e, signal)) throw makeAbortError(signal?.reason || e);
        console.warn('[Cloud-Transfer] 附加歌词上传异常:', e.message);
      }
    }
  } finally {
    try { await fs.promises.rm(tmpUploadDir, { recursive: true, force: true }); } catch {}
  }

  const tEnd = performance.now();
  console.log(`[Cloud-Transfer] 🎉 转存完成! 总耗时: ${((tEnd - t0) / 1000).toFixed(2)}s, 链接: ${resultData.downloadPage}`);

  return {
    downloadPage: resultData.downloadPage,
    folderId: currentParentFolder,
    guestToken: currentGuestToken,
    fileId: resultData.fileId,
    fileName: standardM4aName,
    qualityName: chosenFormatName,
    qualityFallback: qualityFallback || undefined,
    elapsedMs: Math.round(tEnd - t0)
  };
  } finally {
    if (tempAudioInputPath) {
      try { await fs.promises.unlink(tempAudioInputPath); } catch {}
    }
    if (transferTmpDir) {
      try {
        await fs.promises.rm(transferTmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } catch {}
    }
  }
}

/* ==================== 全局顺序排队调度器 (Global Sequential FIFO Queue) ==================== */

class GlobalTransferQueue {
  constructor(concurrency = 1) {
    this.concurrency = concurrency;
    this.queue = [];
    this.activeCount = 0;
  }

  get status() {
    const now = Date.now();
    return {
      active: this.activeCount,
      waiting: this.queue.length,
      concurrency: this.concurrency,
      // 队列头部任务的简要信息，供前端/TG 提示「前面还有什么在跑」
      running: this.queue.length
        ? this.queue.slice(0, 3).map((it) => ({
            name: it.meta.name || 'Transfer',
            source: it.meta.source || 'WebUI',
            waitingSec: Math.round((now - it.enqueuedAt) / 1000)
          }))
        : []
    };
  }

  enqueue(taskFn, meta = {}) {
    const signal = meta.signal;
    if (signal?.aborted) {
      return Promise.reject(signal.reason || new Error('Task aborted before queueing'));
    }
    return new Promise((resolve, reject) => {
      const taskItem = {
        taskFn,
        meta,
        resolve,
        reject,
        enqueuedAt: Date.now(),
        abortCleanup: null
      };
      if (signal) {
        const onAbort = () => {
          const idx = this.queue.indexOf(taskItem);
          if (idx !== -1) {
            this.queue.splice(idx, 1);
            reject(signal.reason || new Error('Client disconnected while queued'));
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
        taskItem.abortCleanup = () => signal.removeEventListener('abort', onAbort);
      }
      this.queue.push(taskItem);
      console.log(`[Queue] 任务入队: ${meta.name || '未知任务'} (等待排队中: ${this.queue.length}, 正在执行: ${this.activeCount})`);
      this._processNext();
    });
  }

  async _processNext() {
    if (this.activeCount >= this.concurrency || this.queue.length === 0) {
      return;
    }

    const item = this.queue.shift();
    if (item.abortCleanup) item.abortCleanup();
    if (item.meta.signal?.aborted) {
      item.reject(item.meta.signal.reason || new Error('Task aborted while queued'));
      setImmediate(() => this._processNext());
      return;
    }
    this.activeCount++;
    const waitTime = ((Date.now() - item.enqueuedAt) / 1000).toFixed(1);
    console.log(`[Queue] ▶ 调度出队执行: ${item.meta.name || '任务'} (排队耗时: ${waitTime}s, 队列剩余: ${this.queue.length})`);

    try {
      const result = await item.taskFn();
      item.resolve(result);
    } catch (err) {
      item.reject(err);
    } finally {
      this.activeCount--;
      if (this.activeCount === 0) collectGarbageAfterBurst();
      setImmediate(() => this._processNext());
    }
  }
}

/// 任务波峰结束后提示 V8 尽快回收 Buffer/WASM 等外部内存（需 `--expose-gc`）
function collectGarbageAfterBurst() {
  if (typeof global.gc !== 'function') return;
  const rss = process.memoryUsage().rss;
  if (rss < 512 * 1024 * 1024) return;
  setImmediate(() => {
    const before = process.memoryUsage().rss;
    try { global.gc(); } catch { return; }
    const after = process.memoryUsage().rss;
    if (before - after > 32 * 1024 * 1024) {
      console.log(`[GC] 队列空闲回收内存: ${(before / 1048576).toFixed(0)}MB -> ${(after / 1048576).toFixed(0)}MB`);
    }
  });
}

// 全局排队调度器，并发默认为 2（支持环境变量 CLOUD_CONCURRENCY 配置），兼顾极速下载与服务器负载
const CLOUD_CONCURRENCY = parseInt(process.env.CLOUD_CONCURRENCY || '2', 10);
const globalQueue = new GlobalTransferQueue(CLOUD_CONCURRENCY);

// ==================== Web 访问防刷限流器 (支持环境变量白名单配置) ====================
function normalizeIp(ip) {
  const s = String(ip || '').trim();
  return s.startsWith('::ffff:') ? s.slice(7) : s;
}

const REMOTE_OWNER_IPS = new Set(
  (process.env.OWNER_IPS ? process.env.OWNER_IPS.split(',').map(s => normalizeIp(s)) : [])
    .filter(ip => ip && ip !== '127.0.0.1' && ip !== '::1' && ip !== 'localhost')
);
const webIpLimitMap = new Map(); // ip -> { count, resetAt, dailyCount, dailyResetAt, dailyDate }
// 整单额度预留台账：`${clientIp}|${batchId}` -> { reserved, consumed, inflight, createdAt, dateStr }
const webBatchQuotaLedger = new Map();
// /api/quota/consume 预留凭据：reservationId -> { ip, tracks, refunded, createdAt, dateStr }
const quotaReservations = new Map();
// 批次归属表：batchId -> { ip, privileged, createdAt }
// batchId（album_xxx_<毫秒>）可被枚举猜测，finalize / cancel 必须校验归属，
// 否则任何人猜到 batchId 就能取走别人的下载链接、删除别人的会话目录。
const webBatchOwners = new Map();
const BATCH_OWNER_TTL_MS = 6 * 60 * 60 * 1000; // 6 小时（会话本身 2 小时过期，归属记录留更久）

// 批量转存结果缓存：`${clientIp}|${batchId}` -> { downloadPage, folderId, guestToken, partCount, ... }
const webBatchResultCache = new Map();
const BATCH_RESULT_TTL_MS = 2 * 60 * 60 * 1000; // 2 小时

// 定期清理过期的 IP 限流记录、预留凭据与孤儿配额台账，防止长期运行内存累积
setInterval(() => {
  const now = Date.now();
  for (const [ip, rec] of webIpLimitMap.entries()) {
    if (now > rec.dailyResetAt + 60 * 60 * 1000) {
      webIpLimitMap.delete(ip);
    }
  }
  for (const [key, led] of webBatchQuotaLedger.entries()) {
    if (!led.createdAt || now - led.createdAt > 2 * 60 * 60 * 1000) {
      const ip = key.split('|')[0];
      if (ip && led.reserved > led.consumed) {
        try { refundWebQuota(ip, led.reserved - led.consumed, led.dateStr); } catch {}
      }
      webBatchQuotaLedger.delete(key);
    }
  }
  for (const [batchId, owner] of webBatchOwners.entries()) {
    if (!owner.createdAt || now - owner.createdAt > BATCH_OWNER_TTL_MS) {
      webBatchOwners.delete(batchId);
    }
  }
  for (const [rid, rec] of quotaReservations.entries()) {
    if (!rec.createdAt || now - rec.createdAt > 24 * 60 * 60 * 1000) {
      quotaReservations.delete(rid);
    }
  }
  for (const [key, rec] of webBatchResultCache.entries()) {
    if (!rec.createdAt || now - rec.createdAt > 2 * 60 * 60 * 1000) {
      webBatchResultCache.delete(key);
    }
  }
}, 60 * 60 * 1000).unref();

function nextBeijingMidnight() {
  // 计算下一个北京时间 (UTC+8) 00:00 的毫秒时间戳，用于每日配额到点精确重置
  const now = Date.now();
  const bjOffsetMs = 8 * 3600 * 1000;
  const bjNow = new Date(now + bjOffsetMs);
  const y = bjNow.getUTCFullYear();
  const m = bjNow.getUTCMonth();
  const d = bjNow.getUTCDate();
  const nextBjMidnightUtc = Date.UTC(y, m, d + 1) - bjOffsetMs;
  return nextBjMidnightUtc > now ? nextBjMidnightUtc : now + 86400000;
}

// 网页端每日总配额（单位：曲目数）。单曲 / 专辑 / 歌单全部合并计入同一个池子。
const WEB_DAILY_TRACK_QUOTA = parseInt(process.env.WEB_DAILY_TRACK_QUOTA || '200', 10);

/** 判断是否为本机直连（无任何反向代理转发头），供 tg-bot 与本地运维调用独占 */
function isDirectLoopback(req) {
  const remote = normalizeIp(req?.socket?.remoteAddress);
  if (remote !== '127.0.0.1' && remote !== '::1') return false;
  if (req?.headers?.['x-forwarded-for'] || req?.headers?.['x-real-ip']) return false;
  return true;
}

function getClientIp(req) {
  const remote = normalizeIp(req?.socket?.remoteAddress || '127.0.0.1');
  const isLoopbackProxy = remote === '127.0.0.1' || remote === '::1';
  if (isLoopbackProxy) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
      // 取最右侧非空节点（由可信本地反代追加的真实客户端地址），防止客户端伪造最左侧头
      const parts = xff.split(',').map(s => normalizeIp(s)).filter(Boolean);
      if (parts.length) return parts[parts.length - 1];
    }
    const xri = req.headers['x-real-ip'];
    if (typeof xri === 'string' && xri.trim()) {
      return normalizeIp(xri);
    }
  }
  return remote || '127.0.0.1';
}

/** 首次见到 batchId 时登记归属（已登记则不覆盖，防止后来者抢占） */
function rememberBatchOwner(batchId, clientIp, privileged = false) {
  if (!batchId) return;
  if (webBatchOwners.has(batchId)) return;
  webBatchOwners.set(batchId, { ip: clientIp, privileged: Boolean(privileged), createdAt: Date.now() });
}

/**
 * 批次归属校验：
 * - 特权调用（本机直连 tg-bot / 站长 IP / ADMIN_KEY）一律放行，绝不破坏 tg-bot 的 album_* 批量流程；
 * - 其余请求必须与首次登记归属的 clientIp 一致；
 * - 归属记录丢失（服务重启）时，若该 IP 在同一 batchId 上仍有额度台账，视为合法归属并补登记；
 * - 其余情况一律拒绝（调用方统一返回 403，不透露该 batchId 是否存在）。
 */
function isBatchOwnedByClient(batchId, clientIp, privileged = false, req = null) {
  if (!batchId) return false;
  if (privileged || (req && isDirectLoopback(req))) return true;
  const owner = webBatchOwners.get(batchId);
  if (owner) return owner.ip === clientIp;
  if (webBatchQuotaLedger.has(`${clientIp}|${batchId}`)) {
    webBatchOwners.set(batchId, { ip: clientIp, privileged: Boolean(privileged), createdAt: Date.now() });
    return true;
  }
  return false;
}

function isValidAdminKey(adminKeyHeader) {
  const secret = (process.env.ADMIN_KEY || '').trim();
  const provided = String(adminKeyHeader || '').trim();
  if (!secret || !provided) return false;
  const a = Buffer.from(secret, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * 特权判定：本机直连（无转发头） / 站长静态 IP 精确匹配 / 非空 ADMIN_KEY 常量时间校验。
 */
function isPrivilegedClient(clientIp, adminKeyHeader, req = null) {
  if (req ? isDirectLoopback(req) : (clientIp === '127.0.0.1' || clientIp === '::1')) {
    return true;
  }
  if (REMOTE_OWNER_IPS.has(normalizeIp(clientIp))) {
    return true;
  }
  return isValidAdminKey(adminKeyHeader);
}

/** 北京时间日期桶标识 YYYY-MM-DD：把「预留」与「退款」绑定到同一天，跨天退款直接丢弃 */
function beijingDateStr(ts = Date.now()) {
  return new Date(ts + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

/** 取（并按需重置）每日额度记录；dailyDate 标记当前 dailyCount 所属的北京日期桶 */
function getDailyRecord(clientIp) {
  const now = Date.now();
  let rec = webIpLimitMap.get(clientIp);
  if (!rec) {
    rec = { count: 0, resetAt: now + 60000, dailyCount: 0, dailyResetAt: nextBeijingMidnight(), dailyDate: beijingDateStr(now) };
    webIpLimitMap.set(clientIp, rec);
  }
  if (now > rec.resetAt) {
    rec.count = 0;
    rec.resetAt = now + 60000;
  }
  if (now > rec.dailyResetAt || !rec.dailyDate) {
    rec.dailyCount = 0;
    rec.dailyResetAt = nextBeijingMidnight();
    rec.dailyDate = beijingDateStr(now);
  }
  return rec;
}

/** 只读查询剩余额度 */
function getWebQuota(clientIp) {
  const rec = getDailyRecord(clientIp);
  return {
    used: rec.dailyCount,
    max: WEB_DAILY_TRACK_QUOTA,
    remaining: Math.max(0, WEB_DAILY_TRACK_QUOTA - rec.dailyCount)
  };
}

/**
 * 开跑前一次性预留整单额度（原子操作）。额度不足直接返回 ok=false，调用方必须在此中止、
 * 绝不触发任何下载，避免跑一半才发现不够、白烧带宽和用户时间。
 */
function reserveWebQuota(clientIp, tracks, isEn = false) {
  const count = Math.max(0, Math.floor(Number(tracks) || 0));
  const rec = getDailyRecord(clientIp);
  const remaining = Math.max(0, WEB_DAILY_TRACK_QUOTA - rec.dailyCount);
  if (count > remaining) {
    return {
      ok: false,
      reserved: false,
      used: rec.dailyCount,
      max: WEB_DAILY_TRACK_QUOTA,
      remaining,
      error: isEn
        ? `⚠️ Daily transfer quota insufficient: this request needs ${count} tracks, only ${remaining} left today (daily limit ${WEB_DAILY_TRACK_QUOTA}, used ${rec.dailyCount}). Download cancelled without consuming quota. Resets at 00:00 UTC+8.`
        : `⚠️ 今日转存配额不足：本单共 ${count} 首，今日仅剩 ${remaining} 首 (每日上限 ${WEB_DAILY_TRACK_QUOTA} 首，已用 ${rec.dailyCount} 首)。已取消下载，未消耗任何额度。配额将在明日北京时间 00:00 重置。`
    };
  }
  rec.dailyCount += count;
  return { ok: true, reserved: true, reservedCount: count, used: rec.dailyCount, max: WEB_DAILY_TRACK_QUOTA, remaining: WEB_DAILY_TRACK_QUOTA - rec.dailyCount, dateStr: beijingDateStr() };
}

/**
 * 预留了但未实际消耗时退回，避免误伤用户。
 * dateStr：本次预留所属的北京日期桶。跨天（预留在昨天、退款落在今天）时直接丢弃退款，
 * 绝不扣减/填补新一天的额度桶，否则用户昨天失败的一单会平白吃掉今天的额度。
 */
function refundWebQuota(clientIp, tracks, dateStr = null) {
  const refund = Math.max(0, Math.floor(Number(tracks) || 0));
  if (!refund) return 0;
  const rec = getDailyRecord(clientIp);
  const bucket = rec.dailyDate || beijingDateStr();
  if (dateStr && String(dateStr) !== bucket) {
    console.warn(`[WebQuota] 跨天退款已丢弃: ip=${clientIp} 预留日=${dateStr} 当前桶=${bucket} 数量=${refund}`);
    return 0;
  }
  const applied = Math.min(refund, rec.dailyCount);
  rec.dailyCount = Math.max(0, rec.dailyCount - refund);
  return applied;
}

function checkWebRateLimit(clientIp, adminKeyHeader, isEn = false, req = null) {
  // 1. 特权（本机直连 / 站长 IP / 管理员 Key）-> 100% 豁免放行
  if (isPrivilegedClient(clientIp, adminKeyHeader, req)) {
    return { ok: true, isOwner: true };
  }

  // 2. 公网访客：仅做每分钟 60 次的防刷保护。
  // 每日 200 首额度【不在这里】消耗，改由 reserveWebQuota 按整单一次性预扣，
  // 否则整单并发入队会被逐首计费、也无法在下载前准确拦截。
  const rec = getDailyRecord(clientIp);
  if (rec.count >= 60) {
    return {
      ok: false,
      error: isEn
        ? '⚠️ Too many requests. Please wait 1 minute and try again (429 Too Many Requests)'
        : '⚠️ 请求提交过快，已触发服务器安全保护。请稍候 1 分钟后再试 (429 Too Many Requests)'
    };
  }
  rec.count++;
  return { ok: true };
}

/* ==================== HTTP 服务 ==================== */

const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024; // 2MB 上限，防内存打满
const ALLOWED_ORIGINS = new Set(
  (process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(',').map(s => s.trim()).filter(Boolean) : [])
);

function setSafeCorsHeaders(req, res) {
  const origin = req.headers.origin;
  if (origin) {
    let allow = ALLOWED_ORIGINS.has(origin);
    if (!allow) {
      try {
        const ou = new URL(origin);
        if (req.headers.host && ou.host === req.headers.host) allow = true;
      } catch {}
    }
    if (allow) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-admin-key');
}

function readJsonBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        const err = new Error('Payload too large');
        err.statusCode = 413;
        req.destroy();
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      err.statusCode = err.statusCode || 400;
      reject(err);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (jsonErr) {
        const err = new Error(`Invalid JSON body: ${jsonErr.message}`);
        err.statusCode = 400;
        reject(err);
      }
    });
  });
}

/**
 * 补齐 MV 元数据（通过本地 am-hook catalog API）并有界下载封面图。
 * 遵循 AGENTS.md §2.1 Storefront 语言码规则与中英双语标签约定。
 */
async function enrichMvMetaAndCover(adamId, rawMeta, { isEn, workDir, signal }) {
  const meta = { ...(rawMeta && typeof rawMeta === 'object' ? rawMeta : {}) };
  const hasChinese = (t) => /[\u4e00-\u9fa5]/.test(t || '');
  const catalogLangFor = (sf, wantEn) => {
    const c = String(sf || 'us').toLowerCase();
    if (wantEn) return (c === 'us' || c === 'jp') ? 'en-US' : 'en-GB';
    if (c === 'hk') return 'zh-Hant-HK';
    if (c === 'tw') return 'zh-Hant-TW';
    if (c === 'cn' || c === 'us') return 'zh-Hans-CN';
    if (c === 'jp') return 'ja';
    return 'en-GB';
  };

  const needCatalog = adamId && (
    !meta.title || !meta.artist || !meta.coverUrl ||
    (isEn && (hasChinese(meta.title) || hasChinese(meta.artist)))
  );
  if (needCatalog) {
    const storefronts = isEn
      ? ['us', 'gb', 'hk', 'tw', 'cn', 'tr']
      : ['tr', 'cn', 'hk', 'tw', 'us'];
    for (const sf of storefronts) {
      if (signal?.aborted) break;
      try {
        const langTag = catalogLangFor(sf, isEn);
        const res = await fetch(`${getHookBase()}/amp/v1/catalog/${sf}/music-videos/${encodeURIComponent(String(adamId))}?l=${langTag}`, {
          signal: combineAbortSignals(signal, 4000)
        });
        if (!res.ok) continue;
        const doc = await res.json().catch(() => null);
        const attr = doc?.data?.[0]?.attributes;
        if (!attr) continue;
        if (!meta.title || (isEn && hasChinese(meta.title))) {
          if (attr.name) meta.title = attr.name;
        }
        if (!meta.artist || (isEn && hasChinese(meta.artist))) {
          if (attr.artistName) meta.artist = attr.artistName;
        }
        if (!meta.album && attr.albumName) meta.album = attr.albumName;
        if (!meta.date && attr.releaseDate) meta.date = String(attr.releaseDate).slice(0, 10);
        if (!meta.genre && Array.isArray(attr.genreNames) && attr.genreNames.length) meta.genre = attr.genreNames[0];
        if (!meta.coverUrl && attr.artwork?.url) {
          meta.coverUrl = String(attr.artwork.url).replace('{w}', '1200').replace('{h}', '1200').replace('{f}', 'jpg').replace('{c}', 'bb');
        }
        if (meta.title && meta.artist && (!isEn || (!hasChinese(meta.title) && !hasChinese(meta.artist)))) {
          break;
        }
      } catch {}
    }
  }

  if (!isEn) {
    if (meta.title && hasChinese(meta.title)) meta.title = toSimplifiedChinese(meta.title);
    if (meta.artist && hasChinese(meta.artist)) meta.artist = toSimplifiedChinese(meta.artist);
    if (meta.album && hasChinese(meta.album)) meta.album = toSimplifiedChinese(meta.album);
  }
  if (!meta.title) meta.title = adamId ? `MV_${adamId}` : 'Music_Video';
  if (!meta.artist) meta.artist = 'Apple Music';

  // 有界流式拉取封面（<= 25 MiB）
  let coverPath = null;
  if (meta.coverUrl && isAllowedCoverUrl(meta.coverUrl) && workDir) {
    const COVER_MAX_BYTES = 25 * 1024 * 1024;
    try {
      const cRes = await fetch(meta.coverUrl, {
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000)
      });
      if (cRes.ok && cRes.body) {
        const contentLen = Number(cRes.headers.get('content-length') || 0);
        if (contentLen <= COVER_MAX_BYTES) {
          const reader = cRes.body.getReader();
          const chunks = [];
          let total = 0;
          let overflow = false;
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (!value || !value.byteLength) continue;
              total += value.byteLength;
              if (total > COVER_MAX_BYTES) {
                overflow = true;
                try { await reader.cancel(); } catch {}
                break;
              }
              chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
            }
          } finally {
            try { reader.releaseLock(); } catch {}
          }
          if (!overflow && chunks.length) {
            const buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
            const isPng = buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
            const isJpg = buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
            if (isPng || isJpg) {
              coverPath = path.join(workDir, isPng ? 'cover.png' : 'cover.jpg');
              await fs.promises.writeFile(coverPath, buf);
            }
          }
        }
      }
    } catch {}
  }

  return { meta, coverPath };
}

/**
 * MV 云转存 / 本地直出核心调度器（PlayReady WASM 分片流式解密 + ffmpeg 无损混流 + Gofile 流式上传）
 */
async function processMvTransfer(body, { signal } = {}) {
  const {
    adamId,
    directUrl,
    quality = '1080p',
    videoUrl,
    audioUrl,
    preferSdr = false,
    preferAtmos = false,
    lang = 'zh',
    noUpload = false,
    makeThumb = false,
    outputDir,
    folderId,
    token,
    meta: rawMeta = {}
  } = body || {};
  const isEn = String(lang || '').toLowerCase().startsWith('en');
  const workTmpDir = resolveWorkTmpDir();
  await fs.promises.mkdir(workTmpDir, { recursive: true });
  const mvWorkDir = await fs.promises.mkdtemp(path.join(workTmpDir, 'am_mv_'));
  let persistentDir = null;

  try {
    const { meta, coverPath } = await enrichMvMetaAndCover(adamId, rawMeta, {
      isEn,
      workDir: mvWorkDir,
      signal
    });

    const scratchOut = path.join(mvWorkDir, 'muxed.mp4');
    const scratchThumb = makeThumb ? path.join(mvWorkDir, 'thumb.jpg') : null;
    console.log(`[MV-Transfer] 开始处理 ${meta.artist} - ${meta.title} (adamId=${adamId || 'direct'}, quality=${quality})`);
    const t0 = Date.now();

    const mvRes = await processMvDownload({
      adamId: adamId ? String(adamId) : undefined,
      directUrl: directUrl || undefined,
      quality,
      videoUrl: videoUrl || undefined,
      audioUrl: audioUrl || undefined,
      preferSdr: Boolean(preferSdr),
      preferAtmos: Boolean(preferAtmos),
      hookBase: getHookBase(),
      isEn,
      workDir: mvWorkDir,
      outputPath: scratchOut,
      meta,
      coverPath,
      makeThumb: Boolean(makeThumb),
      thumbPath: scratchThumb,
      signal
    });

    const specLabel = mvRes.spec || (mvRes.height ? `${mvRes.height}p` : quality);
    const mp4FileName = sanitizeFilename(`${meta.artist} - ${meta.title} [${specLabel}].mp4`, 140);
    const elapsedSec = ((Date.now() - t0) / 1000).toFixed(2);
    console.log(`[MV-Transfer] ✔ 封装完成: ${mp4FileName} (${(mvRes.size / 1048576).toFixed(2)} MiB, ${mvRes.width}x${mvRes.height}, ${elapsedSec}s)`);

    if (noUpload) {
      const safeOutDir = outputDir ? resolveSafeTmpPath(outputDir) : null;
      persistentDir = safeOutDir || await fs.promises.mkdtemp(path.join(workTmpDir, 'am_tg_mv_'));
      await fs.promises.mkdir(persistentDir, { recursive: true });
      const finalMp4Path = path.join(persistentDir, mp4FileName);
      try {
        await fs.promises.rename(scratchOut, finalMp4Path);
      } catch (renErr) {
        if (renErr && renErr.code === 'EXDEV') {
          await fs.promises.copyFile(scratchOut, finalMp4Path);
          await fs.promises.unlink(scratchOut).catch(() => {});
        } else {
          throw renErr;
        }
      }
      let finalThumbPath = null;
      if (mvRes.thumbPath && fs.existsSync(mvRes.thumbPath)) {
        finalThumbPath = path.join(persistentDir, 'thumb.jpg');
        try {
          await fs.promises.rename(mvRes.thumbPath, finalThumbPath);
        } catch {
          await fs.promises.copyFile(mvRes.thumbPath, finalThumbPath).catch(() => { finalThumbPath = null; });
        }
      }
      await makeLocalShareReadable(persistentDir, [finalMp4Path, finalThumbPath]);
      return {
        filePath: finalMp4Path,
        fileName: mp4FileName,
        size: mvRes.size,
        width: mvRes.width,
        height: mvRes.height,
        duration: mvRes.duration,
        videoCodec: mvRes.videoCodec,
        audioCodec: mvRes.audioCodec,
        spec: specLabel,
        qualityTag: mvRes.qualityTag || specLabel,
        thumbPath: finalThumbPath,
        meta
      };
    }

    // 云端直传 Gofile（精确 Content-Length 原生流式上传，零堆压力，支持 signal 中止）
    const gofileData = await uploadFileToGofile(scratchOut, mp4FileName, {
      folderId,
      token,
      mimeType: 'video/mp4',
      signal
    });
    return {
      ...gofileData,
      fileName: mp4FileName,
      size: mvRes.size,
      width: mvRes.width,
      height: mvRes.height,
      duration: mvRes.duration,
      videoCodec: mvRes.videoCodec,
      audioCodec: mvRes.audioCodec,
      spec: specLabel,
      qualityTag: mvRes.qualityTag || specLabel,
      meta
    };
  } finally {
    try {
      await fs.promises.rm(mvWorkDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {}
  }
}

/**
 * HTTP 路由处理器：POST /api/cloud-transfer-mv 或 POST /api/cloud-transfer (mediaType === 'mv')
 */
async function handleMvTransferRequest(req, res, body, { u, clientIp, adminKey, isEn, privileged, allowLocalOutput, reqDateStr }) {
  const adamIdRaw = body.adamId !== undefined && body.adamId !== null ? String(body.adamId).trim() : '';
  const directUrl = typeof body.directUrl === 'string' ? body.directUrl.trim() : '';
  const videoUrl = typeof body.videoUrl === 'string' ? body.videoUrl.trim() : '';
  const audioUrl = typeof body.audioUrl === 'string' ? body.audioUrl.trim() : '';

  if (!adamIdRaw && !directUrl) {
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ status: 'error', error: isEn ? 'Missing adamId or directUrl' : '缺少 MV ID (adamId) 或视频直链', errorCode: 'BAD_REQUEST' }));
    return;
  }
  if (adamIdRaw && !/^\d{1,20}$/.test(adamIdRaw)) {
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ status: 'error', error: 'Invalid adamId', errorCode: 'BAD_REQUEST' }));
    return;
  }
  const hookBase = getHookBase();
  for (const [label, candidate] of [['directUrl', directUrl], ['videoUrl', videoUrl], ['audioUrl', audioUrl]]) {
    if (candidate && !isAllowedAppleMediaUrl(candidate, hookBase)) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ status: 'error', error: `Disallowed ${label}`, errorCode: 'BAD_REQUEST' }));
      return;
    }
  }
  if ((body.noUpload || body.outputDir) && !allowLocalOutput) {
    res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ status: 'error', error: isEn ? 'noUpload/outputDir requires direct loopback or admin auth' : '本地直出参数仅限本机内网或管理员调用' }));
    return;
  }
  if (body.outputDir) {
    try {
      resolveSafeTmpPath(body.outputDir);
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ status: 'error', error: 'Invalid outputDir: must stay inside /tmp' }));
      return;
    }
  }

  // MV 体积较大，预留至少 1.5GB 可用空间
  try {
    const needBytes = Math.max(1500 * 1024 * 1024, parseInt(body.fileSize, 10) || 0);
    const diskCheck = ensureDiskSpace(needBytes);
    if (!diskCheck.ok) {
      res.writeHead(507, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ status: 'error', error: diskCheck.error }));
      return;
    }
  } catch (diskErr) {
    console.warn('[DiskGuard] MV 检查异常(继续):', diskErr.message);
  }

  let reserved = 0;
  if (!privileged) {
    const r = reserveWebQuota(clientIp, 1, isEn);
    if (!r.ok) {
      res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ status: 'error', error: r.error }));
      return;
    }
    reserved = 1;
  }

  const reqAbortCtl = new AbortController();
  const onReqClose = () => {
    if (!res.writableEnded) {
      reqAbortCtl.abort(new Error('Client disconnected'));
    }
  };
  res.on('close', onReqClose);

  try {
    const taskName = body.meta?.title
      ? `MV ${body.meta.artist || ''} - ${body.meta.title} (${body.quality || '1080p'})`
      : `MV ${adamIdRaw || 'direct'}`;
    const result = await globalQueue.enqueue(
      () => processMvTransfer({ ...body, adamId: adamIdRaw || undefined, directUrl, videoUrl, audioUrl }, { signal: reqAbortCtl.signal }),
      { name: taskName, source: 'mv', signal: reqAbortCtl.signal }
    );
    res.off('close', onReqClose);
    if (!res.writableEnded) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ status: 'ok', data: result }));
    }
  } catch (err) {
    res.off('close', onReqClose);
    if (reserved > 0) {
      try { refundWebQuota(clientIp, reserved, reqDateStr); } catch {}
    }
    sendStructuredError(res, err, { isEn, logPrefix: '[MV-Transfer]', defaultErrorCode: 'TRANSFER_ERROR' });
  }
}

async function handleRequest(req, res) {
  setSafeCorsHeaders(req, res);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // 畸形 Host / URL 会让 new URL 抛错：这里就地返回 400，避免 async handler 变成未处理拒绝、连接挂死
  let u;
  try {
    u = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ status: 'error', error: 'Bad request URL' }));
    return;
  }

  if (req.method === 'GET' && u.pathname === '/ping') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', msg: 'am-cloud running' }));
    return;
  }

  if (req.method === 'GET' && (u.pathname === '/queue' || u.pathname === '/api/queue-status')) {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ status: 'ok', data: globalQueue.status }));
    return;
  }

  // 批量转存结果补查：finalize 耗时长，浏览器断线/超时后可用 batchId 取回成品链接
  if (req.method === 'GET' && u.pathname === '/api/cloud-transfer-result') {
    const clientIp = getClientIp(req);
    const batchId = u.searchParams.get('batchId') || '';
    try {
      resolveSafeSessionDir(batchId);
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ status: 'error', error: 'Invalid batchId' }));
      return;
    }
    const rec = webBatchResultCache.get(`${clientIp}|${batchId}`);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    if (rec && Date.now() - rec.createdAt < BATCH_RESULT_TTL_MS) {
      res.end(JSON.stringify({ status: 'ok', data: rec.data }));
    } else {
      res.end(JSON.stringify({ status: 'error', error: '该批次结果不存在或已过期（服务端仍在处理中请稍候再查）' }));
    }
    return;
  }

  // 双语更新日志（唯一事实源 changelog.json，Web 端与 TG Bot 共用，支持热修改免重编）
  // 每条 release 可带 "audience": "tg"（TG Bot 专属，Web 不显示）或 "web"（反之）。
  // 这里返回给 Web 的永远只包含 Web 可见的条目，并把 latestVersion/oneLiner 对齐到该视图的最新版本，
  // 否则网页会显示一个自己看不到内容的版本号。
  if (req.method === 'GET' && (u.pathname === '/api/quota/changelog' || u.pathname === '/api/changelog')) {
    try {
      const clPath = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), 'changelog.json');
      const full = JSON.parse(fs.readFileSync(clPath, 'utf8'));
      const out = { ...full };
      if (Array.isArray(full.releases)) {
        // Web 视图：排除 TG 专属条目
        out.releases = full.releases.filter((r) => r && r.audience !== 'tg');
        if (full.audience === 'tg') {
          out.releases = [];
        }
        const head = out.releases[0];
        if (head) {
          out.latestVersion = head.version || full.latestVersion;
          out.date = head.date || full.date;
          // oneLiner 的归属版本要一起回退：顶层摘要属于 2.8（TG 专属）时，Web 必须用 2.7 自己的摘要
          const topLinerVersion = full.oneLinerVersion || full.latestVersion;
          if (head.version && topLinerVersion !== head.version) {
            if (head.oneLiner) {
              out.oneLiner = head.oneLiner;
              out.oneLinerVersion = head.version;
            }
          } else if (head.oneLiner) {
            out.oneLiner = head.oneLiner;
          }
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(JSON.stringify({ status: 'ok', data: out }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ status: 'error', error: e.message }));
    }
    return;
  }

  // 只读配额查询：供批量转存前置预检查，不消耗任何配额（绝不调用 checkWebRateLimit，其内部会 rec.count++）
  if (req.method === 'GET' && u.pathname === '/api/quota') {
    const clientIp = getClientIp(req);
    const adminKey = req.headers['x-admin-key'] || '';
    if (isPrivilegedClient(clientIp, adminKey, req)) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ status: 'ok', data: { unlimited: true, privileged: true } }));
      return;
    }
    const quota = getWebQuota(clientIp);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ status: 'ok', data: { unlimited: false, privileged: false, ...quota } }));
    return;
  }

  // 整单额度预留（原子）：本机下载 / 本机打包同样消耗 VPS 出站带宽，纳入每日配额；特权用户豁免。
  // 返回 reservationId 凭据，后续本机下载失败或取消时可凭此退回未实际下载的额度。
  if (req.method === 'POST' && u.pathname === '/api/quota/consume') {
    const clientIp = getClientIp(req);
    const adminKey = req.headers['x-admin-key'] || '';
    if (isPrivilegedClient(clientIp, adminKey, req)) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ status: 'ok', data: { unlimited: true } }));
      return;
    }
    let body = {};
    try {
      body = await readJsonBody(req);
    } catch (err) {
      res.writeHead(err.statusCode || 400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ status: 'error', error: err.message }));
      return;
    }
    const tracks = Math.max(1, parseInt(body.tracks, 10) || 1);
    const isEn = String(body.lang || u.searchParams.get('lang') || '').toLowerCase().startsWith('en');
    const reserved = reserveWebQuota(clientIp, tracks, isEn);
    if (!reserved.ok) {
      res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ status: 'error', error: reserved.error }));
      return;
    }
    const reservationId = crypto.randomUUID();
    quotaReservations.set(reservationId, { ip: clientIp, tracks, refunded: 0, createdAt: Date.now(), dateStr: beijingDateStr() });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ status: 'ok', data: { reserved: tracks, remaining: reserved.remaining, reservationId } }));
    return;
  }

  // 本机下载失败/取消时凭 reservationId 退回未使用配额（严格校验归属 IP 与上限防刷）
  if (req.method === 'POST' && u.pathname === '/api/quota/refund') {
    const clientIp = getClientIp(req);
    const adminKey = req.headers['x-admin-key'] || '';
    if (isPrivilegedClient(clientIp, adminKey, req)) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ status: 'ok', data: { refunded: 0, unlimited: true } }));
      return;
    }
    let body = {};
    try {
      body = await readJsonBody(req);
    } catch (err) {
      res.writeHead(err.statusCode || 400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ status: 'error', error: err.message }));
      return;
    }
    const rid = String(body.reservationId || '').trim();
    const rec = quotaReservations.get(rid);
    if (!rec || rec.ip !== clientIp) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ status: 'error', error: 'Invalid or unknown reservationId' }));
      return;
    }
    const maxRefundable = Math.max(0, rec.tracks - rec.refunded);
    const reqRefund = body.tracks !== undefined ? Math.max(0, Math.floor(Number(body.tracks) || 0)) : maxRefundable;
    const actualRefund = Math.min(maxRefundable, reqRefund);
    let appliedRefund = 0;
    if (actualRefund > 0) {
      const applied = refundWebQuota(clientIp, actualRefund, rec.dateStr);
      rec.refunded += applied;
      appliedRefund = applied;
    }
    if (rec.refunded >= rec.tracks) {
      quotaReservations.delete(rid);
    }
    const quota = getWebQuota(clientIp);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ status: 'ok', data: { refunded: appliedRefund, remaining: quota.remaining } }));
    return;
  }

  // 批量任务取消收尾：清理临时会话目录并退回未实际成功的批量配额
  if (req.method === 'POST' && u.pathname === '/api/batch/cancel') {
    const clientIp = getClientIp(req);
    const adminKey = req.headers['x-admin-key'] || '';
    let body = {};
    try {
      body = await readJsonBody(req);
    } catch (err) {
      res.writeHead(err.statusCode || 400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ status: 'error', error: err.message }));
      return;
    }
    let safeDir;
    let safeZip;
    try {
      safeDir = resolveSafeSessionDir(body.batchId);
      safeZip = resolveSafeTmpPath(`${body.batchId}.zip`, { isFileName: true });
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ status: 'error', error: 'Invalid batchId' }));
      return;
    }
    const batchKey = `${clientIp}|${body.batchId}`;
    const led = webBatchQuotaLedger.get(batchKey);
    const privileged = isPrivilegedClient(clientIp, adminKey, req);
    // 归属校验：只允许批次创建者（或本机 / 特权调用）取消，统一 403 不透露批次是否存在
    if (!isBatchOwnedByClient(String(body.batchId), clientIp, privileged, req)) {
      console.warn(`[BatchOwner] 🔒 拒绝 ${clientIp} 取消批次 ${body.batchId}（归属不符）`);
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ status: 'error', error: 'Forbidden' }));
      return;
    }
    if (!led && !privileged) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ status: 'error', error: 'Batch session not found for client' }));
      return;
    }
    let refunded = 0;
    if (led) {
      if (led.reserved > led.consumed) {
        refunded = led.reserved - led.consumed;
        try { refundWebQuota(clientIp, refunded, led.dateStr); } catch {}
      }
      webBatchQuotaLedger.delete(batchKey);
    }
    try { fs.rmSync(safeDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(safeZip, { force: true }); } catch {}
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ status: 'ok', data: { cancelled: true, refunded } }));
    return;
  }

  if (req.method === 'POST' && (u.pathname === '/transfer' || u.pathname === '/api/cloud-transfer' || u.pathname === '/api/cloud-transfer-mv')) {
    const clientIp = getClientIp(req);
    const adminKey = req.headers['x-admin-key'] || '';
    const reqIsEn = String(u.searchParams.get('lang') || req.headers['accept-language'] || '').toLowerCase().startsWith('en');
    const rateCheck = checkWebRateLimit(clientIp, adminKey, reqIsEn, req);
    if (!rateCheck.ok) {
      console.warn(`[WebRateLimit] ⚠️ 拦截请求来源 IP: ${clientIp}, 原因: ${rateCheck.error}`);
      res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ status: 'error', error: rateCheck.error }));
      return;
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (jsonErr) {
      res.writeHead(jsonErr.statusCode || 400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ status: 'error', error: jsonErr.message }));
      return;
    }
    const isEn = String(body.lang || u.searchParams.get('lang') || '').toLowerCase().startsWith('en');
    const privileged = isPrivilegedClient(clientIp, adminKey, req);
    const allowLocalOutput = isDirectLoopback(req) || isValidAdminKey(adminKey);
    // 本次请求所属的北京日期桶：所有退款都带上它，跨天退款自动丢弃（不污染新一天额度）
    const reqDateStr = beijingDateStr();

    // MV 云转存 / 本地直出专用分发（/api/cloud-transfer-mv 或 mediaType==='mv'，天然穿透 Caddy /api/cloud-transfer*）
    if (u.pathname === '/api/cloud-transfer-mv' || body.mediaType === 'mv') {
      await handleMvTransferRequest(req, res, body, { u, clientIp, adminKey, isEn, privileged, allowLocalOutput, reqDateStr });
      return;
    }

    // 1. 强校验 batchId 与 outputDir / noUpload 权限边界
    const hasBatchId = body.batchId !== undefined && body.batchId !== null && body.batchId !== '';
    if (hasBatchId) {
      try {
        resolveSafeSessionDir(body.batchId);
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ status: 'error', error: 'Invalid batchId' }));
        return;
      }
    }
    // 仅下载歌词与批量会话互斥：lyricsOnly 在批处理分支之前就早退，二者同传会导致音频/歌词静默不落盘，
    // 且整单配额已预扣却拿不到产物。直接拒绝，避免用户以为成功。
    if (hasBatchId && Boolean(body.lyricsOnly)) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        status: 'error',
        error: isEn
          ? 'lyricsOnly cannot be combined with batchId. Request lyrics separately without a batch session.'
          : '仅下载歌词模式不能与批处理 batchId 同时使用，请单独发起歌词下载。'
      }));
      return;
    }
    // 批次归属校验：batchId 可被枚举猜测，非创建者不得写入该会话（否则可污染他人产物）
    if (hasBatchId) {
      rememberBatchOwner(String(body.batchId), clientIp, privileged);
      if (!isBatchOwnedByClient(String(body.batchId), clientIp, privileged, req)) {
        console.warn(`[BatchOwner] 🔒 拒绝 ${clientIp} 写入批次 ${body.batchId}（归属不符）`);
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ status: 'error', error: 'Forbidden' }));
        return;
      }
    }
    if ((body.noUpload || body.outputDir) && !allowLocalOutput) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ status: 'error', error: isEn ? 'noUpload/outputDir requires direct loopback or admin auth' : '本地直出参数仅限本机内网或管理员调用' }));
      return;
    }
    if (body.outputDir) {
      try {
        resolveSafeTmpPath(body.outputDir);
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ status: 'error', error: 'Invalid outputDir: must stay inside /tmp' }));
        return;
      }
    }

    // 歌手全辑（Discography）为站长专属：普通访客直接拒绝，不进入队列、不消耗任何资源
    if (body.discography === true && !privileged) {
      console.warn(`[WebQuota] 🔒 拒绝非特权用户下载歌手全辑: ${clientIp}`);
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        status: 'error',
        error: isEn
          ? '🔒 Artist discography batch transfer is admin-only. You can still transfer individual albums, playlists, or single tracks.'
          : '🔒 歌手全辑批量转存为站长专属功能。您仍可单独转存该歌手的单张专辑、歌单或单曲。'
      }));
      return;
    }

    // ---------- 磁盘水位保护（置于额度预留之前，避免空间不足误扣配额） ----------
    try {
      const needBytes = Math.max(0, parseInt(body.fileSize, 10) || 0);
      const diskCheck = ensureDiskSpace(needBytes);
      if (!diskCheck.ok) {
        console.warn(`[DiskGuard] ⚠️ 拒绝 ${clientIp}: 剩余 ${diskCheck.free.toFixed(1)}GB`);
        res.writeHead(507, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ status: 'error', error: diskCheck.error }));
        return;
      }
    } catch (diskErr) {
      console.warn('[DiskGuard] 检查异常(继续):', diskErr.message);
    }

    // ---------- 整单额度预留与台账严格校验 ----------
    let singleTrackReserved = 0;
    let ledgerTrackClaimed = false;
    const batchKey = body.batchId ? `${clientIp}|${body.batchId}` : null;
    if (!privileged) {
      if (body.finalizeBatch && batchKey) {
        if (!webBatchQuotaLedger.has(batchKey)) {
          const tracks = Math.max(0, parseInt(body.quotaTracks, 10) || 0);
          if (tracks > 0) {
            const r = reserveWebQuota(clientIp, tracks, isEn);
            if (!r.ok) {
              res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ status: 'error', error: r.error }));
              return;
            }
            singleTrackReserved = tracks;
          }
        }
      } else if (!batchKey) {
        const tracks = Math.max(1, parseInt(body.quotaTracks, 10) || 1);
        const r = reserveWebQuota(clientIp, tracks, isEn);
        if (!r.ok) {
          console.warn(`[WebQuota] ⚠️ 拒绝 ${clientIp}: 需要 ${tracks} 首，仅剩 ${r.remaining} 首`);
          res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ status: 'error', error: r.error }));
          return;
        }
        singleTrackReserved = tracks;
      } else {
        let led = webBatchQuotaLedger.get(batchKey);
        if (!led) {
          const tracks = Math.max(1, parseInt(body.quotaTracks, 10) || 1);
          const r = reserveWebQuota(clientIp, tracks, isEn);
          if (!r.ok) {
            console.warn(`[WebQuota] ⚠️ 拒绝 ${clientIp}: 需要 ${tracks} 首，仅剩 ${r.remaining} 首`);
            res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ status: 'error', error: r.error }));
            return;
          }
          if (tracks > 1) {
            led = { reserved: tracks, consumed: 0, inflight: 1, createdAt: Date.now(), dateStr: beijingDateStr() };
            webBatchQuotaLedger.set(batchKey, led);
            ledgerTrackClaimed = true;
          } else {
            singleTrackReserved = 1;
          }
        } else {
          // 防超额搭便车：仅在已消费+并发中 < 总预留时放行当前曲目
          if (led.consumed + led.inflight >= led.reserved) {
            const r = reserveWebQuota(clientIp, 1, isEn);
            if (!r.ok) {
              res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ status: 'error', error: r.error }));
              return;
            }
            singleTrackReserved = 1;
          } else {
            led.inflight++;
            ledgerTrackClaimed = true;
          }
        }
      }
    }

    // 连接中断取消传播（仅非 finalizeBatch：finalize 打包上传允许切后台继续并用 batchId 补查）
    // 必须监听 res 的 close：Node 16+ 中 req 的 close 在请求体读完时就已触发，之后再挂
    // 监听器收不到客户端断开事件，慢速下载/队列任务会一直跑到超时并滞留临时目录。
    const reqAbortCtl = new AbortController();
    const onReqClose = () => {
      if (!res.writableEnded && !body.finalizeBatch) {
        reqAbortCtl.abort(new Error('Client disconnected'));
      }
    };
    res.on('close', onReqClose);

    try {
      const taskName = body.meta?.title ? `${body.meta.artist || ''} - ${body.meta.title} (${body.quality || 'Lossless'})` : (body.adamId || 'Transfer');
      const result = await globalQueue.enqueue(
        () => processTransfer(body, { signal: reqAbortCtl.signal }),
        {
          name: taskName,
          source: body.noUpload ? 'Telegram' : 'WebUI',
          signal: reqAbortCtl.signal
        }
      );
      res.off('close', onReqClose);

      if (ledgerTrackClaimed && batchKey) {
        const led = webBatchQuotaLedger.get(batchKey);
        if (led) {
          led.inflight = Math.max(0, led.inflight - 1);
          led.consumed++;
        }
      }

      if (body.finalizeBatch && body.batchId) {
        if (batchKey) {
          const led = webBatchQuotaLedger.get(batchKey);
          if (led && led.reserved > led.consumed) {
            try { refundWebQuota(clientIp, led.reserved - led.consumed, led.dateStr); } catch {}
          }
          webBatchQuotaLedger.delete(batchKey);
        }
        if (result) {
          webBatchResultCache.set(`${clientIp}|${body.batchId}`, {
            data: result,
            createdAt: Date.now()
          });
        }
      }

      if (!res.writableEnded) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ status: 'ok', data: result }));
      }
    } catch (err) {
      res.off('close', onReqClose);
      // 失败曲目退回 1 首预留，绝不误删整批台账让后续曲目异常计费
      if (singleTrackReserved > 0) {
        try { refundWebQuota(clientIp, singleTrackReserved, reqDateStr); } catch {}
      }
      if (ledgerTrackClaimed && batchKey) {
        const led = webBatchQuotaLedger.get(batchKey);
        if (led) {
          led.inflight = Math.max(0, led.inflight - 1);
          if (led.reserved > led.consumed) {
            led.reserved--;
            try { refundWebQuota(clientIp, 1, led.dateStr); } catch {}
          }
        }
      }
      if (body.finalizeBatch && batchKey) {
        const led = webBatchQuotaLedger.get(batchKey);
        if (led && led.reserved > led.consumed) {
          try { refundWebQuota(clientIp, led.reserved - led.consumed, led.dateStr); } catch {}
        }
        webBatchQuotaLedger.delete(batchKey);
      }

      sendStructuredError(res, err, { isEn, logPrefix: '[Cloud-Transfer]', defaultErrorCode: 'TRANSFER_ERROR' });
    }
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ status: 'error', error: 'Not found' }));
}

const server = http.createServer((req, res) => {
  // 请求处理是 async：任何未捕获异常（如畸形 Host/URL）都必须转成 500 响应，
  // 否则 Promise 拒绝被全局守护吞掉，客户端连接会一直挂起等待。
  handleRequest(req, res).catch((err) => {
    console.error('[am-cloud] 请求处理异常:', err);
    try {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      if (!res.writableEnded) res.end(JSON.stringify({ status: 'error', error: 'Internal server error' }));
    } catch {}
  });
});

/* ==================== 磁盘与临时会话自动清理 ==================== */

// 磁盘水位保护：转存要落临时文件（Hi-Res 单首可达 170MB，大专辑可堆数十 GB）。
// 磁盘写满时 ffmpeg 会报 "No space left on device"，用户跑到一半才失败、且临时文件残留。
// 这里在任务开始前预估所需空间，不足则直接拒绝并主动清理最旧的临时目录。
const MIN_FREE_DISK_GB = parseFloat(process.env.MIN_FREE_DISK_GB || '8');
// 磁盘守卫只允许清理「自己的」临时产物前缀；任意 .zip 必须足够旧（可能正是别人正在上传的包）
const DISK_GUARD_OWN_PREFIXES = [
  'am_up_',
  'am_defrag_',
  'am_defrag_out_',
  'am_wp_',
  'am_xfer_',
  'am_single_',
  'am_mv_',
  'am_tg_',
  'am_tg_mv_'
];
const DISK_GUARD_ZIP_MIN_AGE_MS = 30 * 60 * 1000; // 30 分钟
// 主动清理 TTL：大专辑上传途中可能持续数十分钟，15 分钟会误删正在使用的会话/zip
const TMP_CLEANUP_TTL_MS = 2 * 60 * 60 * 1000; // 2 小时

function getFreeDiskGB(dirPath = '/tmp') {
  try {
    const st = fs.statfsSync(dirPath);
    return (st.bavail * st.bsize) / (1024 ** 3);
  } catch {
    return Infinity; // 取不到就不拦，避免误伤
  }
}

/**
 * 磁盘守卫的可清理判定（纯函数，便于单测）：
 * - 只认「自己的」临时前缀（am_up_* / am_defrag_* / am_wp_*）；
 * - 任意 .zip 必须 30 分钟未被写过才允许删（可能正是并发曲目 / 别人正在上传的包）。
 */
function isDiskGuardCleanable(entry, mtimeMs, now = Date.now()) {
  if (DISK_GUARD_OWN_PREFIXES.some((p) => entry.startsWith(p))) return true;
  if (!/\.zip$/i.test(entry)) return false;
  return now - mtimeMs > DISK_GUARD_ZIP_MIN_AGE_MS;
}

/**
 * 任务开始前的磁盘检查。空间不足以容纳预计用量时，先按 mtime 从旧到新清理
 * /tmp 下**自己前缀**的临时产物（am_up_* / am_defrag_* / am_wp_*）与「30 分钟未更新」的 .zip，
 * 再复查；仍不足则返回失败。绝不无条件删任意 .zip。
 * @param {number} needBytes 预计需要写入的字节数（未知传 0）
 */
function ensureDiskSpace(needBytes = 0) {
  const needGB = needBytes / (1024 ** 3);
  const required = Math.max(MIN_FREE_DISK_GB, needGB * 1.2); // 留 20% 余量
  let free = getFreeDiskGB();
  if (free >= required) return { ok: true, free };

  console.warn(`[DiskGuard] ⚠️ 可用空间 ${free.toFixed(1)}GB < 需要 ${required.toFixed(1)}GB，开始清理旧临时文件...`);
  try {
    const now = Date.now();
    const entries = fs.readdirSync('/tmp')
      .map((n) => {
        const p = path.join('/tmp', n);
        try { return { p, name: n, m: fs.statSync(p).mtimeMs }; } catch { return null; }
      })
      .filter((e) => e && isDiskGuardCleanable(e.name, e.m, now))
      .sort((a, b) => a.m - b.m); // 最旧优先
    for (const e of entries) {
      if (getFreeDiskGB() >= required) break;
      try { fs.rmSync(e.p, { recursive: true, force: true }); } catch {}
    }
  } catch {}

  free = getFreeDiskGB();
  if (free < required) {
    return {
      ok: false,
      free,
      error: `⚠️ 服务器磁盘空间不足（剩余 ${free.toFixed(1)}GB，本次任务约需 ${required.toFixed(1)}GB），已取消以免写到一半失败。请稍后重试或联系站长清理。`
    };
  }
  console.log(`[DiskGuard] ✔ 清理后可用 ${free.toFixed(1)}GB，继续任务`);
  return { ok: true, free };
}

/** /tmp 顶层条目是否属于「可自动清理」的临时产物（纯函数，便于单测） */
function isCleanableTmpEntry(entry) {
  // 分卷 zip：<batchId>.zip / <batchId>.part<N>.zip
  if (/\.part\d+\.zip$/i.test(entry)) return true;
  // 批次 zip 前缀：覆盖 album_/playlist_/disco_/am_single_ 以及 artist_/song_/batch_/disc_/discography_/smoke_，
  // 否则这些合法 batchId 在打包失败时留下的半截包永远不会被清理
  if (/^(album_|playlist_|disco_|artist_|song_|batch_|disc_|discography_|am_single_|smoke_)[A-Za-z0-9_.-]*\.zip$/i.test(entry)) return true;
  // 各模式自建的临时产物目录/文件（崩溃残留也由这里兜底）
  return entry.startsWith('am_defrag_') ||
    entry.startsWith('am_defrag_out_') ||
    entry.startsWith('am_tg_') ||
    entry.startsWith('am_up_') ||
    entry.startsWith('am_wp_') ||
    entry.startsWith('am_xfer_') ||
    entry.startsWith('am_single_') ||
    entry.startsWith('am_mv_') ||
    entry.startsWith('am_tg_mv_') ||
    // 临时歌词文件：原先无任何清理逻辑，会长期堆积
    entry.startsWith('am_lyr_only_') ||
    entry.startsWith('am_lyr_fix_');
}

function cleanupStaleSessions() {
  try {
    const sessionsRoot = '/tmp/am_sessions';
    if (fs.existsSync(sessionsRoot)) {
      const now = Date.now();
      const maxAge = 2 * 60 * 60 * 1000; // 2 小时
      const entries = fs.readdirSync(sessionsRoot);
      for (const entry of entries) {
        const entryPath = path.join(sessionsRoot, entry);
        try {
          const stat = fs.statSync(entryPath);
          if (now - stat.mtimeMs > maxAge) {
            fs.rmSync(entryPath, { recursive: true, force: true });
            console.log(`[am-cloud] 自动清理过期临时会话目录: ${entry}`);
          }
        } catch {}
      }
    }
  } catch {}

  try {
    const tmpDir = '/tmp';
    const now = Date.now();
    const maxAge = TMP_CLEANUP_TTL_MS;
    const entries = fs.readdirSync(tmpDir);
    for (const entry of entries) {
      if (!isCleanableTmpEntry(entry)) continue;
      const p = path.join(tmpDir, entry);
      try {
        const stat = fs.statSync(p);
        if (now - stat.mtimeMs > maxAge) {
          fs.rmSync(p, { recursive: true, force: true });
          console.log(`[am-cloud] 自动清理过期临时文件或目录: ${entry}`);
        }
      } catch {}
    }
  } catch {}

  // 会话目录内部残留的 zip（正常流程打包到 /tmp 根，异常中断时可能落在会话内），同样按 TTL 清理
  try {
    const sessionsRoot = '/tmp/am_sessions';
    if (fs.existsSync(sessionsRoot)) {
      const now = Date.now();
      for (const entry of fs.readdirSync(sessionsRoot)) {
        const dirPath = path.join(sessionsRoot, entry);
        let st;
        try { st = fs.statSync(dirPath); } catch { continue; }
        if (!st.isDirectory()) continue;
        let inner = [];
        try { inner = fs.readdirSync(dirPath); } catch { continue; }
        for (const name of inner) {
          if (!/\.zip$/i.test(name)) continue;
          const p = path.join(dirPath, name);
          try {
            const s2 = fs.statSync(p);
            if (now - s2.mtimeMs > TMP_CLEANUP_TTL_MS) {
              fs.rmSync(p, { recursive: true, force: true });
              console.log(`[am-cloud] 自动清理会话内过期 zip: ${entry}/${name}`);
            }
          } catch {}
        }
      }
    }
  } catch {}
}

server.requestTimeout = 1900000; // >30 分钟，对齐 adaptiveTimeout(1800000ms) 防大文件上传被 Node 自掐
server.headersTimeout = 60000;
server.keepAliveTimeout = 60000;

export {
  server,
  createServiceError,
  isMvWebplaybackUrl,
  isTransientStreamError,
  getGofileServer,
  markGofileServerFailed,
  _resetGofileServerState,
  assertDecryptedAudioPlayable,
  DISK_GUARD_OWN_PREFIXES,
  tagMp4,
  defragMp4Buffer,
  defragAndTagMp4File,
  restoreAtmosDec3,
  extractDec3Box,
  validateDefragged,
  stripBitrateBox,
  getCachedCover,
  setCachedCover,
  getCoverCacheStats,
  packZipFolder,
  uploadFileToGofile,
  uploadZipStreamToGofile,
  fetchCencFmp4,
  sanitizeFilename,
  renderNameTemplate,
  renderZipTemplate,
  resolveSafeSessionDir,
  resolveSafeTmpPath,
  isAllowedCoverUrl,
  isDirectLoopback,
  getClientIp,
  isPrivilegedClient,
  reserveWebQuota,
  refundWebQuota,
  getWebQuota,
  beijingDateStr,
  rememberBatchOwner,
  isBatchOwnedByClient,
  isCleanableTmpEntry,
  isDiskGuardCleanable,
  processMvTransfer
};

if (process.env.AM_CLOUD_NO_LISTEN !== '1') {
  server.listen(PORT, HOST, () => {
    console.log(`[am-cloud] VPS 2000M 云端极速转存服务已就绪: http://${HOST}:${PORT}`);
    cleanupStaleSessions();
    // 收紧到 10 分钟：Hi-Res 大专辑连续转存时临时文件堆积很快，30 分钟一次容易堆满磁盘
    setInterval(cleanupStaleSessions, 10 * 60 * 1000).unref();
    // 高水位时主动触发 V8 回收，避免重任务波峰把 RSS 推过 cgroup 上限
    const gcRssLimit = Math.max(256, parseInt(process.env.CLOUD_GC_RSS_MB || '900', 10)) * 1024 * 1024;
    setInterval(() => {
      if (typeof global.gc !== 'function') return;
      const rss = process.memoryUsage().rss;
      if (rss <= gcRssLimit) return;
      const before = rss;
      try { global.gc(); } catch { return; }
      const after = process.memoryUsage().rss;
      if (before - after > 32 * 1024 * 1024) {
        console.log(`[GC] 高水位回收内存: ${(before / 1048576).toFixed(0)}MB -> ${(after / 1048576).toFixed(0)}MB`);
      }
    }, 15 * 1000).unref();
  });

  // 仅放行已知无害的底层 socket 断开错误；编程级致命异常不再无限吞掉，记录日志后优雅退出交给 systemd 3 秒拉起
  const BENIGN_SOCKET_ERR_CODES = new Set([
    'EPIPE',
    'ECONNRESET',
    'ERR_STREAM_PREMATURE_CLOSE'
  ]);
  let fatalExitScheduled = false;
  process.on('uncaughtException', (err) => {
    const code = err?.code || err?.cause?.code || '';
    if (BENIGN_SOCKET_ERR_CODES.has(code)) {
      console.warn(`[am-cloud] 忽略无害底层 socket 异常 (${code}):`, err?.message || err);
      return;
    }
    console.error('[am-cloud] 致命未捕获异常，准备优雅退出交由 systemd 拉起:', err);
    if (fatalExitScheduled) return;
    fatalExitScheduled = true;
    try {
      server.close(() => process.exit(1));
    } catch {}
    const forceExitTimer = setTimeout(() => process.exit(1), 3000);
    forceExitTimer.unref?.();
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[am-cloud] 全局未捕获 Promise 拒绝:', reason);
  });
}

