/**
 * utils/streamZip.mjs
 *
 * 零落盘纯流式 PKZIP (ZIP_STORED, Method 0) 与精确 Content-Length Multipart 上传器：
 * 1. 全程不把整文件或整包读入 RAM，不创建中间 `.zip` 临时文件（500 首大专辑磁盘需求直降一半）。
 * 2. 强制设置 PKZIP Bit 11 (0x0800) UTF-8 标识，完美兼容 Windows 资源管理器 / macOS / 7-Zip 中文文件名。
 * 3. 先流式预扫每文件 CRC-32（优先使用 Node 原生 SIMD `zlib.crc32`，低版本回退查表），
 *    提前算出 100% 精确的 ZIP 与 Multipart `Content-Length`，规避服务端拒绝 chunked 上传的问题。
 * 4. 超过 4GiB 或 65535 文件时自动切换标准 ZIP64，4GiB 以下保持纯净标准 32-bit PKZIP 2.0。
 * 5. 同时提供 `writeStoredZipFile` 供 `noUpload`/TG 本地模式替代 `python3 zip_pack.py`，
 *    根治 500 首长文件名命令行参数超限 (E2BIG) 问题。
 */

import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const ZIP_U32_MAX = 0xffffffff;
const ZIP_U16_MAX = 0xffff;
const FLAG_UTF8 = 0x0800;

// 兼容 Node < 22.2（无原生 zlib.crc32 时回退标准 IEEE 802.3 查表）
let _crcTable = null;
function fallbackCrc32(buf, prev = 0) {
  if (!_crcTable) {
    _crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      _crcTable[i] = c >>> 0;
    }
  }
  let crc = (prev ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buf.length; i++) {
    crc = _crcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function crc32Update(buf, prev = 0) {
  if (typeof zlib.crc32 === 'function') {
    return zlib.crc32(buf, prev) >>> 0;
  }
  return fallbackCrc32(buf, prev);
}

/** 流式计算单个文件的 IEEE CRC-32（恒定 256KiB 内存） */
export async function computeFileCrc32(filePath) {
  let crc = 0;
  let bytes = 0;
  const rs = fs.createReadStream(filePath, { highWaterMark: 256 * 1024 });
  for await (const chunk of rs) {
    crc = crc32Update(chunk, crc);
    bytes += chunk.length;
  }
  return { crc32: crc >>> 0, size: bytes };
}

function toDosDateTime(date) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const year = Math.min(2107, Math.max(1980, d.getFullYear()));
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const hours = d.getHours();
  const minutes = d.getMinutes();
  const seconds = Math.floor(d.getSeconds() / 2);
  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

function buildZip64Extra(fields) {
  // ZIP64 Extended Information Extra Field (Tag 0x0001)
  const buf = Buffer.allocUnsafe(4 + fields.length * 8);
  buf.writeUInt16LE(0x0001, 0);
  buf.writeUInt16LE(fields.length * 8, 2);
  for (let i = 0; i < fields.length; i++) {
    buf.writeBigUInt64LE(BigInt(fields[i]), 4 + i * 8);
  }
  return buf;
}

/**
 * 扫描目录与文件清单，预计算每文件 CRC-32 与 ZIP 精确布局及总字节数。
 * 返回的 `plan` 可直接用于流式输出到磁盘或 HTTP 请求体，且允许重试复用。
 */
export async function planStoredZip(sourceDir, fileList = null) {
  const names = Array.isArray(fileList) && fileList.length
    ? [...fileList]
    : (await fs.promises.readdir(sourceDir)).sort();

  const entries = [];
  for (const rawName of names) {
    const safeBase = path.basename(String(rawName));
    if (!safeBase || safeBase === '.' || safeBase === '..') continue;
    const fullPath = path.join(sourceDir, safeBase);
    let st;
    try {
      st = await fs.promises.stat(fullPath);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;

    const { crc32, size } = await computeFileCrc32(fullPath);
    const nameBuf = Buffer.from(safeBase, 'utf8');
    const { dosTime, dosDate } = toDosDateTime(st.mtime);
    entries.push({
      name: safeBase,
      fullPath,
      nameBuf,
      size,
      crc32,
      dosTime,
      dosDate,
      localHeaderOffset: 0,
      localZip64: size >= ZIP_U32_MAX,
      cdZip64: false
    });
  }

  let offset = 0;
  for (const e of entries) {
    e.localHeaderOffset = offset;
    const localExtraLen = e.localZip64 ? (4 + 16) : 0; // uncompSize(8) + compSize(8)
    offset += 30 + e.nameBuf.length + localExtraLen + e.size;
  }

  const cdOffset = offset;
  let cdSize = 0;
  let needsZip64 = entries.length >= ZIP_U16_MAX || cdOffset >= ZIP_U32_MAX;

  for (const e of entries) {
    const needSize64 = e.size >= ZIP_U32_MAX;
    const needOff64 = e.localHeaderOffset >= ZIP_U32_MAX;
    e.cdZip64 = needSize64 || needOff64;
    if (e.cdZip64) needsZip64 = true;
    const extraFields = (needSize64 ? 2 : 0) + (needOff64 ? 1 : 0);
    const cdExtraLen = extraFields > 0 ? (4 + extraFields * 8) : 0;
    cdSize += 46 + e.nameBuf.length + cdExtraLen;
  }
  if (cdSize >= ZIP_U32_MAX) needsZip64 = true;

  const zip64TailBytes = needsZip64 ? (56 + 20) : 0; // ZIP64 EOCD(56) + Locator(20)
  const totalSize = cdOffset + cdSize + zip64TailBytes + 22;

  return {
    entries,
    cdOffset,
    cdSize,
    needsZip64,
    totalSize,
    fileCount: entries.length
  };
}

function buildLocalHeader(entry) {
  const extra = entry.localZip64 ? buildZip64Extra([entry.size, entry.size]) : Buffer.alloc(0);
  const hdr = Buffer.allocUnsafe(30);
  hdr.writeUInt32LE(0x04034b50, 0);
  hdr.writeUInt16LE(entry.localZip64 ? 45 : 20, 4);
  hdr.writeUInt16LE(FLAG_UTF8, 6);
  hdr.writeUInt16LE(0, 8); // ZIP_STORED
  hdr.writeUInt16LE(entry.dosTime, 10);
  hdr.writeUInt16LE(entry.dosDate, 12);
  hdr.writeUInt32LE(entry.crc32 >>> 0, 14);
  hdr.writeUInt32LE(entry.localZip64 ? ZIP_U32_MAX : entry.size, 18);
  hdr.writeUInt32LE(entry.localZip64 ? ZIP_U32_MAX : entry.size, 22);
  hdr.writeUInt16LE(entry.nameBuf.length, 26);
  hdr.writeUInt16LE(extra.length, 28);
  return extra.length ? Buffer.concat([hdr, entry.nameBuf, extra]) : Buffer.concat([hdr, entry.nameBuf]);
}

function buildCentralDirectoryAndEocd(plan) {
  const parts = [];
  for (const e of plan.entries) {
    const needSize64 = e.size >= ZIP_U32_MAX;
    const needOff64 = e.localHeaderOffset >= ZIP_U32_MAX;
    const extraFields = [];
    if (needSize64) {
      extraFields.push(e.size, e.size);
    }
    if (needOff64) {
      extraFields.push(e.localHeaderOffset);
    }
    const extra = extraFields.length ? buildZip64Extra(extraFields) : Buffer.alloc(0);

    const cd = Buffer.allocUnsafe(46);
    cd.writeUInt32LE(0x02014b50, 0);
    // version made by: Unix (3) + ZIP 4.5 / 2.0
    cd.writeUInt16LE((3 << 8) | (e.cdZip64 ? 45 : 20), 4);
    cd.writeUInt16LE(e.cdZip64 ? 45 : 20, 6);
    cd.writeUInt16LE(FLAG_UTF8, 8);
    cd.writeUInt16LE(0, 10); // ZIP_STORED
    cd.writeUInt16LE(e.dosTime, 12);
    cd.writeUInt16LE(e.dosDate, 14);
    cd.writeUInt32LE(e.crc32 >>> 0, 16);
    cd.writeUInt32LE(needSize64 ? ZIP_U32_MAX : e.size, 20);
    cd.writeUInt32LE(needSize64 ? ZIP_U32_MAX : e.size, 24);
    cd.writeUInt16LE(e.nameBuf.length, 28);
    cd.writeUInt16LE(extra.length, 30);
    cd.writeUInt16LE(0, 32); // comment length
    cd.writeUInt16LE(0, 34); // disk number start
    cd.writeUInt16LE(0, 36); // internal attrs
    cd.writeUInt32LE((0o100644 << 16) >>> 0, 38); // regular file rw-r--r--
    cd.writeUInt32LE(needOff64 ? ZIP_U32_MAX : e.localHeaderOffset, 42);
    parts.push(cd, e.nameBuf);
    if (extra.length) parts.push(extra);
  }

  if (plan.needsZip64) {
    const zip64EocdOffset = plan.cdOffset + plan.cdSize;
    const z64 = Buffer.allocUnsafe(56);
    z64.writeUInt32LE(0x06064b50, 0);
    z64.writeBigUInt64LE(44n, 4);
    z64.writeUInt16LE((3 << 8) | 45, 12);
    z64.writeUInt16LE(45, 14);
    z64.writeUInt32LE(0, 16);
    z64.writeUInt32LE(0, 20);
    z64.writeBigUInt64LE(BigInt(plan.entries.length), 24);
    z64.writeBigUInt64LE(BigInt(plan.entries.length), 32);
    z64.writeBigUInt64LE(BigInt(plan.cdSize), 40);
    z64.writeBigUInt64LE(BigInt(plan.cdOffset), 48);

    const loc = Buffer.allocUnsafe(20);
    loc.writeUInt32LE(0x07064b50, 0);
    loc.writeUInt32LE(0, 4);
    loc.writeBigUInt64LE(BigInt(zip64EocdOffset), 8);
    loc.writeUInt32LE(1, 16);
    parts.push(z64, loc);
  }

  const eocd = Buffer.allocUnsafe(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(Math.min(plan.entries.length, ZIP_U16_MAX), 8);
  eocd.writeUInt16LE(Math.min(plan.entries.length, ZIP_U16_MAX), 10);
  eocd.writeUInt32LE(Math.min(plan.cdSize, ZIP_U32_MAX), 12);
  eocd.writeUInt32LE(Math.min(plan.cdOffset, ZIP_U32_MAX), 16);
  eocd.writeUInt16LE(0, 20);
  parts.push(eocd);

  return Buffer.concat(parts);
}

/**
 * 基于 `plan` 构造纯流式 ZIP 字节生成器（每次仅在内存中持有 256KiB 读块）。
 */
export function createStoredZipStream(plan) {
  async function* generate() {
    for (const entry of plan.entries) {
      yield buildLocalHeader(entry);
      let streamed = 0;
      const rs = fs.createReadStream(entry.fullPath, { highWaterMark: 256 * 1024 });
      try {
        for await (const chunk of rs) {
          streamed += chunk.length;
          yield chunk;
        }
      } finally {
        if (!rs.destroyed) {
          try { rs.destroy(); } catch {}
        }
      }
      if (streamed !== entry.size) {
        throw new Error(`流式 ZIP 校验失败: ${entry.name} 大小变化 (${streamed} !== ${entry.size})`);
      }
    }
    yield buildCentralDirectoryAndEocd(plan);
  }
  return Readable.from(generate());
}

/**
 * 将目录内文件以纯 Node 流式写入本地 `.zip`（供 `noUpload`/TG 本地分卷场景使用，
 * 无需外部 `python3 zip_pack.py` 子进程，也不受命令行参数长度限制）。
 */
export async function writeStoredZipFile(sourceDir, outputZipPath, fileList = null) {
  const plan = await planStoredZip(sourceDir, fileList);
  const ws = fs.createWriteStream(outputZipPath, { highWaterMark: 256 * 1024 });
  try {
    await pipeline(createStoredZipStream(plan), ws);
  } catch (err) {
    try { await fs.promises.unlink(outputZipPath); } catch {}
    throw err;
  }
  return { filePath: outputZipPath, size: plan.totalSize, fileCount: plan.fileCount };
}

function escapeMultipartParam(str) {
  return String(str || '').replace(/[\r\n]/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function makeUploadAbortError(reason) {
  if (reason instanceof Error) {
    if (!reason.name || reason.name === 'Error') reason.name = 'AbortError';
    return reason;
  }
  const err = new Error(reason ? String(reason) : 'Upload aborted');
  err.name = 'AbortError';
  return err;
}

/**
 * 内部通用精确 `Content-Length` multipart/form-data 流式上传引擎。
 * 按顺序写入表单文本字段 → 实体文件/压缩流 → 尾边界，发生超时、超限、外部 signal 中止或早回响应时立即销毁底层流。
 */
function postMultipartStream(urlStr, {
  totalSize,
  createBodyStream,
  fileName,
  fields = {},
  mimeType = 'application/octet-stream',
  timeoutMs = 300000,
  maxResponseBytes = 2 * 1024 * 1024,
  signal = null,
  label = '流式'
} = {}) {
  if (signal?.aborted) {
    return Promise.reject(makeUploadAbortError(signal.reason));
  }

  const boundary = `----AmHookZipBoundary${crypto.randomBytes(12).toString('hex')}`;
  const prefixParts = [];
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null || v === '') continue;
    prefixParts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${escapeMultipartParam(k)}"\r\n\r\n${String(v)}\r\n`,
        'utf8'
      )
    );
  }
  prefixParts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${escapeMultipartParam(fileName)}"\r\nContent-Type: ${mimeType}\r\n\r\n`,
      'utf8'
    )
  );
  const prefixBuf = Buffer.concat(prefixParts);
  const suffixBuf = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  const contentLength = prefixBuf.length + totalSize + suffixBuf.length;

  const url = new URL(urlStr);
  const client = url.protocol === 'http:' ? http : https;

  return new Promise((resolve, reject) => {
    let settled = false;
    let bodyStream = null;
    let timer = null;
    let onAbort = null;
    const finish = (err, res) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal && onAbort) {
        try { signal.removeEventListener('abort', onAbort); } catch {}
        onAbort = null;
      }
      // 响应结算或中止后立即销毁上游读流，防止继续后台空读磁盘
      if (bodyStream) {
        try { bodyStream.destroy(); } catch {}
        bodyStream = null;
      }
      if (err) {
        try { req.destroy(); } catch {}
        reject(err);
      } else {
        if (!req.destroyed && !req.writableEnded) {
          try { req.destroy(); } catch {}
        }
        resolve(res);
      }
    };

    const req = client.request(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': String(contentLength)
        }
      },
      (res) => {
        const chunks = [];
        let responseBytes = 0;
        res.on('data', (c) => {
          if (settled) return;
          responseBytes += c.length;
          if (responseBytes > maxResponseBytes) {
            finish(new Error(`${label}上传响应体过大 (>${maxResponseBytes} bytes)`));
            res.destroy();
            return;
          }
          chunks.push(c);
        });
        res.on('error', (err) => finish(err));
        res.on('close', () => {
          if (!settled && !res.complete) finish(new Error(`${label}上传响应中断`));
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          finish(null, { status: res.statusCode || 0, ok: res.statusCode >= 200 && res.statusCode < 300, text });
        });
      }
    );

    timer = setTimeout(() => {
      const err = new Error(`${label}上传超时 (${Math.round(timeoutMs / 1000)}s)`);
      err.code = 'ETIMEDOUT';
      finish(err);
    }, timeoutMs);
    timer.unref?.();

    if (signal) {
      onAbort = () => finish(makeUploadAbortError(signal.reason));
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    req.on('error', (err) => finish(err));

    // 按顺序写入：multipart 头部 → 纯流式主体 → multipart 尾边界
    (async () => {
      try {
        await new Promise((r, j) => {
          if (settled) {
            j(new Error('upload settled'));
            return;
          }
          if (req.write(prefixBuf)) {
            r();
            return;
          }
          const cleanupWait = () => {
            req.removeListener('drain', onDrain);
            req.removeListener('error', onErr);
            req.removeListener('close', onClose);
          };
          const onErr = (err) => {
            cleanupWait();
            j(err);
          };
          const onClose = () => {
            cleanupWait();
            j(new Error('upload closed'));
          };
          const onDrain = () => {
            cleanupWait();
            r();
          };
          req.once('drain', onDrain);
          req.once('error', onErr);
          req.once('close', onClose);
        });
        if (settled) return;
        bodyStream = createBodyStream();
        await pipeline(bodyStream, req, { end: false });
        bodyStream = null;
        if (settled) return;
        req.end(suffixBuf);
      } catch (err) {
        finish(err);
      }
    })();
  });
}

/**
 * 将 `planStoredZip` 包装为精确 `Content-Length` 的 `multipart/form-data` 流并 POST 到指定 URL。
 * 全程零 `.zip` 临时文件落盘、恒定 ~256KiB 内存占用。
 */
export function postMultipartZipStream(urlStr, plan, {
  fileName,
  fields = {},
  mimeType = 'application/zip',
  timeoutMs = 300000,
  maxResponseBytes = 2 * 1024 * 1024,
  signal = null
} = {}) {
  return postMultipartStream(urlStr, {
    totalSize: plan.totalSize,
    createBodyStream: () => createStoredZipStream(plan),
    fileName,
    fields,
    mimeType,
    timeoutMs,
    maxResponseBytes,
    signal,
    label: '流式 ZIP '
  });
}

/**
 * 将磁盘上的单个文件以精确 `Content-Length` 的 `multipart/form-data` 原生流式 POST 到指定 URL。
 * 替代 `fetch + FormData + fs.openAsBlob`，恒定 ~256KiB 读缓冲，避免 undici/glibc 堆叠内存峰值。
 */
export async function postMultipartFileStream(urlStr, filePath, {
  fileName,
  fields = {},
  mimeType = 'application/octet-stream',
  timeoutMs = 300000,
  maxResponseBytes = 2 * 1024 * 1024,
  highWaterMark = 256 * 1024,
  signal = null
} = {}) {
  if (signal?.aborted) {
    throw makeUploadAbortError(signal.reason);
  }
  const stat = await fs.promises.stat(filePath);
  if (!stat.isFile()) {
    throw new Error(`流式上传目标不是常规文件: ${filePath}`);
  }
  const expectedSize = stat.size;
  const resolvedName = fileName || path.basename(filePath);

  return postMultipartStream(urlStr, {
    totalSize: expectedSize,
    createBodyStream: () => {
      async function* generateFileChunks() {
        let streamed = 0;
        const rs = fs.createReadStream(filePath, { highWaterMark });
        try {
          for await (const chunk of rs) {
            if (signal?.aborted) throw makeUploadAbortError(signal.reason);
            streamed += chunk.length;
            yield chunk;
          }
        } finally {
          if (!rs.destroyed) {
            try { rs.destroy(); } catch {}
          }
        }
        if (streamed !== expectedSize) {
          throw new Error(`流式单文件校验失败: ${resolvedName} 大小变化 (${streamed} !== ${expectedSize})`);
        }
      }
      return Readable.from(generateFileChunks());
    },
    fileName: resolvedName,
    fields,
    mimeType,
    timeoutMs,
    maxResponseBytes,
    signal,
    label: '流式单文件'
  });
}
